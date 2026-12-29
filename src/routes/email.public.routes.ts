// src/routes/email.public.routes.ts
// Public, signed unsubscribe endpoint (no login). Mounted at /email before the
// authenticated email routes. GET shows a confirmation page; POST (including
// RFC 8058 one-click List-Unsubscribe-Post) records the opt-out.
import { Router, Request, Response } from 'express';
import { pool } from '@config/database';
import { unsubscribe, verifyUnsubscribe } from '@services/EmailUnsubscribe';

const router = Router();

const page = (title: string, body: string) => `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<meta name="robots" content="noindex"><title>${title}</title></head>
<body style="margin:0;font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;background:#f8fafc;color:#0f172a">
<main style="max-width:440px;margin:12vh auto;background:#fff;border:1px solid #e2e8f0;border-radius:16px;padding:32px;text-align:center">${body}</main></body></html>`;

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

async function churchName(id: string) {
    const { rows } = await pool.query(`SELECT name FROM churches WHERE id = $1`, [id]).catch(() => ({ rows: [] as any[] }));
    return rows[0]?.name || 'this church';
}

router.get('/unsubscribe', async (req: Request, res: Response) => {
    const c = String(req.query.c || '');
    const e = String(req.query.e || '');
    const t = String(req.query.t || '');
    const email = /^[0-9a-f-]{36}$/i.test(c) ? verifyUnsubscribe(c, e, t) : null;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (!email) {
        res.status(400).send(page('Link not valid', '<h1 style="font-size:20px">This link is not valid</h1><p>Reply to the email you received and ask to be removed.</p>'));
        return;
    }
    const name = esc(await churchName(c));
    const masked = esc(email.replace(/^(.{2}).*(@.*)$/, '$1***$2'));
    res.send(page('Unsubscribe', `<h1 style="font-size:20px">Unsubscribe from ${name}?</h1>
<p style="color:#475569">${masked} will stop receiving bulk emails (newsletters and announcements) from ${name}.</p>
<form method="post"><input type="hidden" name="c" value="${esc(c)}"><input type="hidden" name="e" value="${esc(e)}"><input type="hidden" name="t" value="${esc(t)}">
<button style="margin-top:12px;background:#2563eb;color:#fff;border:0;border-radius:999px;padding:12px 24px;font-size:15px;cursor:pointer">Unsubscribe</button></form>`));
});

router.post('/unsubscribe', async (req: Request, res: Response) => {
    const c = String(req.body?.c || req.query.c || '');
    const e = String(req.body?.e || req.query.e || '');
    const t = String(req.body?.t || req.query.t || '');
    const email = /^[0-9a-f-]{36}$/i.test(c) ? verifyUnsubscribe(c, e, t) : null;
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    if (!email) {
        res.status(400).send(page('Link not valid', '<h1 style="font-size:20px">This link is not valid</h1>'));
        return;
    }
    await unsubscribe(c, email, req.ip);
    res.send(page('Unsubscribed', `<h1 style="font-size:20px">You’re unsubscribed</h1><p style="color:#475569">You won’t receive bulk emails from ${esc(await churchName(c))} any more. You may still get messages about things you asked for, such as receipts.</p>`));
});

export default router;
