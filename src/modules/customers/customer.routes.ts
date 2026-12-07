import { Request, Router } from 'express';
import { z } from 'zod';
import { dateRange } from '../../common/dateRange';
import { round2 } from '../../common/units';
import { env } from '../../config/env';
import { authenticate, authorize, getStoreId, requireModule } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { AppError, asyncHandler } from '../../utils/errors';
import { resolveImage } from '../images/image.service';
import { notify } from '../notifications/notification.service';
import { Sale } from '../sales/sale.model';
import { Store } from '../stores/store.model';
import { Customer, LedgerEntry } from './customer.model';
import { buildStatementPdf, StatementSale } from './statement.service';
import { assertPhoneFree, customerSummary, findCustomerByPhone, normalizePhone, postLedger, toWhatsAppNumber } from './customer.service';

const base = z.object({ name: z.string().trim().min(1), phone: z.string().trim().optional(), address: z.string().optional(), note: z.string().optional(), imageToken: z.string().max(64).nullable().optional() });

export const customerRoutes = Router();
customerRoutes.use(authenticate, requireModule('customers'));
const canWrite = authorize('superuser', 'admin', 'manager', 'cashier');
const canManage = authorize('superuser', 'admin', 'manager'); // changes what a customer owes without a sale
const isManager = (req: Request) => req.user!.roles.some((r) => ['superuser', 'admin', 'manager'].includes(r));

customerRoutes.get('/', asyncHandler(async (req, res) => {
  const { q, hasDue } = req.query as Record<string, string>;
  const filter: Record<string, any> = { storeId: getStoreId(req), isActive: true };
  if (q) filter.$or = [{ name: new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i') }, { phone: new RegExp(q.replace(/\D/g, '') || '^$') }];
  if (hasDue === 'true') filter.dueBalance = { $gt: 0 };
  res.json(await Customer.find(filter).sort('name').limit(200));
}));

// Live duplicate check used by the Add/Edit form: ?phone=&exclude=<customerId>
customerRoutes.get('/check', asyncHandler(async (req, res) => {
  const { phone, exclude } = req.query as Record<string, string>;
  const dup = await findCustomerByPhone(getStoreId(req), phone, exclude);
  res.json({ phone: dup ? { id: String(dup._id), name: dup.name, phone: dup.phone, dueBalance: dup.dueBalance } : null });
}));

// `openingDue` = money the customer already owes from before. It becomes the first ledger entry and
// is added to everything they owe in the future.
const createSchema = base.extend({ openingDue: z.number().min(0).max(1_000_000_000).optional() });

customerRoutes.post('/', canWrite, validate(createSchema), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const { openingDue, ...data } = req.body;
  if (openingDue > 0 && !isManager(req)) throw new AppError(403, 'Insufficient permissions', 'FORBIDDEN');
  await assertPhoneFree(storeId, data.phone);
  const imageToken = await resolveImage(storeId, 'customer', data.imageToken, undefined);
  let customer = await Customer.create({ ...data, storeId, phoneNormalized: normalizePhone(data.phone), imageToken: imageToken ?? undefined });
  const due = round2(openingDue ?? 0);
  if (due > 0) customer = await postLedger({ storeId, customerId: customer._id, type: 'opening', amount: due, dueDelta: due, note: 'Opening due', userId: req.user!.id });
  res.status(201).json(customer);
}));

customerRoutes.get('/:id', asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const c = await Customer.findOne({ _id: req.params.id, storeId });
  if (!c) throw new AppError(404, 'Customer not found');
  res.json({ customer: c, summary: { ...(await customerSummary(storeId, String(c._id))), currentDue: c.dueBalance } });
}));

customerRoutes.patch('/:id', canWrite, validate(base.partial()), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  if (req.body.phone !== undefined) await assertPhoneFree(storeId, req.body.phone, req.params.id);
  const existing = await Customer.findOne({ _id: req.params.id, storeId });
  if (!existing) throw new AppError(404, 'Customer not found', 'NOT_FOUND');
  const update: Record<string, unknown> = { ...req.body, ...(req.body.phone !== undefined && { phoneNormalized: normalizePhone(req.body.phone) ?? null }) };
  if (req.body.imageToken !== undefined) update.imageToken = await resolveImage(storeId, 'customer', req.body.imageToken, existing.imageToken);
  res.json(await Customer.findOneAndUpdate({ _id: existing._id }, update, { new: true }));
}));

customerRoutes.delete('/:id', authorize('superuser', 'admin', 'manager'), asyncHandler(async (req, res) => {
  const c = await Customer.findOne({ _id: req.params.id, storeId: getStoreId(req) });
  if (!c) throw new AppError(404, 'Customer not found');
  if (c.dueBalance > 0) throw new AppError(409, 'Customer still has outstanding dues', 'CUSTOMER_HAS_DUES');
  c.isActive = false;
  await c.save();
  res.json({ message: 'Customer deleted' });
}));

// Individual expense / ledger history
// Filters: date range (preset/month/year/from/to) and type=sale|payment|adjustment
customerRoutes.get('/:id/ledger', asyncHandler(async (req, res) => {
  const filter: Record<string, any> = { storeId: getStoreId(req), customerId: req.params.id };
  const range = dateRange(req.query);
  if (range) filter.createdAt = range;
  const type = req.query.type as string | undefined;
  if (type && ['sale', 'payment', 'adjustment', 'opening'].includes(type)) filter.type = type;
  const entries = await LedgerEntry.find(filter).sort('-createdAt').limit(500);
  const sum = (t: string) => entries.filter((e) => e.type === t).reduce((s, e) => s + e.amount, 0);
  res.json({ entries, totals: { purchased: sum('sale'), paid: sum('payment') } });
}));

// Record a payment against dues. `discount` (managers only) reduces the due without any money being received.
const paymentSchema = z.object({ amount: z.number().min(0), discount: z.number().min(0).optional(), note: z.string().optional() })
  .refine((v) => v.amount + (v.discount ?? 0) > 0);
customerRoutes.post('/:id/payments', canWrite, validate(paymentSchema), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const c = await Customer.findOne({ _id: req.params.id, storeId });
  if (!c) throw new AppError(404, 'Customer not found', 'NOT_FOUND');
  const amount = round2(req.body.amount);
  const discount = round2(req.body.discount ?? 0);
  if (discount > 0 && !isManager(req)) throw new AppError(403, 'Insufficient permissions', 'FORBIDDEN');
  if (amount + discount > c.dueBalance + 0.001) throw new AppError(400, `Amount exceeds outstanding due (${c.dueBalance})`, 'AMOUNT_EXCEEDS_DUE', { due: c.dueBalance });
  let updated = c;
  if (amount > 0) updated = await postLedger({ storeId, customerId: c._id, type: 'payment', amount, dueDelta: -amount, note: req.body.note, userId: req.user!.id });
  if (discount > 0) updated = await postLedger({ storeId, customerId: c._id, type: 'adjustment', amount: -discount, dueDelta: -discount, note: 'Discount', userId: req.user!.id });
  if (amount > 0) await notify(storeId, 'payment_received', `Payment from ${c.name}`, `৳${amount} received. Remaining due: ৳${updated.dueBalance}`, undefined, { code: 'payment_received', params: { name: c.name, amount, due: updated.dueBalance } });
  res.json(updated);
}));

// Add a "previous due" to an existing customer (money they owed before you started using the app)
customerRoutes.post('/:id/previous-due', canManage, validate(z.object({ amount: z.number().positive().max(1_000_000_000) })), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const amount = round2(req.body.amount);
  res.status(201).json(await postLedger({ storeId, customerId: req.params.id, type: 'opening', amount, dueDelta: amount, note: 'Opening due', userId: req.user!.id }));
}));

// Fix a mistake or write something off: positive = owes more, negative = owes less. Can't go below zero.
customerRoutes.post('/:id/adjustments', canManage, validate(z.object({ amount: z.number().refine((n) => n !== 0), note: z.string().trim().min(1).max(500) })), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const c = await Customer.findOne({ _id: req.params.id, storeId });
  if (!c) throw new AppError(404, 'Customer not found', 'NOT_FOUND');
  const amount = round2(req.body.amount);
  if (c.dueBalance + amount < -0.001) throw new AppError(400, 'This adjustment would make the due negative', 'NEGATIVE_BALANCE');
  res.json(await postLedger({ storeId, customerId: c._id, type: 'adjustment', amount, dueDelta: amount, note: req.body.note, userId: req.user!.id }));
}));

// WhatsApp: the message is always in Bengali. A wa.me link can only carry text, so the statement PDF
// (below) is downloaded/shared separately by the web app.
const BN_DIGITS = '০১২৩৪৫৬৭৮৯';
const bnMoney = (n: number) => new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 }).format(n).replace(/\d/g, (d) => BN_DIGITS[+d]);
const BN_OFFSET_MS = env.TZ_OFFSET_MINUTES * 60_000;
const bnDate = (d: Date) => new Date(d.getTime() + BN_OFFSET_MS).toLocaleDateString('bn-BD', { day: '2-digit', month: 'long', year: 'numeric', timeZone: 'UTC' });

customerRoutes.get('/:id/whatsapp-dues', asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const [c, store] = await Promise.all([Customer.findOne({ _id: req.params.id, storeId }), Store.findById(storeId)]);
  if (!c) throw new AppError(404, 'Customer not found', 'NOT_FOUND');
  if (!c.phone) throw new AppError(400, 'Customer has no phone number', 'NO_PHONE');
  if (c.dueBalance <= 0) throw new AppError(400, 'Customer has no outstanding dues', 'NO_DUES');
  const lastPayment = await LedgerEntry.findOne({ storeId, customerId: c._id, type: 'payment' }).sort('-createdAt');
  const shop = store?.name ?? '';
  const due = bnMoney(c.dueBalance);
  const payDate = lastPayment ? bnDate((lastPayment as any).createdAt as Date) : '—';
  const payAmount = lastPayment ? bnMoney(lastPayment.amount) : '—';
  const message =
    `প্রিয় ${c.name},\n\n` +
    `${shop}-এর পক্ষ থেকে জানানো যাচ্ছে যে, আপনার বর্তমান বকেয়া পরিমাণ ৳${due}।\n\n` +
    `📅 সর্বশেষ পেমেন্টের তারিখ: ${payDate}\n` +
    `💰 সর্বশেষ পেমেন্টের পরিমাণ: ৳${payAmount}\n` +
    `📌 বর্তমান মোট বকেয়া: ৳${due}\n\n` +
    `আপনার সকল লেনদেনের বিস্তারিত হিসাব সংযুক্ত PDF ফাইলে দেওয়া হয়েছে। অনুগ্রহ করে হিসাবটি যাচাই করে আপনার সুবিধাজনক সময়ে বকেয়া পরিশোধ করার অনুরোধ রইল।\n\n` +
    `${shop}-এর সঙ্গে থাকার জন্য ধন্যবাদ। ❤️`;
  res.json({ message, url: `https://wa.me/${toWhatsAppNumber(c.phone)}?text=${encodeURIComponent(message)}` });
}));

// Bengali PDF statement with every transaction (and the items on each bill)
const STATEMENT_MAX = 1000;
customerRoutes.get('/:id/statement.pdf', asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const [c, store] = await Promise.all([Customer.findOne({ _id: req.params.id, storeId }), Store.findById(storeId)]);
  if (!c) throw new AppError(404, 'Customer not found', 'NOT_FOUND');
  const newestFirst = await LedgerEntry.find({ storeId, customerId: c._id }).sort('-createdAt').limit(STATEMENT_MAX + 1);
  const truncated = newestFirst.length > STATEMENT_MAX;
  const entries = newestFirst.slice(0, STATEMENT_MAX).reverse(); // oldest first, like a ledger book
  const saleIds = [...new Set(entries.filter((e) => e.type === 'sale' && e.saleId).map((e) => String(e.saleId)))];
  const sales = new Map<string, StatementSale>();
  if (saleIds.length) for (const sl of await Sale.find({ _id: { $in: saleIds }, storeId })) sales.set(String(sl._id), { invoiceNo: sl.invoiceNo, discount: sl.discount ?? 0, items: sl.items.map((i) => ({ name: i.name ?? '', unit: i.unit ?? undefined, quantity: i.quantity, unitPrice: i.unitPrice })) });
  const sm = await customerSummary(storeId, String(c._id));
  const pdf = await buildStatementPdf({
    store: { name: store?.name ?? '', phone: store?.phone ?? undefined, address: store?.address ?? undefined },
    customer: { name: c.name, phone: c.phone ?? undefined, address: c.address ?? undefined, dueBalance: c.dueBalance },
    summary: { opening: sm.opening, purchased: sm.totalPurchased, paid: sm.totalPaid, adjustments: sm.adjustments },
    entries: entries.map((e) => ({ type: e.type, amount: e.amount, balanceAfter: e.balanceAfter ?? 0, note: e.note ?? undefined, createdAt: (e as any).createdAt as Date, saleId: e.saleId ? String(e.saleId) : undefined })),
    sales, truncatedTo: truncated ? STATEMENT_MAX : undefined,
  });
  res.set({ 'Content-Type': 'application/pdf', 'Content-Disposition': 'inline; filename="statement.pdf"', 'Cache-Control': 'private, no-store' });
  res.send(Buffer.from(pdf));
}));
