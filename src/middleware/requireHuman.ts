// src/middleware/requireHuman.ts
// Bot check for public forms (Secure Development Guide: abuse protection, A.8.21).
// Uses Cloudflare Turnstile. Switched on by setting TURNSTILE_SECRET_KEY; until
// then it lets requests through (development) and logs a warning in production.
import { Request, Response, NextFunction } from 'express';
import { createHash } from 'crypto';
import { AppError } from '@utils/AppError';
import logger from '@config/logger';

const VERIFY_URL = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
let warned = false;

// A browser that passed the check is trusted for 10 minutes, so multi-step
// public flows (look up → send code → save) need only one check.
const PASS_MS = 10 * 60 * 1000;
const passed = new Map<string, number>();
const passKey = (req: Request) => createHash('sha256').update(`${req.ip}|${req.headers['user-agent'] || ''}`).digest('hex');

export const requireHuman = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    const secret = process.env.TURNSTILE_SECRET_KEY;
    if (!secret) {
        if (process.env.NODE_ENV === 'production' && !warned) {
            warned = true;
            logger.warn('SECURITY: TURNSTILE_SECRET_KEY is not set — public forms have rate limits but no bot check.');
        }
        return next();
    }
    try {
        const token = String(req.headers['cf-turnstile-response'] || req.body?.turnstileToken || '');
        const key = passKey(req);
        if (!token && (passed.get(key) || 0) > Date.now()) return next();
        if (!token) throw new AppError('Please complete the security check and try again.', 400);
        const body = new URLSearchParams({ secret, response: token });
        if (req.ip) body.set('remoteip', req.ip);
        const r = await fetch(VERIFY_URL, { method: 'POST', body, signal: AbortSignal.timeout(8000) });
        const data = (await r.json()) as { success?: boolean; 'error-codes'?: string[] };
        if (!data.success) {
            logger.warn('Turnstile check failed', { path: req.originalUrl.split('?')[0], codes: data['error-codes'] });
            throw new AppError('The security check failed. Please refresh the page and try again.', 400);
        }
        if (req.body && 'turnstileToken' in req.body) delete req.body.turnstileToken;
        passed.set(key, Date.now() + PASS_MS);
        if (passed.size > 50_000) for (const [k, exp] of passed) if (exp < Date.now()) passed.delete(k);
        next();
    } catch (error) {
        if (error instanceof AppError) return next(error);
        // Cloudflare unreachable: fail closed, but say so clearly
        logger.error('Turnstile verification unavailable', { error: (error as Error).message });
        next(new AppError('We could not run the security check just now. Please try again in a minute.', 503));
    }
};
