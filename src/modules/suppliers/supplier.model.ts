import { Schema, model, Types } from 'mongoose';

// A company you buy goods from. dueBalance = what YOU owe THEM right now.
const supplierSchema = new Schema(
  {
    storeId: { type: Types.ObjectId, ref: 'Store', required: true, index: true },
    name: { type: String, required: true, trim: true },
    contactPerson: { type: String, trim: true },
    phone: { type: String, trim: true },
    address: String,
    note: String,
    dueBalance: { type: Number, default: 0 },
    isActive: { type: Boolean, default: true },
  },
  { timestamps: true },
);
supplierSchema.index({ storeId: 1, name: 1 });
export const Supplier = model('Supplier', supplierSchema);

// Account book for one supplier: every bill, payment, opening balance and correction
const ledgerSchema = new Schema(
  {
    storeId: { type: Types.ObjectId, required: true, index: true },
    supplierId: { type: Types.ObjectId, ref: 'Supplier', required: true, index: true },
    type: { type: String, enum: ['purchase', 'payment', 'opening', 'adjustment'], required: true },
    amount: { type: Number, required: true }, // purchase/opening/payment: positive. adjustment: signed
    balanceAfter: Number,
    purchaseId: { type: Types.ObjectId, ref: 'Purchase' },
    method: String,
    note: String,
    createdBy: { type: Types.ObjectId, ref: 'User' },
  },
  { timestamps: true },
);
export const SupplierLedger = model('SupplierLedger', ledgerSchema);
