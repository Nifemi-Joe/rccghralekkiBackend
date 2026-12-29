// src/routes/eventExtras.routes.ts
// Mounted at /events BEFORE the main event router. Auth is applied per route so
// that public check-in paths handled by the main router are not intercepted.
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { publicWriteLimiter } from '@middleware/rateLimiter';
import { eventEngagement, ABSENCE_REASONS } from '@services/EventEngagementService';
import { analyticsService, SERVICE_FACTORS } from '@services/AnalyticsService';
import { withApproval } from '@services/ApprovalService';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';

const router = Router();
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const requireUuid = (v: string, label = 'id') => {
    if (!UUID.test(v)) throw new AppError(`Invalid ${label}`, 400);
    return v;
};

// ---------------------------------------------------------------------------
// Public: "I can't make it" link shared with members (no login)
// ---------------------------------------------------------------------------
router.get('/public/:eventId', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await eventEngagement.publicEventInfo(requireUuid(req.params.eventId, 'event')));
}));

router.post('/public/:eventId/absence', publicWriteLimiter, catchAsync(async (req: Request, res: Response) => {
    const { name, phone, email, reasonCategory, reason, consent } = req.body || {};
    if (!consent) throw new AppError('Please confirm we may use these details to follow up with you', 400);
    if (!phone && !email) throw new AppError('Please give a phone number or email so we can match your record', 400);
    successResponse(res, await eventEngagement.submitAbsence(requireUuid(req.params.eventId, 'event'), { name, phone, email, reasonCategory, reason }), 'Thank you — we have let the church know', 201);
}));

// ---------------------------------------------------------------------------
// Authenticated
// ---------------------------------------------------------------------------
router.get('/meta/engagement', authenticate, (_req: Request, res: Response) => {
    successResponse(res, { absenceReasons: ABSENCE_REASONS, serviceFactors: SERVICE_FACTORS });
});

// Any signed-in user can tell the church they will be absent (for themselves)
router.post('/:eventId/absence', authenticate, catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const { reasonCategory, reason, memberId, instanceId, name, phone, email } = req.body || {};
    // Recording on behalf of someone else needs events.create
    if (memberId || name) {
        const { accessControl } = await import('@services/AccessControlService');
        if (!(await accessControl.can(user, 'events', 'create'))) throw new AppError('You can only submit an absence for yourself', 403);
    }
    successResponse(res, await eventEngagement.submitAbsence(requireUuid(req.params.eventId, 'event'),
        { reasonCategory, reason, memberId, instanceId, name, phone, email }, { churchId: user.churchId, userId: memberId ? undefined : user.id }), 'Absence recorded', 201);
}));

router.get('/absences/list', authenticate, requirePermission('events', 'view'), catchAsync(async (req: Request, res: Response) => {
    const { eventId, status, days } = req.query as Record<string, string>;
    successResponse(res, await eventEngagement.listAbsences((req.user as any).churchId, { eventId, status, days: days ? Number(days) : undefined }));
}));

router.patch('/absences/:id', authenticate, requirePermission('events', 'edit'), catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    successResponse(res, await eventEngagement.updateAbsence(user.churchId, requireUuid(req.params.id), req.body || {}, user), 'Notice updated');
}));

// Event updates
router.get('/updates/list', authenticate, requirePermission('events', 'view'), catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await eventEngagement.listUpdates((req.user as any).churchId, (req.query.eventId as string) || undefined));
}));

router.post('/:eventId/updates/preview', authenticate, requirePermission('events', 'create'), catchAsync(async (req: Request, res: Response) => {
    const { audience, channels, bodyHtml } = req.body || {};
    successResponse(res, await eventEngagement.previewUpdate((req.user as any).churchId, requireUuid(req.params.eventId, 'event'), audience || { type: 'all_members' }, channels || ['in_app'], bodyHtml || ''));
}));

router.post(
    '/:eventId/updates',
    authenticate,
    requirePermission('events', 'create'),
    withApproval(
        {
            key: 'events.update.broadcast',
            module: 'events',
            label: 'Broadcast event update',
            description: 'Sending an event update to members by SMS/email/WhatsApp',
            defaultEnabled: false,
            summarize: (req) => `Send event update "${req.body?.title}" via ${(req.body?.channels || []).join(', ')} to ${req.body?.audience?.type || 'all members'}`,
        },
        catchAsync(async (req: Request, res: Response) => {
            const user = req.user as any;
            successResponse(res, await eventEngagement.postUpdate(user.churchId, requireUuid(req.params.eventId, 'event'), req.body || {}, user), 'Update posted — delivery in progress', 201);
        })
    )
);

// Service factors (what happened at a service: food, guest minister…)
router.get('/instances/factors/recent', authenticate, requirePermission('attendance', 'view'), catchAsync(async (req: Request, res: Response) => {
    successResponse(res, { instances: await analyticsService.listInstancesForFactors((req.user as any).churchId, Number(req.query.limit) || 30), factors: SERVICE_FACTORS });
}));

router.put('/instances/:instanceId/factors', authenticate, requirePermission('attendance', 'edit'), catchAsync(async (req: Request, res: Response) => {
    const saved = await analyticsService.saveServiceFactors((req.user as any).churchId, requireUuid(req.params.instanceId, 'instance'), req.body?.factors || {});
    if (!saved) throw new AppError('Service not found', 404);
    successResponse(res, saved, 'Service details saved');
}));

export default router;
