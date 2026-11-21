import { Router } from 'express';
import { z } from 'zod';
import { dateRange } from '../../common/dateRange';
import { round2 } from '../../common/units';
import { authenticate, authorize, getStoreId, requireModule } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { AppError, asyncHandler } from '../../utils/errors';
import { resolveImage } from '../images/image.service';
import { notify } from '../notifications/notification.service';
import { Store } from '../stores/store.model';
import { Customer, LedgerEntry } from './customer.model';
import { assertPhoneFree, customerSummary, findCustomerByPhone, normalizePhone, postLedger, toWhatsAppNumber } from './customer.service';

const base = z.object({ name: z.string().trim().min(1), phone: z.string().trim().optional(), address: z.string().optional(), note: z.string().optional(), imageToken: z.string().max(64).nullable().optional() });

export const customerRoutes = Router();
customerRoutes.use(authenticate, requireModule('customers'));
const canWrite = authorize('superuser', 'admin', 'manager', 'cashier');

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

// Record a payment against dues
customerRoutes.post('/:id/payments', canWrite, validate(z.object({ amount: z.number().positive(), note: z.string().optional() })), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const c = await Customer.findOne({ _id: req.params.id, storeId });
  if (!c) throw new AppError(404, 'Customer not found');
  if (req.body.amount > c.dueBalance) throw new AppError(400, `Amount exceeds outstanding due (${c.dueBalance})`, 'AMOUNT_EXCEEDS_DUE', { due: c.dueBalance });
  const updated = await postLedger({ storeId, customerId: c._id, type: 'payment', amount: req.body.amount, dueDelta: -req.body.amount, note: req.body.note, userId: req.user!.id });
  await notify(storeId, 'payment_received', `Payment from ${c.name}`, `৳${req.body.amount} received. Remaining due: ৳${updated.dueBalance}`, undefined, { code: 'payment_received', params: { name: c.name, amount: req.body.amount, due: updated.dueBalance } });
  res.json(updated);
}));

// Share dues on WhatsApp via click-to-chat link (no WhatsApp API approval needed)
customerRoutes.get('/:id/whatsapp-dues', asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const [c, store] = await Promise.all([Customer.findOne({ _id: req.params.id, storeId }), Store.findById(storeId)]);
  if (!c) throw new AppError(404, 'Customer not found');
  if (!c.phone) throw new AppError(400, 'Customer has no phone number', 'NO_PHONE');
  if (c.dueBalance <= 0) throw new AppError(400, 'Customer has no outstanding dues', 'NO_DUES');
  const message = `Hello ${c.name},\nYour outstanding due at ${store?.name} is ৳${c.dueBalance}.\nPlease pay at your earliest convenience. Thank you!`;
  res.json({ message, url: `https://wa.me/${toWhatsAppNumber(c.phone)}?text=${encodeURIComponent(message)}` });
}));
