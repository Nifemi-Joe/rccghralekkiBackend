// src/services/SessionService.ts
// Server-side sessions (Secure Development Guide: sessions; ISO 27001 A.8.5).
//   • Every sign-in creates a session row. Tokens carry its id (sid) and the
//     user's token_version (tv).
//   • Access tokens are short-lived (default 15 min). Refresh tokens rotate and
//     only work inside the session's idle and absolute windows.
//   • A password, role, status, email or church change bumps users.token_version
//     (database trigger), so every older token is refused on its next use.
//   • Sign-out ends one session; "sign out everywhere" ends them all.
//   • The role used for permission checks is always read from the database,
//     never trusted from the token.
import jwt, { SignOptions } from 'jsonwebtoken';
import { pool } from '@config/database';
import { getJwtRefreshSecret, getJwtSecret } from '@config/security';
import { AppError } from '@utils/AppError';
import { getRequestContext } from '@utils/requestContext';
import logger from '@config/logger';

const num = (v: string | undefined, d: number) => (Number(v) > 0 ? Number(v) : d);

export const SESSION_POLICY = {
    accessTtl: (process.env.ACCESS_TOKEN_TTL || '15m') as SignOptions['expiresIn'],
    web: {
        idleMinutes: num(process.env.SESSION_IDLE_MINUTES, 60),
        absoluteHours: num(process.env.SESSION_ABSOLUTE_HOURS, 12),
    },
    mobile: {
        idleMinutes: num(process.env.MOBILE_SESSION_IDLE_MINUTES, 14 * 24 * 60),
        absoluteHours: num(process.env.MOBILE_SESSION_ABSOLUTE_HOURS, 60 * 24),
    },
};

export interface SessionUser {
    id: string;
    email: string;
    church_id: string;
    role: string;
    first_name?: string;
    last_name?: string;
    must_reset_password?: boolean;
}

export interface LiveIdentity {
    id: string;
    email: string;
    churchId: string;
    role: string;
    first_name: string;
    last_name: string;
    sid: string;
}

interface CacheEntry { at: number; identity: LiveIdentity | null; reason?: string }
const CACHE_MS = Number(process.env.SESSION_CACHE_MS ?? 30_000);
const cache = new Map<string, CacheEntry>();

const policyFor = (client: 'web' | 'mobile') => SESSION_POLICY[client];

export class SessionService {
    /** Create a session for a successful sign-in and return its tokens. */
    async issue(user: SessionUser, existingSessionId?: string): Promise<{ accessToken: string; refreshToken: string; sessionId: string; expiresIn: number }> {
        const ctx = getRequestContext();
        let sid = existingSessionId;
        if (!sid) {
            const p = policyFor(ctx.client);
            const { rows } = await pool.query(
                `INSERT INTO user_sessions (user_id, church_id, client, ip_address, user_agent, idle_expires_at, absolute_expires_at)
                 VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(mins => $6), NOW() + make_interval(hours => $7))
                 RETURNING id`,
                [user.id, user.church_id || null, ctx.client, ctx.ip, ctx.userAgent, p.idleMinutes, p.absoluteHours]
            );
            sid = rows[0].id as string;
        }
        const { rows: v } = await pool.query(`SELECT token_version FROM users WHERE id = $1`, [user.id]);
        const tv = Number(v[0]?.token_version ?? 0);
        // Computed in the database: server and database clocks may be in different time zones
        const { rows: s } = await pool.query(`SELECT EXTRACT(EPOCH FROM absolute_expires_at - NOW())::int AS secs FROM user_sessions WHERE id = $1`, [sid]);
        const absoluteSeconds = Math.max(60, Number(s[0].secs));

        const accessToken = jwt.sign(
            { id: user.id, email: user.email, churchId: user.church_id, role: user.role, mustResetPassword: !!user.must_reset_password, sid, tv },
            getJwtSecret(),
            { expiresIn: SESSION_POLICY.accessTtl }
        );
        const refreshToken = jwt.sign({ id: user.id, sid, tv, typ: 'refresh' }, getJwtRefreshSecret(), { expiresIn: absoluteSeconds });
        const decoded = jwt.decode(accessToken) as { exp: number };
        return { accessToken, refreshToken, sessionId: sid!, expiresIn: decoded.exp - Math.floor(Date.now() / 1000) };
    }

    /** Exchange a refresh token for new tokens, enforcing idle and absolute timeouts. */
    async refresh(refreshToken: string) {
        let decoded: { id: string; sid?: string; tv?: number };
        try {
            decoded = jwt.verify(refreshToken, getJwtRefreshSecret()) as any;
        } catch {
            throw new AppError('Your session has ended. Please sign in again.', 401);
        }
        if (!decoded.sid) throw new AppError('Your session has ended. Please sign in again.', 401);

        const { rows } = await pool.query(
            `SELECT s.id, s.client, s.revoked_at,
                    (s.revoked_at IS NOT NULL OR s.idle_expires_at <= NOW() OR s.absolute_expires_at <= NOW()) AS ended,
                    u.id AS user_id, u.email, u.church_id, u.role, u.first_name, u.last_name, u.token_version,
                    u.must_reset_password, (to_jsonb(u) ->> 'status') AS status
               FROM user_sessions s JOIN users u ON u.id = s.user_id
              WHERE s.id = $1 AND s.user_id = $2`,
            [decoded.sid, decoded.id]
        );
        const r = rows[0];
        const ended = !r || r.ended;
        if (ended || Number(r.token_version) !== Number(decoded.tv ?? -1) || (r.status && r.status !== 'active')) {
            if (r && !r.revoked_at) {
                await this.revokeSession(r.id, ended ? 'expired' : 'credentials_changed').catch(() => undefined);
            }
            throw new AppError('Your session has ended. Please sign in again.', 401);
        }

        const p = policyFor(r.client);
        await pool.query(
            `UPDATE user_sessions
                SET last_seen_at = NOW(),
                    idle_expires_at = LEAST(NOW() + make_interval(mins => $2), absolute_expires_at)
              WHERE id = $1`,
            [r.id, p.idleMinutes]
        );
        return this.issue(
            { id: r.user_id, email: r.email, church_id: r.church_id, role: r.role, must_reset_password: r.must_reset_password },
            r.id
        );
    }

    /**
     * Check an access token's session and return the CURRENT identity from the
     * database (role, church, name). Cached for 30 seconds per session.
     */
    async resolve(decoded: { id: string; sid?: string; tv?: number }): Promise<LiveIdentity> {
        if (!decoded.sid) throw new AppError('Your session has ended. Please sign in again.', 401);
        const key = `${decoded.sid}:${decoded.tv}`;
        const hit = cache.get(key);
        if (hit && Date.now() - hit.at < CACHE_MS) {
            if (!hit.identity) throw new AppError(hit.reason || 'Your session has ended. Please sign in again.', 401);
            return hit.identity;
        }
        const { rows } = await pool.query(
            `SELECT (s.revoked_at IS NOT NULL OR s.absolute_expires_at <= NOW()) AS ended, u.id, u.email, u.church_id, u.role, u.first_name, u.last_name,
                    u.token_version, (to_jsonb(u) ->> 'status') AS status
               FROM user_sessions s JOIN users u ON u.id = s.user_id
              WHERE s.id = $1 AND s.user_id = $2`,
            [decoded.sid, decoded.id]
        );
        const r = rows[0];
        let identity: LiveIdentity | null = null;
        let reason: string | undefined;
        if (!r || r.ended) reason = 'Your session has ended. Please sign in again.';
        else if (Number(r.token_version) !== Number(decoded.tv ?? -1)) reason = 'Your account details changed. Please sign in again.';
        else if (r.status && r.status !== 'active') reason = 'Your account is not active. Please contact your administrator.';
        else identity = { id: r.id, email: r.email, churchId: r.church_id, role: r.role, first_name: r.first_name, last_name: r.last_name, sid: decoded.sid };
        cache.set(key, { at: Date.now(), identity, reason });
        if (cache.size > 20_000) cache.clear();
        if (!identity) throw new AppError(reason!, 401);
        return identity;
    }

    async revokeSession(sessionId: string, reason = 'signed_out'): Promise<void> {
        await pool.query(
            `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $2 WHERE id = $1 AND revoked_at IS NULL`,
            [sessionId, reason]
        );
        for (const k of cache.keys()) if (k.startsWith(`${sessionId}:`)) cache.delete(k);
    }

    /** End every session for a user (optionally keeping one). */
    async revokeAll(userId: string, reason: string, keepSessionId?: string): Promise<number> {
        const { rows } = await pool.query(
            `UPDATE user_sessions SET revoked_at = NOW(), revoked_reason = $2
              WHERE user_id = $1 AND revoked_at IS NULL AND ($3::uuid IS NULL OR id <> $3::uuid)
              RETURNING id`,
            [userId, reason, keepSessionId || null]
        );
        for (const r of rows) for (const k of cache.keys()) if (k.startsWith(`${r.id}:`)) cache.delete(k);
        logger.info('Sessions revoked', { userId, count: rows.length, reason });
        return rows.length;
    }

    async list(userId: string, currentSessionId?: string) {
        const { rows } = await pool.query(
            `SELECT id, client, ip_address, user_agent, created_at, last_seen_at, absolute_expires_at
               FROM user_sessions
              WHERE user_id = $1 AND revoked_at IS NULL AND absolute_expires_at > NOW() AND idle_expires_at > NOW()
              ORDER BY last_seen_at DESC`,
            [userId]
        );
        return rows.map((r) => ({ ...r, current: r.id === currentSessionId }));
    }

    /** Housekeeping: drop sessions that ended more than 30 days ago. */
    async purgeOld(): Promise<number> {
        const { rowCount } = await pool.query(
            `DELETE FROM user_sessions
              WHERE (revoked_at IS NOT NULL AND revoked_at < NOW() - INTERVAL '30 days')
                 OR absolute_expires_at < NOW() - INTERVAL '30 days'`
        );
        return rowCount || 0;
    }
}

export const sessionService = new SessionService();
