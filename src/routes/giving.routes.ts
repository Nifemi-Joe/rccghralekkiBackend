// src/routes/giving.routes.ts
// Online giving. Mounted at /giving.
//   Public (no login):   /giving/public/:slug, /quote, /initialize, /giving/public/verify/:reference
//   Church (financials): setup of the payout bank account, preferences, payments list
import { Router, Request } from 'express';
import rateLimit from 'express-rate-limit';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { withApproval } from '@services/ApprovalService';
import { givingService } from '@services/GivingService';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';

const router = Router();
const church = (req: Request) => (req.user as any).churchId as string;

const publicLimiter = rateLimit({ windowMs: 10 * 60 * 1000, max: 30, standardHeaders: true, legacyHeaders: false, message: { status: 'error', message: 'Too many attempts. Try again in a few minutes.' } });
const slugOk = (s: string) => /^[a-z0-9-]{1,120}$/i.test(s);

// ---------------- Public giving page ----------------
router.get('/public/verify/:reference', publicLimiter, catchAsync(async (req, res) => {
    if (!/^GIVE-[A-Z0-9-]{6,80}$/i.test(req.params.reference)) throw new AppError('Invalid reference', 400);
    successResponse(res, await givingService.confirm(req.params.reference));
}));

router.get('/public/:slug', catchAsync(async (req, res) => {
    if (!slugOk(req.params.slug)) throw new AppError('Not found', 404);
    successResponse(res, await givingService.publicPage(req.params.slug));
}));

router.get('/public/:slug/quote', catchAsync(async (req, res) => {
    if (!slugOk(req.params.slug)) throw new AppError('Not found', 404);
    successResponse(res, await givingService.quote(Number(req.query.amount), req.query.coverFees === 'true'));
}));

router.post('/public/:slug/initialize', publicLimiter, catchAsync(async (req, res) => {
    if (!slugOk(req.params.slug)) throw new AppError('Not found', 404);
    const b = req.body || {};
    if (b.website) throw new AppError('Invalid request', 400); // honeypot field for bots
    successResponse(res, await givingService.initialize(req.params.slug, {
        amount: Number(b.amount), coverFees: !!b.coverFees, purpose: b.purpose, fundId: b.fundId, email: b.email, name: b.name, phone: b.phone, note: b.note, anonymous: !!b.anonymous,
    }), 'Payment started');
}));

// ---------------- Church administration ----------------
router.use(authenticate);

router.get('/banks', catchAsync(async (_req, res) => {
    successResponse(res, await givingService.banks());
}));

router.post('/resolve-account', requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await givingService.resolveAccount(String(req.body?.bankCode || ''), String(req.body?.accountNumber || '')));
}));

router.get('/setup', catchAsync(async (req, res) => {
    successResponse(res, await givingService.getSetup(church(req)));
}));

// Changing where gifts settle is high risk: maker-checker by default
router.put('/setup', requirePermission('financials', 'edit'), withApproval({
    key: 'financials.giving.payout_account',
    module: 'financials',
    label: 'Change giving payout bank account',
    description: 'The bank account online gifts settle into',
    defaultEnabled: true,
    summarize: (req) => `Set giving payout account to bank ${req.body?.bankCode} ••${String(req.body?.accountNumber || '').slice(-4)}`,
}, catchAsync(async (req, res) => {
    const user = req.user as any;
    successResponse(res, await givingService.saveSetup(church(req), req.body || {}, { id: user.id, email: user.email }), 'Online giving is set up');
})));

router.patch('/preferences', requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await givingService.updatePreferences(church(req), req.body || {}), 'Giving preferences saved');
}));

router.get('/quote', catchAsync(async (req, res) => {
    successResponse(res, await givingService.quote(Number(req.query.amount), req.query.coverFees === 'true'));
}));

router.get('/payments', catchAsync(async (req, res) => {
    successResponse(res, await givingService.list(church(req), {
        status: typeof req.query.status === 'string' ? req.query.status : undefined,
        from: typeof req.query.from === 'string' ? req.query.from : undefined,
        to: typeof req.query.to === 'string' ? req.query.to : undefined,
        page: Number(req.query.page) || 1,
        limit: Number(req.query.limit) || 50,
    }));
}));

export default router;
