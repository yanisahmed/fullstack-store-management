import { AppError } from '../utils/errors';

export const UNITS = ['pcs', 'kg', 'ft'] as const;
export type Unit = (typeof UNITS)[number];

export const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
export const round3 = (n: number) => Math.round((n + Number.EPSILON) * 1000) / 1000;

/**
 * Tidy a quantity. kg -> nearest gram. ft -> nearest WHOLE INCH, stored as a multiple of 1/12 foot.
 * (Feet are NOT rounded to decimals: 1 inch = 0.08333... ft, and rounding it would make stock drift
 * a little every time inches are added or sold.)
 */
export const normQty = (unit: string, q: number) => (unit === 'ft' ? Math.round(q * 12) / 12 : round3(q));

/** pcs must be whole numbers; kg can go down to 1 gram (0.001); ft must be whole inches */
export function checkQty(unit: string, qty: number, label = 'Quantity') {
  if (unit === 'pcs' && !Number.isInteger(qty)) throw new AppError(400, `${label} must be a whole number for pieces`);
  if (unit === 'kg' && Math.abs(qty * 1000 - Math.round(qty * 1000)) > 1e-6) throw new AppError(400, `${label} cannot be smaller than 1 gram`);
  if (unit === 'ft' && Math.abs(qty * 12 - Math.round(qty * 12)) > 1e-6) throw new AppError(400, `${label} must be in whole inches`);
}
