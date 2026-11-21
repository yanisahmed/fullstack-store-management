import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { dateRange } from '../../common/dateRange';
import { round2 } from '../../common/units';
import { authenticate, authorize, getStoreId, requireModule } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { AppError, asyncHandler } from '../../utils/errors';
import { escapeRe } from '../products/category.service';
import { Purchase } from './purchase.model';
import { createPurchase } from './purchase.service';
import { Supplier, SupplierLedger } from './supplier.model';
import { assertSupplierNameFree, findSupplierByName, PAY_METHODS, postSupplierLedger, supplierSummary } from './supplier.service';

const base = z.object({
  name: z.string().trim().min(1).max(100),
  contactPerson: z.string().trim().max(100).optional(),
  phone: z.string().trim().max(30).optional(),
  address: z.string().max(200).optional(),
  note: z.string().max(500).optional(),
});
// openingDue = what you already owe this supplier from before. It becomes the first ledger entry.
const createSchema = base.extend({ openingDue: z.number().min(0).max(1_000_000_000).optional() });
const purchaseSchema = z.object({
  billNo: z.string().trim().max(60).optional(),
  items: z.array(z.object({ productId: z.string(), quantity: z.number().positive(), unitCost: z.number().min(0) })).max(100).optional(),
  amount: z.number().positive().max(1_000_000_000).optional(),
  discount: z.number().min(0).optional(),
  paidAmount: z.number().min(0).optional(),
  paymentMethod: z.enum(PAY_METHODS).optional(),
  updateCost: z.boolean().optional(),
  note: z.string().max(500).optional(),
});
const paymentSchema = z.object({ amount: z.number().positive(), method: z.enum(PAY_METHODS).optional(), note: z.string().max(500).optional() });
const adjustSchema = z.object({ amount: z.number().refine((n) => n !== 0), note: z.string().trim().min(1).max(500) });

export const supplierRoutes = Router();
// Supplier accounts are money-sensitive: owners and managers only
supplierRoutes.use(authenticate, requireModule('suppliers'), authorize('superuser', 'admin', 'manager'));

supplierRoutes.get('/', asyncHandler(async (req, res) => {
  const { q, hasDue } = req.query as Record<string, string>;
  const filter: Record<string, any> = { storeId: getStoreId(req), isActive: true };
  if (q) filter.$or = [{ name: new RegExp(escapeRe(q), 'i') }, { contactPerson: new RegExp(escapeRe(q), 'i') }, { phone: new RegExp(escapeRe(q.replace(/\s/g, '')), 'i') }];
  if (hasDue === 'true') filter.dueBalance = { $gt: 0 };
  res.json(await Supplier.find(filter).sort('name').limit(200));
}));

// Live duplicate check used by the Add/Edit form: ?name=&exclude=<supplierId>
supplierRoutes.get('/check', asyncHandler(async (req, res) => {
  const { name, exclude } = req.query as Record<string, string>;
  const dup = await findSupplierByName(getStoreId(req), name, exclude);
  res.json({ name: dup ? { id: String(dup._id), name: dup.name } : null });
}));

supplierRoutes.post('/', validate(createSchema), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const { openingDue, ...data } = req.body;
  await assertSupplierNameFree(storeId, data.name);
  let supplier = await Supplier.create({ ...data, name: data.name.replace(/\s+/g, ' '), storeId });
  const due = round2(openingDue ?? 0);
  if (due > 0) supplier = await postSupplierLedger({ storeId, supplierId: supplier._id, type: 'opening', amount: due, dueDelta: due, note: 'Opening due', userId: req.user!.id });
  res.status(201).json(supplier);
}));

// One bill, with its items
supplierRoutes.get('/purchases/:purchaseId', asyncHandler(async (req, res) => {
  const p = await Purchase.findOne({ _id: req.params.purchaseId, storeId: getStoreId(req) }).populate('supplierId', 'name');
  if (!p) throw new AppError(404, 'Purchase not found', 'NOT_FOUND');
  res.json(p);
}));

supplierRoutes.get('/:id', asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const s = await Supplier.findOne({ _id: req.params.id, storeId });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  res.json({ supplier: s, summary: { ...(await supplierSummary(storeId, String(s._id))), currentDue: s.dueBalance } });
}));

supplierRoutes.patch('/:id', validate(base.partial()), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  if (req.body.name) await assertSupplierNameFree(storeId, req.body.name, req.params.id);
  const s = await Supplier.findOneAndUpdate({ _id: req.params.id, storeId }, req.body, { new: true });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  res.json(s);
}));

supplierRoutes.delete('/:id', asyncHandler(async (req, res) => {
  const s = await Supplier.findOne({ _id: req.params.id, storeId: getStoreId(req) });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  if (s.dueBalance > 0) throw new AppError(409, 'You still owe this supplier money', 'SUPPLIER_HAS_DUES');
  s.isActive = false;
  await s.save();
  res.json({ message: 'Supplier deleted' });
}));

// Account ledger. Filters: date range (preset/month/year/from/to) and type=purchase|payment|opening|adjustment
supplierRoutes.get('/:id/ledger', asyncHandler(async (req, res) => {
  const filter: Record<string, any> = { storeId: getStoreId(req), supplierId: req.params.id };
  const range = dateRange(req.query);
  if (range) filter.createdAt = range;
  const type = req.query.type as string | undefined;
  if (type && ['purchase', 'payment', 'opening', 'adjustment'].includes(type)) filter.type = type;
  const entries = await SupplierLedger.find(filter).sort('-createdAt').limit(500);
  const sum = (t: string) => round2(entries.filter((e) => e.type === t).reduce((s, e) => s + e.amount, 0));
  res.json({ entries, totals: { purchased: sum('purchase'), paid: sum('payment') } });
}));

// Record a bill from this supplier (adds stock for itemised bills)
supplierRoutes.post('/:id/purchases', validate(purchaseSchema), asyncHandler(async (req, res) => {
  if (req.body.items?.length) await assertProductsModule(req);
  res.status(201).json(await createPurchase(getStoreId(req), req.user!.id, req.params.id, req.body));
}));

// Pay the supplier
supplierRoutes.post('/:id/payments', validate(paymentSchema), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const s = await Supplier.findOne({ _id: req.params.id, storeId });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  const amount = round2(req.body.amount);
  if (amount > s.dueBalance + 0.001) throw new AppError(400, `Amount is more than what you owe (${s.dueBalance})`, 'PAYMENT_EXCEEDS_DUE', { due: s.dueBalance });
  res.json(await postSupplierLedger({ storeId, supplierId: s._id, type: 'payment', amount, dueDelta: -amount, method: req.body.method ?? 'cash', note: req.body.note, userId: req.user!.id }));
}));

// Fix a mistake: positive = you owe more, negative = you owe less. The balance can never go below zero.
supplierRoutes.post('/:id/adjustments', validate(adjustSchema), asyncHandler(async (req, res) => {
  const storeId = getStoreId(req);
  const s = await Supplier.findOne({ _id: req.params.id, storeId });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  const amount = round2(req.body.amount);
  if (s.dueBalance + amount < -0.001) throw new AppError(400, 'This correction would make the balance negative', 'NEGATIVE_BALANCE');
  res.json(await postSupplierLedger({ storeId, supplierId: s._id, type: 'adjustment', amount, dueDelta: amount, note: req.body.note, userId: req.user!.id }));
}));

/** Itemised bills add stock, so the store must also have the Products module. */
function assertProductsModule(req: Request) {
  return new Promise<void>((resolve, reject) => requireModule('products')(req, {} as Response, ((e?: unknown) => (e ? reject(e) : resolve())) as NextFunction));
}
