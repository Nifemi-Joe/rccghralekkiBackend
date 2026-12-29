// src/services/ZoomService.ts
// Each fellowship leader connects THEIR OWN Zoom account (OAuth, user-managed
// Zoom app). Meetings are created on the leader's account; members get the join
// link; the leader's start link is fetched fresh from Zoom when they go live and
// is never stored. Tokens are encrypted at rest (DATA_ENCRYPTION_KEY).
//
// Zoom app (marketplace.zoom.us → Develop → Build App → General App, user-managed):
//   Redirect URL:  ZOOM_REDIRECT_URI  (https://<api>/api/v1/zoom/oauth/callback)
//   Scopes:        meeting:write:meeting, meeting:read:meeting, meeting:read:list_meetings,
//                  meeting:delete:meeting, user:read:user
//                  (classic names: meeting:write, meeting:read, user:read)
//   Event subscription (optional): https://<api>/api/v1/zoom/webhook with
//                  meeting.started, meeting.ended, app_deauthorized; secret → ZOOM_WEBHOOK_SECRET_TOKEN
import axios from 'axios';
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { decryptString, encryptString, randomToken } from '@utils/crypto';
import { appUrl } from '@utils/routeHelpers';

const OAUTH_BASE = () => (process.env.ZOOM_OAUTH_BASE || 'https://zoom.us').replace(/\/$/, '');
const API_BASE = () => (process.env.ZOOM_API_BASE || 'https://api.zoom.us/v2').replace(/\/$/, '');
const basic = () => Buffer.from(`${process.env.ZOOM_CLIENT_ID}:${process.env.ZOOM_CLIENT_SECRET}`).toString('base64');

export interface ZoomMeeting {
    id: string;
    join_url: string;
    password?: string;
    start_time?: string;
    topic?: string;
    duration?: number;
}

class ZoomService {
    configured(): boolean {
        return !!(process.env.ZOOM_CLIENT_ID && process.env.ZOOM_CLIENT_SECRET && process.env.ZOOM_REDIRECT_URI);
    }

    private requireConfigured() {
        if (!this.configured()) throw new AppError('Zoom is not set up on this server yet. Ask the platform administrator to add the Zoom app keys.', 503);
    }

    async status(userId: string) {
        const { rows } = await pool.query(`SELECT zoom_email, zoom_name, connected_at FROM zoom_connections WHERE user_id = $1`, [userId]);
        return { available: this.configured(), connected: !!rows[0], account: rows[0] ? { email: rows[0].zoom_email, name: rows[0].zoom_name, connectedAt: rows[0].connected_at } : null };
    }

    async connectUrl(userId: string, returnTo?: string): Promise<string> {
        this.requireConfigured();
        const state = randomToken(32).slice(0, 43);
        const safeReturn = returnTo && /^\/[A-Za-z0-9/_\-?=&.%]*$/.test(returnTo) ? returnTo.slice(0, 300) : '/fellowships';
        await pool.query(`DELETE FROM zoom_oauth_states WHERE created_at < NOW() - INTERVAL '1 hour'`);
        await pool.query(`INSERT INTO zoom_oauth_states (state, user_id, return_to) VALUES ($1,$2,$3)`, [state, userId, safeReturn]);
        const q = new URLSearchParams({ response_type: 'code', client_id: process.env.ZOOM_CLIENT_ID!, redirect_uri: process.env.ZOOM_REDIRECT_URI!, state });
        return `${OAUTH_BASE()}/oauth/authorize?${q.toString()}`;
    }

    /** OAuth redirect target. Returns where to send the browser. */
    async callback(code: string, state: string): Promise<string> {
        this.requireConfigured();
        const { rows } = await pool.query(
            `DELETE FROM zoom_oauth_states WHERE state = $1 AND created_at > NOW() - INTERVAL '15 minutes' RETURNING user_id, return_to`,
            [String(state).slice(0, 43)]
        );
        const st = rows[0];
        if (!st) return appUrl('/fellowships?zoom=expired');
        const sep = (st.return_to || '/fellowships').includes('?') ? '&' : '?';
        try {
            const tok = await axios.post(`${OAUTH_BASE()}/oauth/token`, new URLSearchParams({ grant_type: 'authorization_code', code, redirect_uri: process.env.ZOOM_REDIRECT_URI! }).toString(), {
                headers: { Authorization: `Basic ${basic()}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 15000,
            });
            const t = tok.data;
            const me = await axios.get(`${API_BASE()}/users/me`, { headers: { Authorization: `Bearer ${t.access_token}` }, timeout: 15000 });
            const u = me.data || {};
            const church = await pool.query(`SELECT church_id FROM users WHERE id = $1`, [st.user_id]);
            await pool.query(
                `INSERT INTO zoom_connections (user_id, church_id, zoom_user_id, zoom_email, zoom_name, access_token_enc, refresh_token_enc, expires_at, scopes)
                 VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() + ($8 || ' seconds')::interval, $9)
                 ON CONFLICT (user_id) DO UPDATE SET church_id=$2, zoom_user_id=$3, zoom_email=$4, zoom_name=$5, access_token_enc=$6, refresh_token_enc=$7,
                        expires_at = NOW() + ($8 || ' seconds')::interval, scopes=$9, connected_at=NOW(), updated_at=NOW()`,
                [st.user_id, church.rows[0]?.church_id || null, String(u.id || ''), u.email || null, `${u.first_name || ''} ${u.last_name || ''}`.trim() || null,
                    encryptString(t.access_token), encryptString(t.refresh_token), String(Math.max(60, Number(t.expires_in) || 3600)), String(t.scope || '').slice(0, 500)]
            );
            return appUrl(`${st.return_to}${sep}zoom=connected`);
        } catch (e: any) {
            logger.error('Zoom OAuth callback failed', { status: e?.response?.status, error: e?.response?.data?.reason || e.message });
            return appUrl(`${st.return_to}${sep}zoom=failed`);
        }
    }

    private async accessToken(userId: string): Promise<string> {
        this.requireConfigured();
        const { rows } = await pool.query(`SELECT * FROM zoom_connections WHERE user_id = $1`, [userId]);
        const c = rows[0];
        if (!c) throw new AppError('Connect your Zoom account first', 409);
        if (new Date(c.expires_at).getTime() - Date.now() > 60_000) return decryptString(c.access_token_enc);
        // Refresh (Zoom rotates the refresh token every time)
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const locked = (await client.query(`SELECT * FROM zoom_connections WHERE user_id = $1 FOR UPDATE`, [userId])).rows[0];
            if (new Date(locked.expires_at).getTime() - Date.now() > 60_000) {
                await client.query('COMMIT');
                return decryptString(locked.access_token_enc);
            }
            let t: any;
            try {
                const r = await axios.post(`${OAUTH_BASE()}/oauth/token`, new URLSearchParams({ grant_type: 'refresh_token', refresh_token: decryptString(locked.refresh_token_enc) }).toString(), {
                    headers: { Authorization: `Basic ${basic()}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                    timeout: 15000,
                });
                t = r.data;
            } catch (e: any) {
                if (e?.response?.status === 400 || e?.response?.status === 401) {
                    await client.query(`DELETE FROM zoom_connections WHERE user_id = $1`, [userId]);
                    await client.query('COMMIT');
                    throw new AppError('Your Zoom connection has expired. Connect Zoom again.', 409);
                }
                throw new AppError('Zoom is not responding right now. Try again in a minute.', 502);
            }
            await client.query(
                `UPDATE zoom_connections SET access_token_enc=$2, refresh_token_enc=$3, expires_at = NOW() + ($4 || ' seconds')::interval, updated_at=NOW() WHERE user_id=$1`,
                [userId, encryptString(t.access_token), encryptString(t.refresh_token), String(Math.max(60, Number(t.expires_in) || 3600))]
            );
            await client.query('COMMIT');
            return t.access_token;
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }
    }

    private async call<T = any>(userId: string, method: 'get' | 'post' | 'patch' | 'delete', path: string, data?: any): Promise<T> {
        const token = await this.accessToken(userId);
        try {
            const r = await axios.request({ method, url: `${API_BASE()}${path}`, data, headers: { Authorization: `Bearer ${token}` }, timeout: 20000 });
            return r.data as T;
        } catch (e: any) {
            const status = e?.response?.status;
            const msg = e?.response?.data?.message || e.message;
            if (status === 404) throw new AppError('That Zoom meeting no longer exists', 404);
            if (status === 401) throw new AppError('Zoom refused the request — connect Zoom again', 409);
            throw new AppError(`Zoom: ${msg}`, 502);
        }
    }

    async createMeeting(userId: string, m: { topic: string; startTime?: Date | null; durationMinutes: number; timezone: string; agenda?: string | null; instant?: boolean }): Promise<ZoomMeeting> {
        const body: any = {
            topic: m.topic.slice(0, 200),
            type: m.instant ? 1 : 2,
            duration: Math.min(600, Math.max(15, m.durationMinutes)),
            timezone: m.timezone,
            agenda: m.agenda ? m.agenda.slice(0, 2000) : undefined,
            settings: { join_before_host: false, waiting_room: true, mute_upon_entry: true, approval_type: 2, meeting_authentication: false },
        };
        if (!m.instant && m.startTime) body.start_time = m.startTime.toISOString().replace(/\.\d{3}Z$/, 'Z');
        const r = await this.call<any>(userId, 'post', '/users/me/meetings', body);
        return { id: String(r.id), join_url: r.join_url, password: r.password, start_time: r.start_time, topic: r.topic, duration: r.duration };
    }

    async updateMeeting(userId: string, meetingId: string, m: { topic?: string; startTime?: Date; durationMinutes?: number; timezone?: string }) {
        const body: any = {};
        if (m.topic) body.topic = m.topic.slice(0, 200);
        if (m.startTime) body.start_time = m.startTime.toISOString().replace(/\.\d{3}Z$/, 'Z');
        if (m.durationMinutes) body.duration = m.durationMinutes;
        if (m.timezone) body.timezone = m.timezone;
        await this.call(userId, 'patch', `/meetings/${encodeURIComponent(meetingId)}`, body);
    }

    /** Fresh host link — valid about two hours, never stored. */
    async startUrl(userId: string, meetingId: string): Promise<string> {
        const r = await this.call<any>(userId, 'get', `/meetings/${encodeURIComponent(meetingId)}`);
        if (!r?.start_url) throw new AppError('Zoom did not return a start link', 502);
        return r.start_url;
    }

    async deleteMeeting(userId: string, meetingId: string): Promise<void> {
        await this.call(userId, 'delete', `/meetings/${encodeURIComponent(meetingId)}`).catch((e) => {
            if (e?.statusCode !== 404) throw e;
        });
    }

    async upcoming(userId: string): Promise<ZoomMeeting[]> {
        const r = await this.call<any>(userId, 'get', '/users/me/meetings?type=upcoming&page_size=50');
        return (r?.meetings || []).map((m: any) => ({ id: String(m.id), join_url: m.join_url, start_time: m.start_time, topic: m.topic, duration: m.duration }));
    }

    async disconnect(userId: string): Promise<void> {
        const { rows } = await pool.query(`SELECT access_token_enc FROM zoom_connections WHERE user_id = $1`, [userId]);
        if (rows[0] && this.configured()) {
            await axios.post(`${OAUTH_BASE()}/oauth/revoke`, new URLSearchParams({ token: decryptString(rows[0].access_token_enc) }).toString(), {
                headers: { Authorization: `Basic ${basic()}`, 'Content-Type': 'application/x-www-form-urlencoded' },
                timeout: 10000,
            }).catch((e) => logger.warn(`Zoom revoke failed: ${e.message}`));
        }
        await pool.query(`DELETE FROM zoom_connections WHERE user_id = $1`, [userId]);
    }

    /** Zoom event webhook: URL validation, deauthorisation, meeting started/ended. */
    async webhook(rawBody: string | undefined, headers: Record<string, any>, body: any): Promise<{ status: number; json?: any }> {
        const secret = process.env.ZOOM_WEBHOOK_SECRET_TOKEN;
        if (!secret || !rawBody) return { status: 401 };
        if (body?.event === 'endpoint.url_validation' && body?.payload?.plainToken) {
            const plain = String(body.payload.plainToken);
            return { status: 200, json: { plainToken: plain, encryptedToken: crypto.createHmac('sha256', secret).update(plain).digest('hex') } };
        }
        const ts = String(headers['x-zm-request-timestamp'] || '');
        const sig = String(headers['x-zm-signature'] || '');
        if (!ts || Math.abs(Date.now() / 1000 - Number(ts)) > 300) return { status: 401 };
        const expected = `v0=${crypto.createHmac('sha256', secret).update(`v0:${ts}:${rawBody}`).digest('hex')}`;
        if (sig.length !== expected.length || !crypto.timingSafeEqual(Buffer.from(sig), Buffer.from(expected))) return { status: 401 };
        const ev = String(body?.event || '');
        const obj = body?.payload?.object || {};
        if (ev === 'app_deauthorized') {
            await pool.query(`DELETE FROM zoom_connections WHERE zoom_user_id = $1`, [String(body?.payload?.user_id || '')]);
        } else if (ev === 'meeting.started' && obj.id) {
            await pool.query(`UPDATE fellowship_meetings SET status = 'live', updated_at = NOW() WHERE zoom_meeting_id = $1 AND status = 'scheduled'`, [String(obj.id)]);
        } else if (ev === 'meeting.ended' && obj.id) {
            await pool.query(`UPDATE fellowship_meetings SET status = 'ended', updated_at = NOW() WHERE zoom_meeting_id = $1 AND status IN ('scheduled','live')`, [String(obj.id)]);
        }
        return { status: 200, json: { received: true } };
    }
}

export const zoom = new ZoomService();
