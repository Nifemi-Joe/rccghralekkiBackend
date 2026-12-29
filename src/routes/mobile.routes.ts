// src/routes/mobile.routes.ts
// API for the iOS/Android app. Mounted at /mobile. All routes need a login.
import { Router, Request } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { mobileService } from '@services/MobileService';

const router = Router();
router.use(authenticate);
const who = (req: Request) => ({ id: (req.user as any).id as string, churchId: (req.user as any).churchId as string });
const uuid = (v: any) => typeof v === 'string' && /^[0-9a-f-]{36}$/i.test(v);

router.get('/services', catchAsync(async (req, res) => {
    successResponse(res, await mobileService.services(who(req).churchId, Number(req.query.days) || 1));
}));

router.get('/services/:instanceId/recent', requirePermission('attendance', 'view'), catchAsync(async (req, res) => {
    if (!uuid(req.params.instanceId)) throw new AppError('Invalid service', 400);
    successResponse(res, await mobileService.recentCheckins(who(req).churchId, req.params.instanceId));
}));

router.get('/me/card', catchAsync(async (req, res) => {
    successResponse(res, await mobileService.memberCard(who(req)));
}));

router.post('/checkin/self', catchAsync(async (req, res) => {
    successResponse(res, await mobileService.selfCheckin(who(req), String(req.body?.scanned || '')), 'You’re checked in');
}));

router.post('/checkin/card', requirePermission('attendance', 'create'), catchAsync(async (req, res) => {
    if (!uuid(req.body?.instanceId)) throw new AppError('Choose the service first', 400);
    successResponse(res, await mobileService.checkinCard(who(req), req.body.instanceId, String(req.body?.card || '')), 'Checked in');
}));

router.post('/checkin/member', requirePermission('attendance', 'create'), catchAsync(async (req, res) => {
    if (!uuid(req.body?.instanceId) || !uuid(req.body?.memberId)) throw new AppError('Choose the service and the member', 400);
    successResponse(res, await mobileService.checkinMemberById(who(req), req.body.instanceId, req.body.memberId), 'Checked in');
}));

router.post('/devices', catchAsync(async (req, res) => {
    successResponse(res, await mobileService.registerDevice(who(req), req.body || {}), 'Device registered');
}));

router.delete('/devices/:token', catchAsync(async (req, res) => {
    successResponse(res, await mobileService.unregisterDevice(who(req).id, decodeURIComponent(req.params.token)));
}));

export default router;
