import { nextSeq } from '../../common/counter.model';
import { checkQty, normQty, round2 } from '../../common/units';
import { AppError } from '../../utils/errors';
import { Product, StockMovement } from '../products/product.model';
import { cleanStock } from '../products/product.service';
import { Purchase } from './purchase.model';
import { Supplier } from './supplier.model';
import { postSupplierLedger } from './supplier.service';

export interface PurchaseInput {
  billNo?: string;
  items?: { productId: string; quantity: number; unitCost: number }[];
  amount?: number; // used when there are no items
  discount?: number;
  paidAmount?: number;
  paymentMethod?: string;
  updateCost?: boolean;
  note?: string;
}

export async function createPurchase(storeId: string, userId: string, supplierId: string, input: PurchaseInput) {
  const supplier = await Supplier.findOne({ _id: supplierId, storeId, isActive: true });
  if (!supplier) throw new AppError(404, 'Supplier not found', 'NOT_FOUND');

  // 1. Work out the bill
  let lines: { productId: unknown; name: string; sku: string; unit: string; quantity: number; unitCost: number; oldCost: number }[] = [];
  let subtotal: number;
  if (input.items?.length) {
    const products = await Product.find({ _id: { $in: input.items.map((i) => i.productId) }, storeId, isActive: true });
    const byId = new Map(products.map((p) => [String(p._id), p]));
    lines = input.items.map((i) => {
      const p = byId.get(i.productId);
      if (!p) throw new AppError(404, `Product ${i.productId} not found`, 'NOT_FOUND');
      const quantity = normQty(p.unit, i.quantity);
      if (quantity <= 0) throw new AppError(400, 'Quantity is too small', 'QTY_TOO_SMALL');
      checkQty(p.unit, quantity, `Quantity for ${p.name}`);
      return { productId: p._id, name: p.name, sku: p.sku, unit: p.unit, quantity, unitCost: round2(i.unitCost), oldCost: p.costPrice };
    });
    subtotal = round2(lines.reduce((s, l) => s + round2(l.quantity * l.unitCost), 0));
  } else {
    if (!input.amount || input.amount <= 0) throw new AppError(400, 'Add at least one product or enter the bill amount', 'PURCHASE_EMPTY');
    subtotal = round2(input.amount);
  }
  const discount = round2(input.discount ?? 0);
  const total = round2(Math.max(subtotal - discount, 0));
  if (total <= 0) throw new AppError(400, 'Add at least one product or enter the bill amount', 'PURCHASE_EMPTY');
  const paidAmount = round2(input.paidAmount ?? 0);
  if (paidAmount > total + 0.001) throw new AppError(400, 'Paid amount cannot be more than the total', 'PAID_EXCEEDS_TOTAL');
  const dueAmount = round2(Math.max(total - paidAmount, 0));

  // 2. Save the bill
  const purchaseNo = `PUR-${String(await nextSeq(`purchase:${storeId}`)).padStart(6, '0')}`;
  const purchase = await Purchase.create({
    storeId, supplierId: supplier._id, purchaseNo, billNo: input.billNo || undefined,
    items: lines.map(({ oldCost, ...l }) => l), subtotal, discount, total, paidAmount, dueAmount,
    paymentMethod: paidAmount > 0 ? input.paymentMethod ?? 'cash' : undefined, note: input.note, createdBy: userId,
  });

  // 3. Bring the goods into stock (and optionally update the cost price)
  const moves = [];
  for (const l of lines) {
    const p = await Product.findOneAndUpdate({ _id: l.productId, storeId }, { $inc: { stock: l.quantity }, ...(input.updateCost !== false && l.unitCost !== l.oldCost ? { costPrice: l.unitCost } : {}) }, { new: true });
    if (!p) continue;
    const stock = await cleanStock(p);
    moves.push({ storeId, productId: p._id, type: 'in', quantity: l.quantity, stockAfter: stock, refId: purchase._id, note: `${purchaseNo} · ${supplier.name}`, createdBy: userId });
  }
  if (moves.length) await StockMovement.insertMany(moves);

  // 4. Update what you owe this supplier
  const note = input.billNo ? `${purchaseNo} · Bill ${input.billNo}` : purchaseNo;
  await postSupplierLedger({ storeId, supplierId: supplier._id, type: 'purchase', amount: total, dueDelta: total, purchaseId: purchase._id, note, userId });
  if (paidAmount > 0) await postSupplierLedger({ storeId, supplierId: supplier._id, type: 'payment', amount: paidAmount, dueDelta: -paidAmount, purchaseId: purchase._id, method: input.paymentMethod ?? 'cash', note: `Paid at ${purchaseNo}`, userId });
  return purchase;
}
