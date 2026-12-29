// src/routes/communicationSchedule.routes.ts
// Mounted at /communication-schedules (communication module, via the module guard).
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { communicationSchedules } from '@services/CommunicationScheduleService';
import { actor, uuidParam } from '@utils/routeHelpers';

const router = Router();
router.use(authenticate);

router.get('/', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.list(actor(req).churchId));
}));

// POST because it reads a draft body; the guard treats it as "create" on communication
router.post('/preview', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.preview(actor(req), req.body || {}));
}));

router.post('/', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.create(actor(req), req.body || {}), 'Schedule created', 201);
}));

router.get('/:id', catchAsync(async (req, res) => {
    const a = actor(req);
    const id = uuidParam(req.params.id);
    successResponse(res, { schedule: await communicationSchedules.get(a.churchId, id), runs: await communicationSchedules.runs(a.churchId, id) });
}));

router.put('/:id', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.update(actor(req), uuidParam(req.params.id), req.body || {}), 'Schedule updated');
}));

router.patch('/:id/status', catchAsync(async (req, res) => {
    const status = String(req.body?.status);
    if (!['active', 'paused', 'cancelled'].includes(status)) throw new AppError('Status must be active, paused or cancelled', 400);
    successResponse(res, await communicationSchedules.setStatus(actor(req), uuidParam(req.params.id), status as any), status === 'active' ? 'Resumed' : status === 'paused' ? 'Paused' : 'Cancelled');
}));

router.post('/:id/send-now', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.sendNow(actor(req), uuidParam(req.params.id)), 'Sent');
}));

router.delete('/:id', catchAsync(async (req, res) => {
    successResponse(res, await communicationSchedules.remove(actor(req), uuidParam(req.params.id)), 'Schedule deleted');
}));

export default router;
