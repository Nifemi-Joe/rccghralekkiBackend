// src/routes/integrations.routes.ts
// Zoho integration endpoints.
//   /integrations/zoho/*          status, test sends, Campaigns, backups, documents (settings module)
//   /financials/zoho-books/*      Zoho Books mapping & sync (financials module)
import { verifyUpload } from '@utils/fileSafety';
import { Router, Request } from 'express';
import multer from 'multer';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { strictRateLimiter } from '@middleware/rateLimiter';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';
import { pool } from '@config/database';
import { zohoDC, zohoOAuthConfigured, getZohoAccessToken } from '@config/zoho';
import { cpaasChannels, cpaasSendEmail } from '@config/zohoCpaas';
import { activeEmailProvider } from '@services/EmailProvider';
import { placeVoiceCall, sendWhatsAppText, voiceProvider, whatsappProvider } from '@services/CommProviders';
import { campaignsThreshold, zohoCampaigns, zohoCampaignsConfigured } from '@services/ZohoCampaignsService';
import { zohoBooks } from '@services/ZohoBooksService';
import { workDriveConfigured } from '@services/ZohoWorkDriveService';
import { backupService } from '@services/BackupService';
import { documentService } from '@services/DocumentService';
import { storageStatus } from '@services/FileStorage';

const church = (req: Request) => (req.user as any).churchId as string;
const userId = (req: Request) => (req.user as any).id as string;

const ALLOWED_DOC_TYPES = new Set([
    'application/pdf',
    'image/png',
    'image/jpeg',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    'application/vnd.ms-excel',
    'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation',
    'text/plain',
    'text/csv',
]);
const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 25 * 1024 * 1024, files: 1 },
    fileFilter: (_req, file, cb) => (ALLOWED_DOC_TYPES.has(file.mimetype) ? cb(null, true) : cb(new AppError('This file type is not allowed', 400) as any)),
});

// ===========================================================================
// /integrations/zoho
// ===========================================================================
export const integrationsRoutes = Router();
integrationsRoutes.use(authenticate);

integrationsRoutes.get('/zoho/status', requirePermission('settings', 'view'), catchAsync(async (req, res) => {
    let oauthOk: boolean | string = zohoOAuthConfigured();
    if (oauthOk) {
        try {
            await getZohoAccessToken();
        } catch (e: any) {
            oauthOk = `error: ${e.message}`;
        }
    }
    const [books, runs, backups] = await Promise.all([
        zohoBooks.status(church(req)).catch(() => null),
        zohoCampaigns.recentRuns(church(req), 10).catch(() => []),
        backupService.listRuns(church(req), 10).catch(() => []),
    ]);
    successResponse(res, {
        dataCentre: zohoDC(),
        oauth: oauthOk,
        cpaas: cpaasChannels(),
        providers: { email: activeEmailProvider(), whatsapp: whatsappProvider(), voice: voiceProvider(), sms: 'sendchamp' },
        campaigns: { configured: zohoCampaignsConfigured(), minRecipients: campaignsThreshold(), recentRuns: runs },
        books,
        workdrive: { backupsConfigured: workDriveConfigured(), documentsConfigured: Boolean(process.env.ZOHO_WORKDRIVE_DOCS_FOLDER_ID), recentBackups: backups },
        storage: storageStatus(),
    });
}));

/** Send a test message on one channel. Email goes to the signed-in user by default. */
integrationsRoutes.post('/zoho/test', strictRateLimiter, requirePermission('settings', 'edit'), catchAsync(async (req, res) => {
    const { channel, to } = req.body || {};
    if (channel === 'email') {
        const { rows } = await pool.query(`SELECT email, first_name FROM users WHERE id = $1`, [userId(req)]);
        const address = String(to || rows[0]?.email || '');
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(address)) throw new AppError('Enter a valid email address', 400);
        if (!cpaasChannels().email) throw new AppError('Zoho CPaaS email is not configured', 400);
        const r = await cpaasSendEmail({ to: address, toName: rows[0]?.first_name, subject: 'Zoho CPaaS test', html: '<p>Email through Zoho CPaaS is working.</p>' });
        return successResponse(res, { provider: 'zoho_cpaas', messageId: r.messageId }, 'Test email sent');
    }
    if (!to || String(to).replace(/\D/g, '').length < 10) throw new AppError('Enter a phone number in international format, e.g. 2348012345678', 400);
    if (channel === 'whatsapp') {
        const r = await sendWhatsAppText(String(to), 'This is a test message from your church app.');
        return successResponse(res, r.provider ? { provider: r.provider, messageId: r.messageId } : r, 'Test WhatsApp sent');
    }
    if (channel === 'voice') {
        const r = await placeVoiceCall(String(to), { message: 'This is a test call from your church app.' });
        return successResponse(res, { provider: r.provider, messageId: r.messageId }, 'Test call placed');
    }
    throw new AppError('channel must be email, whatsapp or voice', 400);
}));

integrationsRoutes.post('/zoho/campaigns/sync-unsubscribes', requirePermission('settings', 'edit'), catchAsync(async (_req, res) => {
    successResponse(res, await zohoCampaigns.syncUnsubscribes(), 'Unsubscribes synced');
}));

// Backups: every configured destination (S3-compatible, local disk, Zoho WorkDrive).
// The old /zoho/... paths are kept so existing screens keep working.
for (const base of ['/backups', '/zoho/backups']) {
    integrationsRoutes.get(base, requirePermission('settings', 'view'), catchAsync(async (req, res) => {
        successResponse(res, await backupService.listRuns(church(req)));
    }));
    integrationsRoutes.post(`${base}/run`, strictRateLimiter, requirePermission('settings', 'edit'), catchAsync(async (req, res) => {
        const r = await backupService.backupChurch(church(req), 'manual', userId(req));
        successResponse(res, r, `Backup created and stored in: ${r.destinations.filter((d) => d.ok).map((d) => d.driver).join(', ')}`);
    }));
}

// Documents: primary copy in our storage, mirror in WorkDrive when configured
for (const base of ['/documents', '/zoho/documents']) {
    integrationsRoutes.get(base, requirePermission('settings', 'view'), catchAsync(async (req, res) => {
        successResponse(res, await documentService.list(church(req)));
    }));
    integrationsRoutes.post(base, requirePermission('settings', 'edit'), upload.single('file'), verifyUpload(['pdf', 'png', 'jpeg', 'ooxml', 'ole', 'csv', 'text']), catchAsync(async (req, res) => {
        const file = (req as any).file;
        if (!file) throw new AppError('Choose a file to upload', 400);
        const doc = await documentService.upload(church(req), file, userId(req));
        successResponse(res, doc, `Document stored (${doc.storedIn.join(', ')})`, 201);
    }));
    integrationsRoutes.get(`${base}/:id/download`, requirePermission('settings', 'view'), catchAsync(async (req, res) => {
        const d = await documentService.download(church(req), req.params.id);
        if (d.redirect) return res.redirect(d.redirect);
        res.setHeader('Content-Type', d.mime);
        res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(d.fileName)}"`);
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.send(d.body);
    }));
    integrationsRoutes.delete(`${base}/:id`, requirePermission('settings', 'delete'), catchAsync(async (req, res) => {
        successResponse(res, await documentService.remove(church(req), req.params.id), 'Document deleted');
    }));
}

// ===========================================================================
// /financials/zoho-books
// ===========================================================================
export const zohoBooksRoutes = Router();
zohoBooksRoutes.use(authenticate);

zohoBooksRoutes.get('/status', requirePermission('financials', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await zohoBooks.status(church(req)));
}));

zohoBooksRoutes.get('/organizations', requirePermission('financials', 'edit'), catchAsync(async (_req, res) => {
    successResponse(res, await zohoBooks.listOrganizations());
}));

zohoBooksRoutes.get('/accounts', requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await zohoBooks.listAccounts(church(req)));
}));

zohoBooksRoutes.put('/settings', requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await zohoBooks.saveSettings(church(req), req.body || {}, userId(req)), 'Zoho Books settings saved');
}));

zohoBooksRoutes.post('/sync', strictRateLimiter, requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await zohoBooks.syncChurch(church(req), 300), 'Sync finished');
}));
