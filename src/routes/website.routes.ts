// src/routes/website.routes.ts
// Church website management. Mounted at /website (signed in).
// Admin actions need the "website" permission; ministry leaders who are editors
// of a page can send updates for approval.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { website, MODULE_LABELS } from '@services/WebsiteService';
import { actor, isUuid, qs, requireCan, uuidParam } from '@utils/routeHelpers';

const router = Router();
router.use(authenticate);

router.get('/overview', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'view');
    successResponse(res, { settings: await website.settings(a.churchId), stats: await website.stats(a.churchId), modules: MODULE_LABELS });
}));

router.put('/settings', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'edit');
    successResponse(res, await website.saveSettings(a, req.body || {}), 'Website settings saved');
}));

router.post('/starter', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'create');
    const out = await website.starter(a);
    successResponse(res, out, out.added ? `Added ${out.added} starter pages as drafts — edit and publish them` : 'Starter pages already exist');
}));

router.get('/content', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'view');
    successResponse(res, await website.listContent(a.churchId, qs(req, 'module', 20)));
}));

router.post('/content', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'create');
    successResponse(res, await website.createContent(a, req.body || {}), 'Saved', 201);
}));

router.put('/content/:id', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'edit');
    successResponse(res, await website.updateContent(a, uuidParam(req.params.id), req.body || {}), 'Saved');
}));

router.delete('/content/:id', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'delete');
    successResponse(res, await website.deleteContent(a, uuidParam(req.params.id)), 'Deleted');
}));

router.put('/content/:id/editors', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'edit');
    const ids = (Array.isArray(req.body?.userIds) ? req.body.userIds : []).filter(isUuid);
    successResponse(res, await website.setEditors(a, uuidParam(req.params.id), ids), 'Editors updated');
}));

// People who have a login (to choose page editors)
router.get('/people', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'edit');
    const q = (qs(req, 'q') || '').toLowerCase();
    const { rows } = await (await import('@config/database')).pool.query(
        `SELECT id, first_name || ' ' || last_name AS name, email, role FROM users
          WHERE church_id = $1 AND deleted_at IS NULL AND status = 'active' AND password_hash <> '!invite-pending'
            AND ($2 = '' OR LOWER(first_name || ' ' || last_name || ' ' || email) LIKE '%' || $2 || '%')
          ORDER BY first_name LIMIT 20`,
        [a.churchId, q]
    );
    successResponse(res, rows);
}));

// Ministry leaders / editors
router.get('/my-pages', catchAsync(async (req, res) => {
    successResponse(res, await website.myEditable(actor(req)));
}));

router.post('/submissions', catchAsync(async (req, res) => {
    successResponse(res, await website.submit(actor(req), req.body || {}), 'Sent for approval', 201);
}));

router.post('/submissions/:id/withdraw', catchAsync(async (req, res) => {
    successResponse(res, await website.withdraw(actor(req), uuidParam(req.params.id)), 'Withdrawn');
}));

// Approvals
router.get('/submissions', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'view');
    successResponse(res, await website.submissions(a.churchId, qs(req, 'status', 20)));
}));

router.post('/submissions/:id/:decision', catchAsync(async (req, res) => {
    const a = actor(req);
    const d = String(req.params.decision);
    if (!['approve', 'reject', 'changes'].includes(d)) throw new AppError('Use approve, reject or changes', 400);
    await requireCan(a, 'website', 'approve');
    successResponse(res, await website.review(a, uuidParam(req.params.id), d as any, req.body?.note), d === 'approve' ? 'Published to the website' : 'Sent back to the editor');
}));

// Contact form messages and prayer requests
router.get('/messages', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'view');
    successResponse(res, await website.messages(a.churchId, qs(req, 'status', 20)));
}));

router.patch('/messages/:id', catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'website', 'edit');
    successResponse(res, await website.setMessageStatus(a, uuidParam(req.params.id), String(req.body?.status || '')), 'Updated');
}));

export default router;
