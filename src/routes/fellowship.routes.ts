// src/routes/fellowship.routes.ts
// House fellowships. Mounted at /fellowships. Every route needs a login; the
// service checks leader / admin rights per fellowship.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { fellowships } from '@services/FellowshipService';
import { actor, isUuid, qs, uuidParam } from '@utils/routeHelpers';

const router = Router();
router.use(authenticate);

router.get('/', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.list(actor(req), qs(req, 'q')));
}));

router.get('/overview', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.overview(actor(req)));
}));

router.get('/meetings/upcoming', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.myUpcoming(actor(req)));
}));

router.post('/', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.create(actor(req), req.body || {}), 'House fellowship created', 201);
}));

router.get('/:id', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.get(actor(req), uuidParam(req.params.id)));
}));

router.put('/:id', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.update(actor(req), uuidParam(req.params.id), req.body || {}), 'Saved');
}));

router.delete('/:id', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.remove(actor(req), uuidParam(req.params.id)), 'Deleted');
}));

// Membership
router.post('/:id/join', catchAsync(async (req, res) => {
    const out = await fellowships.join(actor(req), uuidParam(req.params.id), req.body?.message);
    successResponse(res, out, out.status === 'approved' ? 'You have joined' : 'Request sent — the leader will approve it');
}));

router.post('/:id/leave', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.leave(actor(req), uuidParam(req.params.id)), 'You have left this fellowship');
}));

router.post('/:id/requests/:rowId/:decision', catchAsync(async (req, res) => {
    const d = String(req.params.decision);
    if (d !== 'approve' && d !== 'reject') throw new AppError('Use approve or reject', 400);
    successResponse(res, await fellowships.decide(actor(req), uuidParam(req.params.id), uuidParam(req.params.rowId), d), d === 'approve' ? 'Approved' : 'Declined');
}));

router.post('/:id/members', catchAsync(async (req, res) => {
    const ids = (Array.isArray(req.body?.memberIds) ? req.body.memberIds : []).filter(isUuid);
    if (!ids.length) throw new AppError('Choose members to add', 400);
    successResponse(res, await fellowships.addMembers(actor(req), uuidParam(req.params.id), ids), 'Members added');
}));

router.patch('/:id/members/:memberId', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.setMemberRole(actor(req), uuidParam(req.params.id), uuidParam(req.params.memberId), String(req.body?.role || '')), 'Role updated');
}));

router.delete('/:id/members/:memberId', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.removeMember(actor(req), uuidParam(req.params.id), uuidParam(req.params.memberId)), 'Removed');
}));

// Meetings
router.post('/:id/meetings', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.createMeeting(actor(req), uuidParam(req.params.id), req.body || {}), 'Meeting scheduled', 201);
}));

router.post('/:id/go-live', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.goLive(actor(req), uuidParam(req.params.id), req.body || {}), 'You are live — members have been told');
}));

router.put('/meetings/:mid', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.updateMeeting(actor(req), uuidParam(req.params.mid), req.body || {}), 'Meeting updated');
}));

router.delete('/meetings/:mid', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.cancelMeeting(actor(req), uuidParam(req.params.mid)), 'Meeting cancelled');
}));

router.post('/meetings/:mid/start', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.startMeeting(actor(req), uuidParam(req.params.mid)));
}));

router.post('/meetings/:mid/end', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.endMeeting(actor(req), uuidParam(req.params.mid)), 'Meeting ended');
}));

router.post('/meetings/:mid/join', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.joinMeeting(actor(req), uuidParam(req.params.mid)));
}));

router.post('/meetings/:mid/checkin', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.selfCheckIn(actor(req), uuidParam(req.params.mid)), 'Checked in');
}));

router.get('/meetings/:mid/attendance', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.attendance(actor(req), uuidParam(req.params.mid)));
}));

router.put('/meetings/:mid/attendance', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.saveAttendance(actor(req), uuidParam(req.params.mid), req.body || {}), 'Attendance saved');
}));

router.delete('/meetings/:mid/guests/:rowId', catchAsync(async (req, res) => {
    successResponse(res, await fellowships.removeGuest(actor(req), uuidParam(req.params.mid), uuidParam(req.params.rowId)), 'Removed');
}));

export default router;
