import { Router } from 'express';
import { z } from 'zod';
import { MODULES } from '../../common/constants';
import { authenticate, authorize, getStoreId } from '../../middleware/auth';
import { validate } from '../../middleware/validate';
import { AppError, asyncHandler } from '../../utils/errors';
import { endOfShopDay } from '../../common/dateRange';
import { Plan } from '../subscriptions/subscription.model';
import { createUser } from '../users/user.service';
import { Store } from './store.model';

export const storeRoutes = Router();
storeRoutes.use(authenticate);

// Current user's store (shows enabled modules + expiry so the UI can render the menu)
storeRoutes.get('/me', asyncHandler(async (req, res) => {
  res.json(await Store.findById(getStoreId(req)).populate('subscription.planId', 'name code'));
}));

// ---- Superuser only ----
storeRoutes.use(authorize('superuser'));

storeRoutes.get('/', asyncHandler(async (_req, res) => {
  res.json(await Store.find().sort('-createdAt').populate('subscription.planId', 'name code'));
}));

storeRoutes.post('/', validate(z.object({
  name: z.string().min(2),
  phone: z.string().optional(),
  adminName: z.string().min(2),
  adminEmail: z.string().email(),
  adminPassword: z.string().min(8),
  enabledModules: z.array(z.enum(MODULES)).default([]),
  validDays: z.number().int().positive().default(30),
})), asyncHandler(async (req, res) => {
  const { adminName, adminEmail, adminPassword, validDays, ...rest } = req.body;
  const now = new Date();
  const store = await Store.create({ ...rest, subscription: { status: 'active', startsAt: now, expiresAt: new Date(now.getTime() + validDays * 864e5) } });
  const admin = await createUser({ storeId: String(store._id), name: adminName, email: adminEmail, password: adminPassword, roles: ['admin'] });
  res.status(201).json({ store, adminId: admin._id });
}));

// Superuser decides exactly which modules a store may use
storeRoutes.patch('/:id/modules', validate(z.object({ enabledModules: z.array(z.enum(MODULES)) })), asyncHandler(async (req, res) => {
  const store = await Store.findByIdAndUpdate(req.params.id, { enabledModules: req.body.enabledModules }, { new: true });
  if (!store) throw new AppError(404, 'Store not found');
  res.json(store);
}));

storeRoutes.patch('/:id/status', validate(z.object({ status: z.enum(['active', 'suspended']) })), asyncHandler(async (req, res) => {
  const store = await Store.findByIdAndUpdate(req.params.id, { status: req.body.status }, { new: true });
  if (!store) throw new AppError(404, 'Store not found');
  res.json(store);
}));

// Set a store's subscription by hand (cash payment, a gift, a correction...).
// expiresAt (YYYY-MM-DD, end of that day) or addDays extends/sets the expiry; a date in the past ends the subscription.
const subscriptionSchema = z.object({
  planId: z.string().nullable().optional(),
  status: z.enum(['trial', 'active']).optional(),
  expiresAt: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional(),
  addDays: z.number().int().min(-3650).max(3650).optional(),
  applyPlanModules: z.boolean().optional(), // also switch the store's modules to the plan's modules
});
storeRoutes.patch('/:id/subscription', validate(subscriptionSchema), asyncHandler(async (req, res) => {
  const store = await Store.findById(req.params.id);
  if (!store) throw new AppError(404, 'Store not found', 'NOT_FOUND');
  const { planId, status, expiresAt, addDays, applyPlanModules } = req.body;
  const now = new Date();
  const cur = store.subscription;

  let plan = null;
  if (planId) {
    plan = await Plan.findById(planId);
    if (!plan) throw new AppError(404, 'Plan not found', 'NOT_FOUND');
  }
  let exp: Date | undefined = cur?.expiresAt ?? undefined;
  if (expiresAt) exp = endOfShopDay(expiresAt);
  else if (addDays) {
    const base = exp && exp > now ? exp : now; // extending early adds on top of the remaining time
    exp = new Date(base.getTime() + addDays * 864e5);
  }
  const ended = !exp || exp <= now;
  store.subscription = {
    planId: planId === undefined ? cur?.planId : plan?._id, // undefined = keep, null = clear
    status: ended ? 'expired' : status ?? (cur?.status === 'trial' ? 'trial' : 'active'),
    startsAt: cur?.startsAt ?? now,
    expiresAt: exp,
  } as any;
  if (plan && applyPlanModules) store.enabledModules = plan.modules as any;
  await store.save();
  res.json(await store.populate('subscription.planId', 'name code'));
}));

// Delete a store's subscription: the plan is removed and access ends immediately.
// The store's data is kept, and you can give it a new subscription at any time.
storeRoutes.delete('/:id/subscription', asyncHandler(async (req, res) => {
  const store = await Store.findById(req.params.id);
  if (!store) throw new AppError(404, 'Store not found', 'NOT_FOUND');
  store.subscription = { status: 'expired', startsAt: store.subscription?.startsAt, expiresAt: new Date() } as any;
  await store.save();
  res.json(store);
}));
