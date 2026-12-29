// src/services/AccountInviteService.ts
// Send login details to members who have no account yet, and promote members
// to staff roles.
//
// No password is ever sent. The member gets a one-time link (valid 14 days)
// to choose their own password; the token is stored only as a SHA-256 hash.
import bcrypt from 'bcryptjs';
import { pool } from '@config/database';
import logger from '@config/logger';
import { PASSWORD_POLICY, validatePasswordStrength } from '@config/security';
import { AppError } from '@utils/AppError';
import { randomToken, sha256Hex } from '@utils/crypto';
import { Actor, appUrl } from '@utils/routeHelpers';
import { messaging } from '@services/MessagingService';
import { churchName, esc } from '@services/Notify';
import { AuditLogService } from '@services/AuditLogService';

const INVITE_DAYS = 14;
const PLACEHOLDER_HASH = '!invite-pending';
export const STAFF_ROLES = ['staff', 'pastor', 'finance', 'follow_up_leader', 'follow_up_coordinator', 'admin'] as const;

const audit = new AuditLogService();

export interface InviteResult {
    invited: Array<{ memberId: string; name: string; email: string; via: string[] }>;
    skipped: Array<{ memberId: string; name: string; reason: string }>;
}

class AccountInviteService {
    /** Members of the church with no linked login. */
    async withoutAccounts(churchId: string, q?: string) {
        const params: any[] = [churchId];
        let where = '';
        if (q) {
            params.push(`%${q.toLowerCase()}%`);
            where = `AND (LOWER(m.first_name || ' ' || m.last_name) LIKE $2 OR LOWER(COALESCE(m.email,'')) LIKE $2)`;
        }
        const { rows } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.email, m.phone,
                    (SELECT MAX(i.created_at) FROM account_invites i WHERE i.member_id = m.id) AS last_invited_at
               FROM members m
              WHERE m.church_id = $1 AND m.deleted_at IS NULL AND m.user_id IS NULL
                AND NOT EXISTS (SELECT 1 FROM users u WHERE u.member_id = m.id AND u.deleted_at IS NULL)
                ${where}
              ORDER BY m.first_name, m.last_name LIMIT 2000`,
            params
        );
        return rows;
    }

    /** Account status for a list of member ids (for the members table). */
    async statusFor(churchId: string, memberIds: string[]) {
        if (!memberIds.length) return {};
        const { rows } = await pool.query(
            `SELECT m.id AS member_id, u.id AS user_id, u.role, u.status, u.last_login_at, u.password_hash = $3 AS invite_pending,
                    (SELECT MAX(i.created_at) FROM account_invites i WHERE i.member_id = m.id) AS last_invited_at
               FROM members m
               LEFT JOIN users u ON (u.id = m.user_id OR u.member_id = m.id) AND u.deleted_at IS NULL
              WHERE m.church_id = $1 AND m.id = ANY($2::uuid[])`,
            [churchId, memberIds, PLACEHOLDER_HASH]
        );
        const out: Record<string, any> = {};
        for (const r of rows) {
            out[r.member_id] = {
                hasAccount: !!r.user_id && !r.invite_pending,
                invitePending: !!r.invite_pending,
                userId: r.user_id,
                role: r.role,
                lastLoginAt: r.last_login_at,
                lastInvitedAt: r.last_invited_at,
            };
        }
        return out;
    }

    async invite(a: Actor, memberIds: string[] | 'all', channels: Array<'email' | 'sms' | 'whatsapp'> = ['email']): Promise<InviteResult> {
        const params: any[] = [a.churchId];
        let filter = '';
        if (memberIds !== 'all') {
            if (!memberIds.length) throw new AppError('Choose at least one member', 400);
            if (memberIds.length > 1000) throw new AppError('Send to at most 1,000 members at a time', 400);
            params.push(memberIds);
            filter = 'AND m.id = ANY($2::uuid[])';
        }
        const { rows: members } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.email, m.phone, m.user_id,
                    (SELECT u.id FROM users u WHERE u.member_id = m.id AND u.deleted_at IS NULL LIMIT 1) AS linked_user_id
               FROM members m WHERE m.church_id = $1 AND m.deleted_at IS NULL ${filter}
              LIMIT 2000`,
            params
        );
        const result: InviteResult = { invited: [], skipped: [] };
        const name = await churchName(a.churchId);
        for (const m of members) {
            const full = `${m.first_name} ${m.last_name}`.trim();
            try {
                const userId = m.user_id || m.linked_user_id;
                if (userId) {
                    const { rows } = await pool.query(`SELECT password_hash FROM users WHERE id = $1`, [userId]);
                    if (rows[0] && rows[0].password_hash !== PLACEHOLDER_HASH) {
                        if (memberIds !== 'all') result.skipped.push({ memberId: m.id, name: full, reason: 'Already has an account' });
                        continue;
                    }
                }
                const email = String(m.email || '').trim().toLowerCase();
                if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
                    result.skipped.push({ memberId: m.id, name: full, reason: 'No email address — add one to their record first (sign-in uses email)' });
                    continue;
                }
                const via = await this.issue(a, m, email, channels, name);
                result.invited.push({ memberId: m.id, name: full, email, via });
            } catch (e: any) {
                result.skipped.push({ memberId: m.id, name: full, reason: e?.statusCode ? e.message : 'Could not create the login' });
                if (!e?.statusCode) logger.error('invite failed', { memberId: m.id, error: e?.message });
            }
        }
        if (result.invited.length) {
            await audit.createLog({
                churchId: a.churchId, userId: a.id, userEmail: a.email || undefined,
                action: 'create' as any, actionType: 'member' as any, entityType: 'account_invite',
                description: `Sent login details to ${result.invited.length} member(s)`,
                newValues: { members: result.invited.map((i) => i.memberId).slice(0, 200), channels },
            }).catch(() => undefined);
        }
        return result;
    }

    /** Create (or reuse) the member's user and send a fresh link. */
    private async issue(a: Actor, m: any, email: string, channels: string[], church: string): Promise<string[]> {
        const client = await pool.connect();
        let userId: string;
        const token = randomToken(32);
        try {
            await client.query('BEGIN');
            const existing = await client.query(
                `SELECT id, church_id, member_id, password_hash FROM users WHERE LOWER(email) = $1 AND deleted_at IS NULL FOR UPDATE`,
                [email]
            );
            const u = existing.rows[0];
            if (u && u.password_hash !== PLACEHOLDER_HASH) {
                // Someone already signs in with this email. Link if it's the same church and nobody else.
                if (u.church_id === a.churchId && (!u.member_id || u.member_id === m.id)) {
                    await client.query(`UPDATE users SET member_id = $2, updated_at = NOW() WHERE id = $1`, [u.id, m.id]);
                    await client.query(`UPDATE members SET user_id = $2, updated_at = NOW() WHERE id = $1`, [m.id, u.id]);
                    await client.query('COMMIT');
                    throw new AppError('Already has an account (now linked to this member)', 409);
                }
                throw new AppError('This email is already used by another account', 409);
            }
            if (u) {
                if (u.church_id !== a.churchId) throw new AppError('This email is already used by another account', 409);
                userId = u.id;
            } else {
                const ins = await client.query(
                    `INSERT INTO users (church_id, email, password_hash, first_name, last_name, phone, role, is_active, email_verified, status, member_id, must_reset_password)
                     VALUES ($1,$2,$3,$4,$5,$6,'member',true,false,'active',$7,false) RETURNING id`,
                    [a.churchId, email, PLACEHOLDER_HASH, m.first_name, m.last_name, m.phone || null, m.id]
                );
                userId = ins.rows[0].id;
            }
            await client.query(`UPDATE members SET user_id = $2, updated_at = NOW() WHERE id = $1`, [m.id, userId]);
            // Older links stop working when a new one is sent
            await client.query(`UPDATE account_invites SET used_at = NOW() WHERE user_id = $1 AND used_at IS NULL`, [userId]);
            await client.query(
                `INSERT INTO account_invites (church_id, user_id, member_id, token_hash, sent_via, expires_at, created_by)
                 VALUES ($1,$2,$3,$4,$5, NOW() + ($6 || ' days')::interval, $7)`,
                [a.churchId, userId, m.id, sha256Hex(token), channels, String(INVITE_DAYS), a.id]
            );
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }

        const link = appUrl(`/accept-invite/${token}`);
        const via: string[] = [];
        const ref = `invite-${userId}-${Date.now()}`;
        if (channels.includes('email')) {
            const html = `<p>Hello ${esc(m.first_name)},</p>
                <p>${esc(church)} has created a login for you. Use it to see events, join a house fellowship, share testimonies, shop from members and more.</p>
                <p><a href="${link}" style="display:inline-block;padding:12px 22px;background:#1d4ed8;color:#fff;border-radius:8px;text-decoration:none;font-weight:600">Set my password</a></p>
                <p>Your sign-in email is <strong>${esc(email)}</strong>. This link works once and expires in ${INVITE_DAYS} days.</p>
                <p style="color:#64748b;font-size:12px">If you were not expecting this, you can ignore this email.</p>`;
            const r = await messaging.sendEmail(a.churchId, email, `Your ${church} login`, html, { reference: `${ref}-email`, churchName: church, userId: a.id });
            if (r.success) via.push('email');
        }
        const smsText = `${church}: a login has been created for you. Set your password here: ${link} (sign in with ${email}).`;
        if (channels.includes('sms') && m.phone) {
            const r = await messaging.sendSms(a.churchId, m.phone, smsText, { reference: `${ref}-sms`, recipientName: m.first_name, userId: a.id, memberId: m.id });
            if (r.success) via.push('sms');
        }
        if (channels.includes('whatsapp') && m.phone) {
            const r = await messaging.sendWhatsApp(a.churchId, m.phone, smsText, { reference: `${ref}-wa`, recipientName: m.first_name, userId: a.id });
            if (r.success) via.push('whatsapp');
        }
        if (!via.length) throw new AppError('The message could not be sent on any channel (check email settings or messaging units)', 502);
        return via;
    }

    async verify(token: string) {
        const { rows } = await pool.query(
            `SELECT i.id, u.email, u.first_name, c.name AS church_name, i.expires_at, i.used_at
               FROM account_invites i JOIN users u ON u.id = i.user_id JOIN churches c ON c.id = i.church_id
              WHERE i.token_hash = $1`,
            [sha256Hex(String(token))]
        );
        const r = rows[0];
        if (!r || r.used_at || new Date(r.expires_at) < new Date()) throw new AppError('This link has expired or was already used. Ask your church office to send a new one.', 410);
        return { email: r.email, firstName: r.first_name, churchName: r.church_name, passwordRule: PASSWORD_POLICY.description };
    }

    async accept(token: string, password: string) {
        const problem = validatePasswordStrength(password);
        if (problem) throw new AppError(problem, 400);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const { rows } = await client.query(
                `SELECT id, user_id, expires_at, used_at FROM account_invites WHERE token_hash = $1 FOR UPDATE`,
                [sha256Hex(String(token))]
            );
            const inv = rows[0];
            if (!inv || inv.used_at || new Date(inv.expires_at) < new Date()) throw new AppError('This link has expired or was already used. Ask your church office to send a new one.', 410);
            const hash = await bcrypt.hash(password, 12);
            const u = await client.query(
                `UPDATE users SET password_hash = $2, email_verified = true, status = 'active', is_active = true,
                        password_changed_at = NOW(), must_reset_password = false, updated_at = NOW()
                  WHERE id = $1 RETURNING email`,
                [inv.user_id, hash]
            );
            await client.query(`UPDATE account_invites SET used_at = NOW() WHERE id = $1`, [inv.id]);
            await client.query('COMMIT');
            return { email: u.rows[0]?.email };
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }
    }

    /** Give a member a staff role (creating and inviting their login if needed). */
    async makeStaff(a: Actor, memberId: string, role: string, channels: Array<'email' | 'sms' | 'whatsapp'> = ['email']) {
        if (!(STAFF_ROLES as readonly string[]).includes(role) && role !== 'member') throw new AppError('Unknown role', 400);
        if (role === 'admin' && !['admin', 'super_admin'].includes(a.role)) throw new AppError('Only an admin can make someone an admin', 403);
        const { rows } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.email, COALESCE(m.user_id, (SELECT id FROM users WHERE member_id = m.id AND deleted_at IS NULL LIMIT 1)) AS user_id
               FROM members m WHERE m.id = $1 AND m.church_id = $2 AND m.deleted_at IS NULL`,
            [memberId, a.churchId]
        );
        const m = rows[0];
        if (!m) throw new AppError('Member not found', 404);
        let invited = false;
        let userId = m.user_id as string | null;
        if (!userId) {
            const res = await this.invite(a, [memberId], channels);
            if (!res.invited.length) throw new AppError(res.skipped[0]?.reason || 'Could not create a login for this member', 400);
            invited = true;
            userId = (await pool.query(`SELECT user_id FROM members WHERE id = $1`, [memberId])).rows[0]?.user_id;
        }
        const before = (await pool.query(`SELECT role FROM users WHERE id = $1 AND church_id = $2`, [userId, a.churchId])).rows[0];
        if (!before) throw new AppError('This member\'s login belongs to another church', 409);
        if (before.role === 'super_admin') throw new AppError('The church owner\'s role cannot be changed here', 403);
        if (userId === a.id) throw new AppError('You cannot change your own role', 400);
        await pool.query(`UPDATE users SET role = $2, updated_at = NOW() WHERE id = $1`, [userId, role]);
        await pool.query(`UPDATE members SET is_worker = $2, worker_since = CASE WHEN $2 AND worker_since IS NULL THEN NOW() ELSE worker_since END WHERE id = $1`, [memberId, role !== 'member']).catch(() => undefined);
        await audit.createLog({
            churchId: a.churchId, userId: a.id, userEmail: a.email || undefined,
            action: 'update' as any, actionType: 'staff' as any, entityType: 'user', entityId: userId!,
            entityName: `${m.first_name} ${m.last_name}`, description: `Role changed from ${before.role} to ${role}`,
            oldValues: { role: before.role }, newValues: { role },
        }).catch(() => undefined);
        await messaging.sendInApp(a.churchId, userId!, 'Your role has changed', `You now have the ${role.replace(/_/g, ' ')} role. Sign in again to see your new menus.`, { type: 'security' }).catch(() => undefined);
        return { userId, role, invited };
    }
}

export const accountInvites = new AccountInviteService();
export const INVITE_PLACEHOLDER_HASH = PLACEHOLDER_HASH;
