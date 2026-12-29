// src/middleware/publicFormGuard.ts
// One place that protects every public (signed-out) form endpoint:
//   • a rate limit per IP (check-in gets a higher one: shared church Wi-Fi)
//   • a Cloudflare Turnstile bot check (when TURNSTILE_SECRET_KEY is set)
// Mounted in front of the API router. Paths are relative to the API prefix.
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { publicWriteLimiter, publicCheckinLimiter, strictRateLimiter } from '@middleware/rateLimiter';
import { requireHuman } from '@middleware/requireHuman';

interface Rule { method: string; pattern: RegExp; limiter: RequestHandler; human: boolean }

/** For routes that already carry their own rate limiter (auth, church sign-up). */
const ownLimiter: RequestHandler = (_req, _res, next) => next();

const RULES: Rule[] = [
    // Accounts
    { method: 'POST', pattern: /^\/auth\/register\/?$/, limiter: ownLimiter, human: true },
    { method: 'POST', pattern: /^\/auth\/(forgot-password|resend-reset-otp)\/?$/, limiter: ownLimiter, human: true },
    { method: 'POST', pattern: /^\/church\/(register|resend-otp)\/?$/, limiter: ownLimiter, human: true },
    // Members updating their own details
    { method: 'POST', pattern: /^\/member-self-update\/(initiate|lookup-by-name|lookup-by-email|confirm-identity)\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/member-self-update\/(verify-otp|resend-otp)\/?$/, limiter: strictRateLimiter, human: false },
    { method: 'PUT', pattern: /^\/member-self-update\/member\/[^/]+\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/members\/qr-register\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'PUT', pattern: /^\/members\/profile-token\/[^/]+\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/complete-profile\/[^/]+(\/upload)?\/?$/, limiter: publicWriteLimiter, human: true },
    // Giving, absences, privacy requests
    { method: 'POST', pattern: /^\/giving\/public\/[^/]+\/initialize\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/events\/public\/[^/]+\/absence\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/privacy\/public\/requests\/?$/, limiter: publicWriteLimiter, human: true },
    // Account invites (the one-time token is the protection; keep guessing slow)
    { method: 'POST', pattern: /^\/auth\/invite\/[^/]+\/?$/, limiter: strictRateLimiter, human: false },
    // Church website forms
    { method: 'POST', pattern: /^\/site\/[^/]+\/(testimonies|contact|media|shop\/checkout|give\/initialize)\/?$/, limiter: publicWriteLimiter, human: true },
    { method: 'POST', pattern: /^\/site\/[^/]+\/testimonies\/[^/]+\/(like|share)\/?$/, limiter: publicCheckinLimiter, human: false },
    { method: 'POST', pattern: /^\/site\/[^/]+\/shop\/quote\/?$/, limiter: publicCheckinLimiter, human: false },
    // Ministry suite: public survey link and certificate checks
    { method: 'POST', pattern: /^\/public\/surveys\/[^/]+\/?$/, limiter: publicWriteLimiter, human: false },
    { method: 'GET', pattern: /^\/verify\/[^/]+\/?$/, limiter: publicCheckinLimiter, human: false },
    // Public QR check-in
    { method: 'POST', pattern: /^\/(events|attendance)\/checkin\/[^/]+\/?$/, limiter: publicCheckinLimiter, human: true },
];

export const publicFormGuard = (req: Request, res: Response, next: NextFunction): void => {
    const rule = RULES.find((r) => r.method === req.method && r.pattern.test(req.path));
    if (!rule) return next();
    rule.limiter(req, res, (err?: unknown) => {
        if (err) return next(err);
        if (!rule.human) return next();
        void requireHuman(req, res, next);
    });
};
