// src/routes/platform.routes.ts
// Platform owner console (PLATFORM_ADMIN_EMAILS only). Mounted at /platform.
//   /platform/revenue          everything you earn, by stream and month
//   /platform/fees             giving commission and subscription plans
//   /platform/providers        health, renewals, disable/enable, re-check
//   /platform/backups          backup runs, run platform backup, download
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePlatformAdmin } from '@config/platform';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { platformFees } from '@services/PlatformFees';
import { platformRevenueReport } from '@services/SubscriptionService';
import { PROVIDERS, ProviderKey, providerHealth } from '@services/ProviderHealth';
import { backupService } from '@services/BackupService';
import { probeS3, s3Configured, localStorageEnabled, storageStatus } from '@services/FileStorage';
import { cpaasChannels } from '@config/zohoCpaas';
import { zohoOAuthConfigured, getZohoAccessToken } from '@config/zoho';
import { zohoCampaignsConfigured } from '@services/ZohoCampaignsService';
import { workDriveConfigured } from '@services/ZohoWorkDriveService';
import { getSendchamp } from '@config/sendchamp';
import { billingService } from '@services/BillingService';

const router = Router();
router.use(authenticate, requirePlatformAdmin);
const userId = (req: Request) => (req.user as any).id as string;

export const providerConfigured = (): Record<ProviderKey, boolean> => {
    const ch = cpaasChannels();
    return {
        zoho_cpaas_mail: ch.email,
        zoho_cpaas_whatsapp: ch.whatsapp,
        zoho_cpaas_voice: ch.voice,
        zoho_campaigns: zohoCampaignsConfigured(),
        zoho_books: zohoOAuthConfigured(),
        zoho_workdrive: workDriveConfigured(),
        sendchamp: Boolean(process.env.SENDCHAMP_API_KEY),
        brevo: Boolean(process.env.BREVO_API_KEY),
        resend: Boolean(process.env.RESEND_API_KEY),
        smtp: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER),
        s3_storage: s3Configured(),
        paystack: Boolean(process.env.PAYSTACK_SECRET_KEY),
    };
};

// ---------------- Revenue ----------------
router.get('/revenue', catchAsync(async (req: Request, res: Response) => {
    const report = await platformRevenueReport(req.query.from as string, req.query.to as string);
    const overview = await billingService.platformOverview().catch(() => null);
    successResponse(res, {
        ...report,
        providerOwed: overview?.owedTotal ?? null,
        providerFloat: overview?.providerFloat ?? null,
        floatWarning: overview?.floatWarning ?? null,
    });
}));

// ---------------- Fees and plans ----------------
router.get('/fees', catchAsync(async (_req, res) => {
    successResponse(res, await platformFees.get());
}));

router.put('/fees', catchAsync(async (req, res) => {
    successResponse(res, await platformFees.save(req.body || {}, userId(req)), 'Fees saved');
}));

// ---------------- Providers ----------------
router.get('/providers', catchAsync(async (_req, res) => {
    successResponse(res, { providers: await providerHealth.list(providerConfigured()), storage: storageStatus(), events: await providerHealth.recentEvents(50) });
}));

router.put('/providers/:provider', catchAsync(async (req, res) => {
    const key = req.params.provider as ProviderKey;
    if (!(key in PROVIDERS)) throw new AppError('Unknown provider', 404);
    const { mode, renewsAt, planNote } = req.body || {};
    try {
        await providerHealth.update(key, { mode, renewsAt, planNote }, userId(req));
    } catch (error: any) {
        throw new AppError(error.message, 400);
    }
    successResponse(res, await providerHealth.list(providerConfigured()), 'Provider updated');
}));

/** Clears a suspension after you renew / top up, and tests the provider where a cheap check exists. */
router.post('/providers/:provider/recheck', catchAsync(async (req, res) => {
    const key = req.params.provider as ProviderKey;
    if (!(key in PROVIDERS)) throw new AppError('Unknown provider', 404);
    await providerHealth.update(key, { clearSuspension: true }, userId(req));
    let check: string = 'Suspension cleared; the next real request will confirm it works.';
    try {
        if (key === 'sendchamp') {
            const b = await getSendchamp().getBalance();
            check = `Sendchamp reachable. Wallet balance: ${b.currency || 'NGN'} ${Number(b.balance).toLocaleString()}`;
        } else if (key === 'zoho_books' || key === 'zoho_campaigns' || key === 'zoho_workdrive') {
            await getZohoAccessToken(true);
            check = 'Zoho sign-in (OAuth) works. App access is confirmed on the next sync.';
        } else if (key === 's3_storage') {
            await probeS3();
            check = 'Bucket reachable.';
        }
    } catch (error: any) {
        await providerHealth.recordFailure(key, error);
        throw new AppError(`Check failed: ${error.message}`, 502);
    }
    successResponse(res, { check, providers: await providerHealth.list(providerConfigured()) }, check);
}));

// ---------------- Backups ----------------
router.get('/backups', catchAsync(async (_req, res) => {
    successResponse(res, { runs: await backupService.listAllRuns(150), storage: storageStatus(), warnings: [
        ...(!s3Configured() ? ['No S3-compatible bucket configured: backups are only as safe as the server disk' + (workDriveConfigured() ? ' and Zoho WorkDrive.' : '.')] : []),
        ...(localStorageEnabled() && !s3Configured() ? ['Local disk storage on Render/Heroku is wiped on every deploy unless you attach a persistent disk.'] : []),
    ] });
}));

router.post('/backups/run', catchAsync(async (req, res) => {
    successResponse(res, await backupService.backupPlatform('manual', userId(req)), 'Platform backup created');
}));

router.get('/backups/:id/download', catchAsync(async (req, res) => {
    const file = await backupService.downloadEncrypted(req.params.id);
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Disposition', `attachment; filename="${file.fileName}"`);
    res.send(file.body);
}));

// ---------------- Outgoing transfers: pause switch ----------------
router.get('/payouts', catchAsync(async (_req, res) => {
    successResponse(res, {
        ...(await billingService.payoutsPaused()),
        limits: {
            perTransfer: Number(process.env.PROVIDER_TRANSFER_MAX || 2_000_000),
            daily: Number(process.env.PROVIDER_TRANSFER_DAILY_MAX || process.env.PROVIDER_TRANSFER_MAX || 2_000_000),
        },
    });
}));

router.put('/payouts', catchAsync(async (req, res) => {
    const paused = req.body?.paused === true;
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    successResponse(res, await billingService.setPayoutsPaused(paused, reason, userId(req)), paused ? 'All outgoing transfers are paused' : 'Transfers resumed');
}));

export default router;
