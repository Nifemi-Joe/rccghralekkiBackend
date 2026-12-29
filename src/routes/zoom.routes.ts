// src/routes/zoom.routes.ts
// Mounted at /zoom.
//   GET    /zoom/status            my connection
//   GET    /zoom/connect?returnTo  → { url } to send the browser to Zoom
//   GET    /zoom/oauth/callback    (public) Zoom redirects here
//   DELETE /zoom/connection        disconnect
//   GET    /zoom/meetings          my upcoming Zoom meetings (to link one to a fellowship)
//   POST   /zoom/webhook           (public, signed) Zoom events
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { zoom } from '@services/ZoomService';
import { actor, appUrl } from '@utils/routeHelpers';
import logger from '@config/logger';

const router = Router();

router.get('/status', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await zoom.status(actor(req).id));
}));

router.get('/connect', authenticate, catchAsync(async (req, res) => {
    successResponse(res, { url: await zoom.connectUrl(actor(req).id, typeof req.query.returnTo === 'string' ? req.query.returnTo : undefined) });
}));

router.get('/oauth/callback', async (req: Request, res: Response) => {
    const code = typeof req.query.code === 'string' ? req.query.code : '';
    const state = typeof req.query.state === 'string' ? req.query.state : '';
    if (!code || !state) return res.redirect(appUrl('/fellowships?zoom=failed'));
    try {
        res.redirect(await zoom.callback(code, state));
    } catch (e: any) {
        logger.error('Zoom callback error', { error: e.message });
        res.redirect(appUrl('/fellowships?zoom=failed'));
    }
});

router.delete('/connection', authenticate, catchAsync(async (req, res) => {
    await zoom.disconnect(actor(req).id);
    successResponse(res, { connected: false }, 'Zoom disconnected');
}));

router.get('/meetings', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await zoom.upcoming(actor(req).id));
}));

router.post('/webhook', async (req: Request, res: Response) => {
    try {
        const out = await zoom.webhook(req.rawBody, req.headers as any, req.body);
        if (out.json) res.status(out.status).json(out.json);
        else res.sendStatus(out.status);
    } catch (e: any) {
        logger.error('Zoom webhook failed', { error: e.message });
        res.sendStatus(500);
    }
});

export default router;
