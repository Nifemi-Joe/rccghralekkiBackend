// src/routes/forum.routes.ts
// Community forum. Mounted at /community. Every route needs a login.
import { Router, Request } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { forumService, ForumUser } from '@services/ForumService';

const router = Router();
router.use(authenticate);

const who = (req: Request): ForumUser => {
    const u = req.user as any;
    return { id: u.id, churchId: u.churchId ?? null, email: u.email ?? null };
};
const id = (v: unknown) => {
    if (typeof v !== 'string' || !/^[0-9a-f-]{36}$/i.test(v)) throw new AppError('Invalid id', 400);
    return v;
};

router.get('/me', catchAsync(async (req, res) => {
    successResponse(res, { isModerator: forumService.isModerator(who(req)) });
}));

router.get('/stats', catchAsync(async (_req, res) => {
    successResponse(res, await forumService.stats());
}));

router.get('/categories', catchAsync(async (_req, res) => {
    successResponse(res, await forumService.categories());
}));

router.get('/threads', catchAsync(async (req, res) => {
    successResponse(res, await forumService.listThreads(who(req), {
        category: typeof req.query.category === 'string' ? req.query.category : undefined,
        q: typeof req.query.q === 'string' ? req.query.q : undefined,
        sort: typeof req.query.sort === 'string' ? req.query.sort : undefined,
        page: Number(req.query.page) || 1,
        mine: req.query.mine === 'true',
    }));
}));

router.post('/threads', catchAsync(async (req, res) => {
    successResponse(res, await forumService.createThread(who(req), req.body || {}), 'Your topic is live', 201);
}));

router.get('/threads/:id', catchAsync(async (req, res) => {
    successResponse(res, await forumService.getThread(who(req), id(req.params.id)));
}));

router.patch('/threads/:id', catchAsync(async (req, res) => {
    successResponse(res, await forumService.updateThread(who(req), id(req.params.id), req.body || {}), 'Saved');
}));

router.delete('/threads/:id', catchAsync(async (req, res) => {
    successResponse(res, await forumService.deleteThread(who(req), id(req.params.id)), 'Topic deleted');
}));

router.patch('/threads/:id/moderate', catchAsync(async (req, res) => {
    successResponse(res, await forumService.moderateThread(who(req), id(req.params.id), req.body || {}), 'Updated');
}));

router.post('/threads/:id/answer', catchAsync(async (req, res) => {
    const postId = req.body?.postId ? id(req.body.postId) : null;
    successResponse(res, await forumService.markAnswer(who(req), id(req.params.id), postId), postId ? 'Marked as the answer' : 'Answer cleared');
}));

router.post('/threads/:id/vote', catchAsync(async (req, res) => {
    successResponse(res, await forumService.toggleVote(who(req), 'thread', id(req.params.id)));
}));

router.post('/threads/:id/posts', catchAsync(async (req, res) => {
    successResponse(res, await forumService.reply(who(req), id(req.params.id), req.body || {}), 'Reply posted', 201);
}));

router.patch('/posts/:id', catchAsync(async (req, res) => {
    successResponse(res, await forumService.updatePost(who(req), id(req.params.id), req.body || {}), 'Saved');
}));

router.delete('/posts/:id', catchAsync(async (req, res) => {
    successResponse(res, await forumService.deletePost(who(req), id(req.params.id)), 'Reply deleted');
}));

router.post('/posts/:id/vote', catchAsync(async (req, res) => {
    successResponse(res, await forumService.toggleVote(who(req), 'post', id(req.params.id)));
}));

router.post('/reports', catchAsync(async (req, res) => {
    successResponse(res, await forumService.report(who(req), req.body || {}), 'Thanks — a moderator will take a look');
}));

router.get('/reports', catchAsync(async (req, res) => {
    successResponse(res, await forumService.reportQueue(who(req)));
}));

router.post('/reports/:id/resolve', catchAsync(async (req, res) => {
    const action = req.body?.action === 'remove' ? 'remove' : 'dismiss';
    successResponse(res, await forumService.resolveReport(who(req), id(req.params.id), action), action === 'remove' ? 'Removed' : 'Dismissed');
}));

export default router;
