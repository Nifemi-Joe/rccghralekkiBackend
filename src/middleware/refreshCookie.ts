// src/middleware/refreshCookie.ts
// Web sessions keep the refresh token in a Secure, HttpOnly, SameSite cookie so
// page scripts can never read it (Secure Development Guide: sessions).
// The mobile app (X-Client: churchos-mobile) keeps using the token in the body,
// stored in the device's secure storage.
import { Request, Response, NextFunction } from 'express';
import { clientOf } from '@utils/requestContext';

export const REFRESH_COOKIE = 'churchos_rt';
const isProduction = process.env.NODE_ENV === 'production';

const sameSite = (): 'strict' | 'lax' | 'none' => {
    const v = String(process.env.COOKIE_SAMESITE || 'strict').toLowerCase();
    return v === 'none' || v === 'lax' ? v : 'strict';
};

const cookieOptions = () => ({
    httpOnly: true,
    secure: isProduction || sameSite() === 'none',
    sameSite: sameSite(),
    path: `${process.env.API_PREFIX || '/api/v1'}/auth`,
    ...(process.env.COOKIE_DOMAIN ? { domain: process.env.COOKIE_DOMAIN } : {}),
});

export const readRefreshCookie = (req: Request): string | undefined => {
    const raw = req.headers.cookie;
    if (!raw) return undefined;
    for (const part of raw.split(';')) {
        const [k, ...v] = part.trim().split('=');
        if (k === REFRESH_COOKIE) return decodeURIComponent(v.join('='));
    }
    return undefined;
};

export const clearRefreshCookie = (res: Response): void => {
    res.clearCookie(REFRESH_COOKIE, cookieOptions());
};

/** Moves any refreshToken in a successful web response into the cookie. */
export const refreshCookieMiddleware = (req: Request, res: Response, next: NextFunction): void => {
    if (clientOf(req) === 'mobile') return next();
    const json = res.json.bind(res);
    res.json = (body: any) => {
        const holder = body?.data && typeof body.data === 'object' ? body.data : null;
        const token = holder?.refreshToken ?? holder?.tokens?.refreshToken;
        if (res.statusCode < 400 && typeof token === 'string') {
            const p = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'));
            res.cookie(REFRESH_COOKIE, token, { ...cookieOptions(), maxAge: Math.max(0, p.exp * 1000 - Date.now()) });
            if ('refreshToken' in holder) delete holder.refreshToken;
            if (holder.tokens && 'refreshToken' in holder.tokens) delete holder.tokens.refreshToken;
        }
        return json(body);
    };
    next();
};
