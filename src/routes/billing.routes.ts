// src/routes/billing.routes.ts
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePlatformAdmin } from '@config/platform';
import { billingService } from '@services/BillingService';
import { subscriptionService } from '@services/SubscriptionService';
import { requirePermission } from '@middleware/requirePermission';
import { CHANNELS, Channel } from '@services/UnitLedger';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';
import logger from '@config/logger';

const router = Router();

// ---------------------------------------------------------------------------
// Paystack webhook (public, signature-verified on the raw body)
// Configure in Paystack dashboard: https://<api>/api/v1/billing/webhook/paystack
// ---------------------------------------------------------------------------
router.post('/webhook/paystack', async (req: Request, res: Response) => {
    const signature = req.headers['x-paystack-signature'] as string | undefined;
    if (!billingService.verifyWebhookSignature(req.rawBody, signature)) {
        logger.warn('Rejected Paystack webhook with invalid signature');
        res.status(401).json({ status: 'error', message: 'Invalid signature' });
        return;
    }
    // Acknowledge immediately; Paystack retries on non-2xx
    res.status(200).json({ status: 'success' });
    try {
        await billingService.handleWebhook(req.body?.event, req.body?.data);
    } catch (error) {
        logger.error('Paystack webhook processing failed', error);
    }
});

router.use(authenticate);

const parseChannel = (c: any): Channel => {
    if (!CHANNELS.includes(c)) throw new AppError('channel must be sms, email, whatsapp or voice', 400);
    return c;
};

router.get('/pricing', catchAsync(async (_req: Request, res: Response) => {
    successResponse(res, await billingService.publicPricing());
}));

router.get('/quote', catchAsync(async (req: Request, res: Response) => {
    const q = await billingService.quote(parseChannel(req.query.channel), Number(req.query.units));
    // Churches see the price, not your cost or margin
    const { providerCostPerUnit, providerCostTotal, platformMargin, costSource, markupPercent, ...publicQuote } = q;
    successResponse(res, publicQuote);
}));

router.get('/wallet', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.walletSummary((req.user as any).churchId));
}));

router.post('/purchase', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const result = await billingService.initializePurchase(
        { id: user.id, email: user.email, churchId: user.churchId },
        parseChannel(req.body?.channel),
        Number(req.body?.units),
        typeof req.body?.callbackUrl === 'string' ? req.body.callbackUrl : undefined
    );
    const { providerCostPerUnit, providerCostTotal, platformMargin, costSource, markupPercent, ...publicQuote } = result.quote;
    successResponse(res, { ...result, quote: publicQuote }, 'Payment initialised');
}));

router.get('/verify/:reference', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.confirmPayment(req.params.reference, (req.user as any).churchId));
}));

// ---------------------------------------------------------------------------
// Church plan subscription (paid to the platform)
// ---------------------------------------------------------------------------
router.get('/subscription', catchAsync(async (req: Request, res: Response) => {
    const [status, plans] = await Promise.all([subscriptionService.status((req.user as any).churchId), subscriptionService.plans()]);
    successResponse(res, { ...status, ...plans });
}));

router.get('/subscription/quote', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await subscriptionService.quote(String(req.query.plan || ''), Number(req.query.months)));
}));

router.post('/subscription/initialize', requirePermission('settings', 'edit'), catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    successResponse(res, await subscriptionService.initialize({ id: user.id, email: user.email, churchId: user.churchId }, String(req.body?.plan || ''), Number(req.body?.months)), 'Payment initialised');
}));

router.get('/subscription/verify/:reference', catchAsync(async (req: Request, res: Response) => {
    if (!/^SUB-[A-Z0-9-]{6,80}$/i.test(req.params.reference)) throw new AppError('Invalid reference', 400);
    successResponse(res, await subscriptionService.confirm(req.params.reference, (req.user as any).churchId));
}));

// ---------------------------------------------------------------------------
// Platform owner (PLATFORM_ADMIN_EMAILS)
// ---------------------------------------------------------------------------
router.get('/platform/overview', requirePlatformAdmin, catchAsync(async (_req: Request, res: Response) => {
    successResponse(res, await billingService.platformOverview());
}));

router.get('/platform/pricing', requirePlatformAdmin, catchAsync(async (_req: Request, res: Response) => {
    const config = await billingService.getConfig();
    const effective: Record<string, any> = {};
    for (const c of CHANNELS) effective[c] = await billingService.unitPrice(c);
    successResponse(res, { config, effective });
}));

router.put('/platform/pricing', requirePlatformAdmin, catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.saveConfig(req.body || {}, (req.user as any).id), 'Pricing updated');
}));

router.get('/platform/quote', requirePlatformAdmin, catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.quote(parseChannel(req.query.channel), Number(req.query.units)));
}));

router.get('/platform/settlements', requirePlatformAdmin, catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.listSettlements(req.query.status as string | undefined));
}));

router.post('/platform/settlements/mark-settled', requirePlatformAdmin, catchAsync(async (req: Request, res: Response) => {
    const { ids, reference, note } = req.body || {};
    if (!reference || String(reference).length < 3) throw new AppError('Enter the top-up / bank reference', 400);
    successResponse(res, await billingService.markSettled(Array.isArray(ids) && ids.length ? ids : 'all', String(reference), note, (req.user as any).id), 'Marked as settled');
}));

router.post('/platform/settlements/transfer', requirePlatformAdmin, catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await billingService.autoTransferOwed((req.user as any).id));
}));

export default router;
