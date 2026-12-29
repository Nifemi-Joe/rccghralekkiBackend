// src/services/MobileService.ts
// Everything the iOS/Android app needs that the web app gets elsewhere:
//   • Services to check people into (today ± a day), with live counts
//   • A signed member QR card (staff scan it to check the member in)
//   • Self check-in by scanning the service QR shown at the venue
//   • Push-notification devices, and a sender that pushes every new in-app
//     notification to the user's phones through Expo's push service
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getJwtSecret } from '@config/security';
import { AppError } from '@utils/AppError';
import { AttendanceService } from '@services/AttendanceService';
import { EventRepository } from '@repositories/EventRepository';

const attendance = new AttendanceService();
const events = new EventRepository();

const CARD_PREFIX = 'CHURCHOS1';
const cardSecret = () => process.env.MEMBER_CARD_SECRET || `${getJwtSecret()}:member-card`;
const sign = (churchId: string, memberId: string) =>
    crypto.createHmac('sha256', cardSecret()).update(`${churchId}|${memberId}`).digest('base64url').slice(0, 22);

/** Pulls the QR code out of whatever the camera read: a check-in URL or the raw code. */
export function extractServiceQr(scanned: string): string | null {
    const s = String(scanned || '').trim();
    const m = /\/checkin\/instance\/([A-Za-z0-9_-]{4,64})/.exec(s) || /\/checkin\/([A-Za-z0-9_-]{4,64})(?:[/?#]|$)/.exec(s);
    if (m) return m[1];
    return /^[A-Za-z0-9_-]{4,64}$/.test(s) ? s : null;
}

export class MobileService {
    // ------------------------------------------------------------------
    // Services for check-in
    // ------------------------------------------------------------------
    async services(churchId: string, days = 1) {
        const span = Math.min(14, Math.max(0, Math.floor(days)));
        const { rows } = await pool.query(
            `SELECT ei.id, ei.event_id, e.name AS event_name, e.event_type, e.location_name,
                    TO_CHAR(ei.instance_date, 'YYYY-MM-DD') AS date, ei.start_time, ei.end_time, ei.status, ei.qr_code,
                    COALESCE(ei.allow_self_checkin, true) AS allow_self_checkin,
                    (SELECT COUNT(*) FROM attendance a WHERE a.event_instance_id = ei.id)::int AS checked_in,
                    (SELECT COUNT(*) FROM attendance a WHERE a.event_instance_id = ei.id AND a.member_id IS NULL)::int AS guests
               FROM event_instances ei JOIN events e ON e.id = ei.event_id
              WHERE ei.church_id = $1 AND ei.status <> 'cancelled'
                AND ei.instance_date BETWEEN CURRENT_DATE - 1 AND CURRENT_DATE + $2::int
              ORDER BY ei.instance_date, ei.start_time NULLS LAST`,
            [churchId, span]
        ).catch(async (error) => {
            // Older schemas without allow_self_checkin / location_name
            if (!/column/.test(error.message)) throw error;
            return pool.query(
                `SELECT ei.id, ei.event_id, e.name AS event_name, e.event_type, NULL AS location_name,
                        TO_CHAR(ei.instance_date, 'YYYY-MM-DD') AS date, ei.start_time, ei.end_time, ei.status, ei.qr_code, true AS allow_self_checkin,
                        (SELECT COUNT(*) FROM attendance a WHERE a.event_instance_id = ei.id)::int AS checked_in,
                        (SELECT COUNT(*) FROM attendance a WHERE a.event_instance_id = ei.id AND a.member_id IS NULL)::int AS guests
                   FROM event_instances ei JOIN events e ON e.id = ei.event_id
                  WHERE ei.church_id = $1 AND ei.status <> 'cancelled'
                    AND ei.instance_date BETWEEN CURRENT_DATE - 1 AND CURRENT_DATE + $2::int
                  ORDER BY ei.instance_date, ei.start_time NULLS LAST`,
                [churchId, span]
            );
        });
        return rows;
    }

    async recentCheckins(churchId: string, instanceId: string, limit = 30) {
        const { rows } = await pool.query(
            `SELECT a.id, a.checkin_time, a.checkin_type, a.member_id,
                    COALESCE(m.first_name || ' ' || m.last_name, a.guest_name, 'Guest') AS name, m.profile_image_url
               FROM attendance a LEFT JOIN members m ON m.id = a.member_id
              WHERE a.church_id = $1 AND a.event_instance_id = $2
              ORDER BY a.checkin_time DESC LIMIT $3`,
            [churchId, instanceId, Math.min(100, limit)]
        );
        return rows;
    }

    // ------------------------------------------------------------------
    // Member card
    // ------------------------------------------------------------------
    /**
     * Links the user's account to their member record when it isn't linked
     * yet: same church, same email, and exactly one match (never guesses).
     */
    async ensureMemberLink(user: { id: string; churchId: string }): Promise<string | null> {
        const u = (await pool.query(`SELECT member_id, email FROM users WHERE id = $1`, [user.id])).rows[0];
        if (!u) return null;
        if (u.member_id) return u.member_id;
        if (!u.email) return null;
        const { rows } = await pool.query(
            `SELECT id FROM members WHERE church_id = $1 AND LOWER(email) = LOWER($2) AND deleted_at IS NULL LIMIT 2`,
            [user.churchId, u.email]
        ).catch(() => ({ rows: [] as any[] }));
        if (rows.length !== 1) return null;
        await pool.query(`UPDATE users SET member_id = $2 WHERE id = $1 AND member_id IS NULL`, [user.id, rows[0].id]);
        logger.info(`Linked user ${user.id} to member ${rows[0].id} by email`);
        return rows[0].id;
    }

    async memberCard(user: { id: string; churchId: string }) {
        await this.ensureMemberLink(user);
        const { rows } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.profile_image_url, m.status AS membership_status, c.name AS church_name
               FROM users u JOIN members m ON m.id = u.member_id JOIN churches c ON c.id = m.church_id
              WHERE u.id = $1 AND m.church_id = $2`,
            [user.id, user.churchId]
        ).catch(() => ({ rows: [] as any[] }));
        const m = rows[0];
        if (!m) return { linked: false as const };
        return {
            linked: true as const,
            memberId: m.id,
            name: `${m.first_name} ${m.last_name}`.trim(),
            photo: m.profile_image_url,
            status: m.membership_status,
            churchName: m.church_name,
            card: `${CARD_PREFIX}.${m.id}.${sign(user.churchId, m.id)}`,
        };
    }

    /** Validates a scanned member card for this church. */
    async verifyCard(churchId: string, card: string) {
        const parts = String(card || '').trim().split('.');
        if (parts.length !== 3 || parts[0] !== CARD_PREFIX || !/^[0-9a-f-]{36}$/i.test(parts[1])) {
            throw new AppError('This is not a member card from this app', 400);
        }
        const expected = sign(churchId, parts[1]);
        if (parts[2].length !== expected.length || !crypto.timingSafeEqual(Buffer.from(parts[2]), Buffer.from(expected))) {
            throw new AppError('This card belongs to another church or is not valid', 400);
        }
        const { rows } = await pool.query(
            `SELECT id, first_name, last_name, profile_image_url, status FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`,
            [parts[1], churchId]
        ).catch(async () => pool.query(`SELECT id, first_name, last_name, profile_image_url, status FROM members WHERE id = $1 AND church_id = $2`, [parts[1], churchId]));
        if (!rows[0]) throw new AppError('Member not found', 404);
        return rows[0];
    }

    async checkinCard(user: { id: string; churchId: string }, instanceId: string, card: string) {
        const member = await this.verifyCard(user.churchId, card);
        const record = await attendance.checkinMember(user.churchId, { event_instance_id: instanceId, member_id: member.id, checkin_type: 'qr_scan' }, user.id);
        return { member: { id: member.id, name: `${member.first_name} ${member.last_name}`.trim(), photo: member.profile_image_url }, attendance: record };
    }

    async checkinMemberById(user: { id: string; churchId: string }, instanceId: string, memberId: string) {
        const record = await attendance.checkinMember(user.churchId, { event_instance_id: instanceId, member_id: memberId, checkin_type: 'manual' }, user.id);
        return record;
    }

    /** The signed-in member scans the service QR at church. */
    async selfCheckin(user: { id: string; churchId: string }, scanned: string) {
        const qr = extractServiceQr(scanned);
        if (!qr) throw new AppError('That QR code is not a service check-in code', 400);
        const instance: any = await events.findInstanceByQRCode(qr);
        if (!instance) throw new AppError('This check-in code is not valid or has expired. Use the QR shown for today’s service.', 404);
        if ((instance.church_id || instance.churchId) !== user.churchId) throw new AppError('This QR code belongs to another church', 403);
        const memberId = await this.ensureMemberLink(user);
        if (!memberId) throw new AppError('We couldn’t find your member record. Ask the church office to add you as a member with the same email as your login.', 400);
        const result = await attendance.checkinByQRCode(qr, { member_id: memberId, checkin_type: 'self_checkin' });
        return { service: instance.event_name || instance.eventName || instance.name || 'Service', result };
    }

    // ------------------------------------------------------------------
    // Push notifications
    // ------------------------------------------------------------------
    async registerDevice(user: { id: string; churchId: string }, input: { token: string; platform: string; deviceName?: string; appVersion?: string }) {
        if (!/^(ExponentPushToken|ExpoPushToken)\[[A-Za-z0-9_-]{10,}\]$/.test(String(input.token || ''))) throw new AppError('Invalid push token', 400);
        if (!['ios', 'android'].includes(input.platform)) throw new AppError('platform must be ios or android', 400);
        await pool.query(
            `INSERT INTO device_push_tokens (token, user_id, church_id, platform, device_name, app_version)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (token) DO UPDATE SET user_id = $2, church_id = $3, platform = $4, device_name = $5, app_version = $6, last_seen_at = NOW()`,
            [input.token, user.id, user.churchId, input.platform, input.deviceName?.slice(0, 120) || null, input.appVersion?.slice(0, 30) || null]
        );
        return { registered: true };
    }

    async unregisterDevice(userId: string, token: string) {
        await pool.query(`DELETE FROM device_push_tokens WHERE token = $1 AND user_id = $2`, [token, userId]);
        return { removed: true };
    }

    /** Job (every minute): push new notifications to the users' phones. */
    async pushPending(): Promise<number> {
        const { rows } = await pool.query(
            `SELECT n.id, n.user_id, n.title, n.message, n.action_url, n.type,
                    (SELECT COUNT(*) FROM notifications x WHERE x.user_id = n.user_id AND NOT x.is_read)::int AS badge
               FROM notifications n
              WHERE n.pushed_at IS NULL AND n.created_at > NOW() - INTERVAL '1 hour'
              ORDER BY n.created_at LIMIT 500`
        );
        if (!rows.length) return 0;
        const ids = rows.map((r) => r.id);
        // Claim first so overlapping runs never double-push
        const claimed = await pool.query(`UPDATE notifications SET pushed_at = NOW() WHERE id = ANY($1::uuid[]) AND pushed_at IS NULL RETURNING id`, [ids]);
        const claimedIds = new Set(claimed.rows.map((r) => r.id));
        const userIds = [...new Set(rows.filter((r) => claimedIds.has(r.id) && r.user_id).map((r) => r.user_id))];
        if (!userIds.length) return 0;
        const tokens = await pool.query(`SELECT token, user_id FROM device_push_tokens WHERE user_id = ANY($1::uuid[])`, [userIds]);
        const byUser = new Map<string, string[]>();
        for (const t of tokens.rows) byUser.set(t.user_id, [...(byUser.get(t.user_id) || []), t.token]);

        const messages: any[] = [];
        for (const n of rows) {
            if (!claimedIds.has(n.id)) continue;
            for (const to of byUser.get(n.user_id) || []) {
                messages.push({
                    to,
                    title: String(n.title || 'Notification').slice(0, 100),
                    // Keep personal details off the lock screen: the title is enough there
                    body: String(n.message || '').slice(0, 160),
                    sound: 'default',
                    badge: n.badge,
                    priority: 'high',
                    channelId: 'default',
                    data: { notificationId: n.id, url: n.action_url || null, type: n.type },
                });
            }
        }
        let sent = 0;
        for (let i = 0; i < messages.length; i += 100) {
            const batch = messages.slice(i, i + 100);
            try {
                const res = await fetch('https://exp.host/--/api/v2/push/send', {
                    method: 'POST',
                    headers: {
                        Accept: 'application/json',
                        'Content-Type': 'application/json',
                        ...(process.env.EXPO_ACCESS_TOKEN ? { Authorization: `Bearer ${process.env.EXPO_ACCESS_TOKEN}` } : {}),
                    },
                    body: JSON.stringify(batch),
                    signal: AbortSignal.timeout(15000),
                });
                const json: any = await res.json().catch(() => ({}));
                const tickets: any[] = json?.data || [];
                for (let j = 0; j < tickets.length; j++) {
                    if (tickets[j]?.status === 'ok') sent++;
                    else if (tickets[j]?.details?.error === 'DeviceNotRegistered') {
                        await pool.query(`DELETE FROM device_push_tokens WHERE token = $1`, [batch[j].to]).catch(() => undefined);
                    }
                }
            } catch (error: any) {
                logger.warn(`Expo push batch failed: ${error.message}`);
            }
        }
        return sent;
    }
}

export const mobileService = new MobileService();
