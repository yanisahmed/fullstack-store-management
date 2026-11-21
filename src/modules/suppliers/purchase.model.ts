import { Schema, model, Types } from 'mongoose';

const itemSchema = new Schema(
  {
    productId: { type: Types.ObjectId, ref: 'Product', required: true },
    name: String,
    sku: String,
    unit: String,
    quantity: { type: Number, required: true },
    unitCost: { type: Number, required: true }, // per piece, or per kg
  },
  { _id: false },
);

// One bill from a supplier. Either itemised (adds stock) or just a total amount.
const purchaseSchema = new Schema(
  {
    storeId: { type: Types.ObjectId, ref: 'Store', required: true, index: true },
    supplierId: { type: Types.ObjectId, ref: 'Supplier', required: true, index: true },
    purchaseNo: { type: String, required: true },
    billNo: String, // the supplier's own invoice number, if any
    items: { type: [itemSchema], default: [] },
    subtotal: Number,
    discount: { type: Number, default: 0 },
    total: Number,
    paidAmount: Number,
    dueAmount: Number,
    paymentMethod: String,
    note: String,
    createdBy: { type: Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
purchaseSchema.index({ storeId: 1, purchaseNo: 1 }, { unique: true });
export const Purchase = model('Purchase', purchaseSchema);
