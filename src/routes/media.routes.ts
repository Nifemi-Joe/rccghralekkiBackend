// src/routes/media.routes.ts
// Mounted at /media.
//   POST /media          (signed in)  multipart "file" (one) or "files" (up to 8)
//   GET  /media/:id      (public)     streams the file; supports Range for video/audio
import { Router, Request, Response, NextFunction } from 'express';
import multer from 'multer';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { mediaService, MAX_BYTES } from '@services/MediaService';
import { uuidParam } from '@utils/routeHelpers';

const router = Router();

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: Math.max(MAX_BYTES.video, MAX_BYTES.image, MAX_BYTES.audio), files: 8 },
});

const receive = (req: Request, res: Response, next: NextFunction) =>
    upload.fields([{ name: 'file', maxCount: 1 }, { name: 'files', maxCount: 8 }])(req, res, (err: any) => {
        if (err instanceof multer.MulterError) {
            return next(new AppError(err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large' : err.message, 413));
        }
        next(err);
    });

router.post('/', authenticate, receive, catchAsync(async (req, res) => {
    const u = req.user as any;
    const groups = (req.files || {}) as Record<string, Express.Multer.File[]>;
    const files = [...(groups.file || []), ...(groups.files || [])];
    if (!files.length) throw new AppError('Choose a file to upload', 400);
    const out = [];
    for (const f of files) {
        out.push(await mediaService.upload({ churchId: u.churchId || null, userId: u.id, purpose: String(req.body?.purpose || 'general') }, f));
    }
    successResponse(res, files.length === 1 && groups.file ? out[0] : out, 'Uploaded', 201);
}));

router.get('/:id', async (req: Request, res: Response) => {
    try {
        const id = uuidParam(req.params.id);
        const m = await mediaService.read(id);
        if (!m.isPublic) throw new AppError('Not found', 404);
        const etag = `"${m.sha256.slice(0, 32)}"`;
        res.setHeader('ETag', etag);
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
        res.setHeader('Content-Disposition', 'inline');
        res.setHeader('Accept-Ranges', 'bytes');
        if (req.headers['if-none-match'] === etag) {
            res.status(304).end();
            return;
        }
        res.type(m.mime);
        const range = req.headers.range;
        if (range && (m.kind === 'video' || m.kind === 'audio')) {
            const match = /^bytes=(\d*)-(\d*)$/.exec(range);
            if (match) {
                const size = m.buf.length;
                let start = match[1] ? parseInt(match[1], 10) : size - parseInt(match[2] || '0', 10);
                let end = match[1] && match[2] ? parseInt(match[2], 10) : size - 1;
                if (!match[1]) end = size - 1;
                start = Math.max(0, start);
                end = Math.min(end, size - 1);
                if (start > end || start >= size) {
                    res.status(416).setHeader('Content-Range', `bytes */${size}`).end();
                    return;
                }
                res.status(206);
                res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
                res.setHeader('Content-Length', String(end - start + 1));
                res.end(m.buf.subarray(start, end + 1));
                return;
            }
        }
        res.setHeader('Content-Length', String(m.buf.length));
        res.end(m.buf);
    } catch (e: any) {
        res.status(e?.statusCode === 400 || e?.statusCode === 404 ? 404 : 500).json({ status: 'error', message: e?.statusCode === 404 || e?.statusCode === 400 ? 'Not found' : 'Could not load this file' });
    }
});

export default router;
