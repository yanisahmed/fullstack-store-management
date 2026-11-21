import { Types } from 'mongoose';
import { round2 } from '../../common/units';
import { AppError } from '../../utils/errors';
import { exactCI } from '../products/category.service';
import { Supplier, SupplierLedger } from './supplier.model';

export const PAY_METHODS = ['cash', 'bank', 'bkash', 'nagad', 'other'] as const;

/** Atomically moves the supplier balance (what you owe) and writes the ledger row. */
export async function postSupplierLedger(p: { storeId: string; supplierId: unknown; type: 'purchase' | 'payment' | 'opening' | 'adjustment'; amount: number; dueDelta: number; purchaseId?: unknown; method?: string; note?: string; userId?: string }) {
  let s = await Supplier.findOneAndUpdate({ _id: p.supplierId, storeId: p.storeId }, { $inc: { dueBalance: p.dueDelta } }, { new: true });
  if (!s) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');
  const clean = round2(s.dueBalance); // remove floating point dust such as 0.30000000000000004
  if (clean !== s.dueBalance) { s.dueBalance = clean; await Supplier.updateOne({ _id: s._id }, { dueBalance: clean }); }
  await SupplierLedger.create({ storeId: p.storeId, supplierId: p.supplierId, type: p.type, amount: p.amount, balanceAfter: s.dueBalance, purchaseId: p.purchaseId, method: p.method, note: p.note, createdBy: p.userId });
  return s;
}

export async function supplierSummary(storeId: string, supplierId: string) {
  const rows = await SupplierLedger.aggregate([
    { $match: { storeId: new Types.ObjectId(storeId), supplierId: new Types.ObjectId(supplierId) } },
    { $group: { _id: '$type', total: { $sum: '$amount' }, count: { $sum: 1 } } },
  ]);
  const get = (t: string) => rows.find((r) => r._id === t)?.total ?? 0;
  return { totalPurchased: round2(get('purchase')), totalPaid: round2(get('payment')), opening: round2(get('opening')), purchases: rows.find((r) => r._id === 'purchase')?.count ?? 0 };
}

export async function findSupplierByName(storeId: string, name?: string, excludeId?: string) {
  if (!name?.trim()) return null;
  return Supplier.findOne({ storeId, isActive: true, name: exactCI(name.replace(/\s+/g, ' ')), ...(excludeId ? { _id: { $ne: excludeId } } : {}) }).select('name phone dueBalance');
}

export async function assertSupplierNameFree(storeId: string, name?: string, excludeId?: string) {
  const dup = await findSupplierByName(storeId, name, excludeId);
  if (dup) throw new AppError(409, `${dup.name} is already in your suppliers`, 'DUPLICATE_SUPPLIER', { id: String(dup._id), name: dup.name });
}
