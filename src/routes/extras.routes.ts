// src/routes/extras.routes.ts
// Feature routers mounted ahead of the legacy routers on the same prefix.
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { publicWriteLimiter } from '@middleware/rateLimiter';
import { celebrationAutomation } from '@services/CelebrationAutomationService';
import { careAutomation } from '@services/CareAutomationService';
import { privacyService, CONSENT_PURPOSES } from '@services/PrivacyService';
import { financeInsights } from '@services/FinanceInsightsService';
import { churchReport } from '@services/ChurchReportService';
import { withApproval } from '@services/ApprovalService';
import { activeEmailProvider } from '@services/EmailProvider';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';
import { pool } from '@config/database';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const uuid = (v: string, label = 'id') => {
    if (!UUID.test(v || '')) throw new AppError(`Invalid ${label}`, 400);
    return v;
};
const church = (req: Request) => (req.user as any).churchId as string;

// ===========================================================================
// /celebrations/automation
// ===========================================================================
export const celebrationExtras = Router();
celebrationExtras.get('/automation/settings', authenticate, requirePermission('celebrations', 'view'), catchAsync(async (req, res) => {
    successResponse(res, { settings: await celebrationAutomation.getSettings(church(req)), emailProvider: activeEmailProvider() });
}));
celebrationExtras.put('/automation/settings', authenticate, requirePermission('celebrations', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await celebrationAutomation.saveSettings(church(req), req.body || {}, (req.user as any).id), 'Celebration automation saved');
}));
celebrationExtras.post('/automation/preview', authenticate, requirePermission('celebrations', 'view'), catchAsync(async (req, res) => {
    const kind = req.body?.kind === 'anniversary' ? 'anniversary' : 'birthday';
    successResponse(res, await celebrationAutomation.preview(church(req), kind, req.body?.settings));
}));
celebrationExtras.post('/automation/test', authenticate, requirePermission('celebrations', 'edit'), catchAsync(async (req, res) => {
    const kind = req.body?.kind === 'anniversary' ? 'anniversary' : 'birthday';
    successResponse(res, await celebrationAutomation.sendTest(church(req), uuid(req.body?.memberId, 'member'), kind, req.body?.channels), 'Test greeting sent');
}));
celebrationExtras.post('/automation/run-now', authenticate, requirePermission('celebrations', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await celebrationAutomation.runForChurch(church(req)) || { skipped: 'Before the configured send hour' }, 'Automation run complete');
}));
celebrationExtras.get('/automation/upcoming', authenticate, requirePermission('celebrations', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await celebrationAutomation.upcoming(church(req), Number(req.query.days) || 31));
}));
celebrationExtras.get('/automation/history', authenticate, requirePermission('celebrations', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await celebrationAutomation.history(church(req), Number(req.query.limit) || 100));
}));

// ===========================================================================
// /attendance/flags  (regular attendees who stopped coming)
// ===========================================================================
export const attendanceExtras = Router();
attendanceExtras.get('/flags', authenticate, requirePermission('attendance', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await careAutomation.listFlags(church(req), (req.query.status as string) || undefined));
}));
attendanceExtras.patch('/flags/:id', authenticate, requirePermission('attendance', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await careAutomation.updateFlag(church(req), uuid(req.params.id), req.body || {}, (req.user as any).id), 'Flag updated');
}));
attendanceExtras.post('/flags/scan', authenticate, requirePermission('attendance', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await careAutomation.detectAbsences(church(req)), 'Absence scan complete');
}));

// ===========================================================================
// /first-timers/reminders
// ===========================================================================
export const firstTimerExtras = Router();
firstTimerExtras.post('/reminders/run-now', authenticate, requirePermission('first_timers', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await careAutomation.firstTimerReminders(church(req)), 'Reminders processed');
}));

// ===========================================================================
// /financials extras
// ===========================================================================
export const financialExtras = Router();
financialExtras.get('/insights', authenticate, requirePermission('financials', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.insights(church(req), Number(req.query.months) || 12));
}));
financialExtras.get('/budgets', authenticate, requirePermission('financials', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.listBudgets(church(req), Number(req.query.year) || undefined));
}));
financialExtras.post('/budgets', authenticate, requirePermission('financials', 'create'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.saveBudget(church(req), req.body || {}, (req.user as any).id), 'Budget created', 201);
}));
financialExtras.put('/budgets/:id', authenticate, requirePermission('financials', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.saveBudget(church(req), req.body || {}, (req.user as any).id, uuid(req.params.id)), 'Budget updated');
}));
financialExtras.delete('/budgets/:id', authenticate, requirePermission('financials', 'delete'), withApproval(
    { key: 'financials.budget.delete', module: 'financials', label: 'Delete budget', description: 'Removing an approved budget line', defaultEnabled: true, summarize: (req) => `Delete budget ${req.params.id}` },
    catchAsync(async (req, res) => {
        await financeInsights.deleteBudget(church(req), uuid(req.params.id));
        successResponse(res, null, 'Budget deleted');
    })
));
financialExtras.get('/giving-statements/:memberId', authenticate, requirePermission('financials', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.givingStatement(church(req), uuid(req.params.memberId, 'member'), Number(req.query.year) || new Date().getFullYear()));
}));
financialExtras.post('/giving-statements/:memberId/email', authenticate, requirePermission('financials', 'export'), catchAsync(async (req, res) => {
    successResponse(res, await financeInsights.emailGivingStatement(church(req), uuid(req.params.memberId, 'member'), Number(req.body?.year) || new Date().getFullYear(), (req.user as any).id), 'Statement emailed');
}));

// ===========================================================================
// /reports/church-overview
// ===========================================================================
export const reportExtras = Router();
reportExtras.get('/church-overview', authenticate, requirePermission('reports', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await churchReport.build(req.user, (req.query.startDate as string) || undefined, (req.query.endDate as string) || undefined));
}));

// ===========================================================================
// /privacy  (NDPA 2023 / GDPR)
// ===========================================================================
export const privacyRoutes = Router();

// Public data-subject request form (rate limited). The church id comes from the
// church's privacy page link.
privacyRoutes.post('/public/requests', publicWriteLimiter, catchAsync(async (req: Request, res: Response) => {
    const { churchId, name, email, phone, requestType, details } = req.body || {};
    uuid(churchId, 'church');
    const { rowCount } = await pool.query(`SELECT 1 FROM churches WHERE id = $1 AND deleted_at IS NULL`, [churchId]);
    if (!rowCount) throw new AppError('Church not found', 404);
    const r = await privacyService.createRequest(churchId, { subjectName: name, subjectEmail: email, subjectPhone: phone, requestType, details });
    successResponse(res, { id: r.id, dueAt: r.due_at }, 'Request received. We will respond within 30 days after verifying your identity.', 201);
}));
privacyRoutes.get('/public/purposes', (_req, res) => successResponse(res, CONSENT_PURPOSES.map(({ key, label }) => ({ key, label }))));

/** Who the controller is and how to reach their DPO — shown on the public privacy notice. */
privacyRoutes.get('/public/notice/:churchId', catchAsync(async (req: Request, res: Response) => {
    const churchId = String(req.params.churchId);
    if (!/^[0-9a-f-]{36}$/i.test(churchId)) throw new AppError('Church not found', 404);
    const { rows } = await pool.query(`SELECT name, email, phone, address, city, state, country FROM churches WHERE id = $1`, [churchId]);
    if (!rows[0]) throw new AppError('Church not found', 404);
    const r = await privacyService.getRetention(churchId);
    successResponse(res, {
        controller: {
            name: rows[0].name,
            email: rows[0].email || null,
            phone: rows[0].phone || null,
            address: [rows[0].address, rows[0].city, rows[0].state, rows[0].country].filter(Boolean).join(', ') || null,
        },
        dpo: r.dpoName || r.dpoEmail ? { name: r.dpoName || null, email: r.dpoEmail || null } : null,
        noticeUrl: r.privacyNoticeUrl || null,
        retention: {
            firstTimerDays: r.staleFirstTimerDays,
            messageHistoryDays: r.smsHistoryDays,
            auditLogDays: r.auditLogDays,
        },
    });
}));

privacyRoutes.use(authenticate);
privacyRoutes.get('/overview', requirePermission('privacy', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.overview(church(req)));
}));
privacyRoutes.put('/retention', requirePermission('privacy', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.saveRetention(church(req), req.body || {}), 'Retention settings saved');
}));
privacyRoutes.post('/retention/apply', requirePermission('privacy', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.applyRetentionLogged(church(req)), 'Retention applied');
}));

privacyRoutes.get('/retention/runs', requirePermission('privacy', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.retentionRuns((req.user as any).churchId));
}));
privacyRoutes.get('/members/:memberId/consents', requirePermission('privacy', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.memberConsents(church(req), uuid(req.params.memberId, 'member')));
}));
privacyRoutes.post('/members/:memberId/consents', requirePermission('privacy', 'edit'), catchAsync(async (req, res) => {
    const { purpose, granted, source } = req.body || {};
    if (typeof granted !== 'boolean') throw new AppError('granted must be true or false', 400);
    successResponse(res, await privacyService.recordConsent(church(req), uuid(req.params.memberId, 'member'), purpose, granted, { source, userId: (req.user as any).id, ip: req.ip }), 'Consent recorded');
}));
privacyRoutes.get('/members/:memberId/export', requirePermission('privacy', 'export'), catchAsync(async (req, res) => {
    const data = await privacyService.exportMemberData(church(req), uuid(req.params.memberId, 'member'));
    res.setHeader('Content-Disposition', `attachment; filename="subject-access-${req.params.memberId}.json"`);
    successResponse(res, data);
}));
privacyRoutes.post('/members/:memberId/erase', requirePermission('privacy', 'delete'), withApproval(
    {
        key: 'privacy.erase', module: 'privacy', label: 'Erase member personal data', description: 'Irreversible anonymisation (right to erasure)',
        defaultEnabled: true, summarize: (req) => `Erase personal data of member ${req.params.memberId}${req.body?.requestId ? ` (request ${req.body.requestId})` : ''}`,
    },
    catchAsync(async (req, res) => {
        if (req.body?.confirm !== 'ERASE') throw new AppError('Type ERASE to confirm', 400);
        successResponse(res, await privacyService.eraseMember(church(req), uuid(req.params.memberId, 'member'), (req.user as any).id, req.body?.requestId), 'Personal data erased');
    })
));
privacyRoutes.get('/requests', requirePermission('privacy', 'view'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.listRequests(church(req), (req.query.status as string) || undefined));
}));
privacyRoutes.post('/requests', requirePermission('privacy', 'create'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.createRequest(church(req), req.body || {}, (req.user as any).id), 'Request logged', 201);
}));
privacyRoutes.patch('/requests/:id', requirePermission('privacy', 'edit'), catchAsync(async (req, res) => {
    successResponse(res, await privacyService.updateRequest(church(req), uuid(req.params.id), req.body || {}, (req.user as any).id), 'Request updated');
}));
