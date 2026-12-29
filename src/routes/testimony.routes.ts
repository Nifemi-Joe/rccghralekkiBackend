// src/routes/testimony.routes.ts
// Mounted at /testimonies. Every member can read, share and submit;
// moderation needs the testimonies permission.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { testimonies } from '@services/TestimonyService';
import { actor, can, qs, requireCan, uuidParam } from '@utils/routeHelpers';

const router = Router();
router.use(authenticate);

router.get('/', catchAsync(async (req, res) => {
    const a = actor(req);
    const out = await testimonies.feed(a, { category: qs(req, 'category', 30), q: qs(req, 'q'), mine: req.query.mine === 'true', page: Number(req.query.page) || 1 });
    successResponse(res, { ...out, canModerate: await can(a, 'testimonies', 'approve') });
}));

router.get('/review', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'testimonies', 'view');
    successResponse(res, await testimonies.queue(a, qs(req, 'status', 20)));
}));

router.post('/', catchAsync(async (req, res) => {
    successResponse(res, await testimonies.submitFromApp(actor(req), req.body || {}), 'Thank you! The church will review your testimony before it is shared.', 201);
}));

router.get('/:id', catchAsync(async (req, res) => {
    successResponse(res, await testimonies.get(actor(req), uuidParam(req.params.id)));
}));

router.put('/:id', catchAsync(async (req, res) => {
    successResponse(res, await testimonies.update(actor(req), uuidParam(req.params.id), req.body || {}), 'Saved');
}));

router.delete('/:id', catchAsync(async (req, res) => {
    successResponse(res, await testimonies.remove(actor(req), uuidParam(req.params.id)), 'Deleted');
}));

router.post('/:id/like', catchAsync(async (req, res) => {
    const a = actor(req);
    successResponse(res, await testimonies.toggleLike(a.churchId, uuidParam(req.params.id), `u:${a.id}`));
}));

router.post('/:id/share', catchAsync(async (req, res) => {
    successResponse(res, await testimonies.recordShare(actor(req).churchId, uuidParam(req.params.id)));
}));

router.post('/:id/moderate/:action', catchAsync(async (req, res) => {
    const a = actor(req);
    const action = String(req.params.action);
    if (!['approve', 'reject', 'archive', 'feature', 'unfeature', 'visibility'].includes(action)) throw new AppError('Unknown action', 400);
    await requireCan(a, 'testimonies', action === 'approve' || action === 'reject' ? 'approve' : 'edit');
    successResponse(res, await testimonies.moderate(a, uuidParam(req.params.id), action as any, req.body || {}), 'Updated');
}));

export default router;
