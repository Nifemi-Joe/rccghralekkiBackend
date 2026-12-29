// src/services/PeopleDirectory.ts
// Helpers to find the "relevant party" for a member: pastors/admins by role,
// and the leaders of every group/department the member belongs to.
import { pool } from '@config/database';

export interface Contact {
    userId?: string | null;
    memberId?: string | null;
    name: string;
    email?: string | null;
    phone?: string | null;
    role?: string;
}

export interface LeaderLink extends Contact {
    forMemberId: string;
    groupId: string;
    groupName: string;
}

export async function getChurch(churchId: string): Promise<{ id: string; name: string; timezone: string; email?: string; phone?: string }> {
    const { rows } = await pool.query(`SELECT id, name, timezone, email, phone FROM churches WHERE id = $1`, [churchId]);
    return rows[0] || { id: churchId, name: 'Our Church', timezone: 'Africa/Lagos' };
}

export async function getUsersByRoles(churchId: string, roles: string[]): Promise<Contact[]> {
    if (!roles.length) return [];
    const { rows } = await pool.query(
        `SELECT id, first_name, last_name, email, phone, role FROM users
         WHERE church_id = $1 AND role = ANY($2::text[]) AND COALESCE(status, 'active') = 'active'`,
        [churchId, roles]
    );
    return rows.map((u) => ({ userId: u.id, name: `${u.first_name || ''} ${u.last_name || ''}`.trim(), email: u.email, phone: u.phone, role: u.role }));
}

export async function getUsersByIds(churchId: string, ids: string[]): Promise<Contact[]> {
    if (!ids.length) return [];
    const { rows } = await pool.query(
        `SELECT id, first_name, last_name, email, phone, role FROM users WHERE church_id = $1 AND id = ANY($2::uuid[])`,
        [churchId, ids]
    );
    return rows.map((u) => ({ userId: u.id, name: `${u.first_name || ''} ${u.last_name || ''}`.trim(), email: u.email, phone: u.phone, role: u.role }));
}

/** Leaders (group leader_id + members with a leader/co_leader role) of each member's groups. */
export async function getLeadersForMembers(churchId: string, memberIds: string[]): Promise<LeaderLink[]> {
    if (!memberIds.length) return [];
    const { rows } = await pool.query(
        `WITH memberships AS (
            SELECT gm.member_id, g.id AS group_id, g.name AS group_name, g.leader_id
            FROM group_members gm JOIN groups g ON g.id = gm.group_id
            WHERE g.church_id = $1 AND g.deleted_at IS NULL AND gm.member_id = ANY($2::uuid[])
              AND COALESCE(gm.approval_status, 'approved') = 'approved'
         ),
         leaders AS (
            SELECT ms.member_id AS for_member_id, ms.group_id, ms.group_name, ms.leader_id AS leader_member_id FROM memberships ms WHERE ms.leader_id IS NOT NULL
            UNION
            SELECT ms.member_id, ms.group_id, ms.group_name, gm2.member_id
            FROM memberships ms JOIN group_members gm2 ON gm2.group_id = ms.group_id
            WHERE gm2.role IN ('leader', 'co_leader', 'assistant_leader')
         )
         SELECT l.for_member_id, l.group_id, l.group_name, m.id AS leader_member_id,
                m.first_name, m.last_name, m.email, m.phone,
                (SELECT u.id FROM users u WHERE u.church_id = $1 AND (u.member_id = m.id OR LOWER(u.email) = LOWER(m.email)) LIMIT 1) AS user_id
         FROM leaders l JOIN members m ON m.id = l.leader_member_id
         WHERE l.leader_member_id <> l.for_member_id AND m.deleted_at IS NULL`,
        [churchId, memberIds]
    );
    return rows.map((r) => ({
        forMemberId: r.for_member_id,
        groupId: r.group_id,
        groupName: r.group_name,
        memberId: r.leader_member_id,
        userId: r.user_id,
        name: `${r.first_name || ''} ${r.last_name || ''}`.trim(),
        email: r.email,
        phone: r.phone,
        role: 'group_leader',
    }));
}

/** De-duplicate contacts by user, email or phone. */
export function uniqueContacts<T extends Contact>(contacts: T[]): T[] {
    const seen = new Set<string>();
    return contacts.filter((c) => {
        const key = c.userId || c.email?.toLowerCase() || c.phone || c.name;
        if (!key || seen.has(key)) return false;
        seen.add(key);
        return true;
    });
}

/** Local date/time parts in a church's time zone. */
export function localNow(timeZone: string) {
    let tz = timeZone || 'Africa/Lagos';
    try {
        new Intl.DateTimeFormat('en-GB', { timeZone: tz });
    } catch {
        tz = 'Africa/Lagos';
    }
    const parts = Object.fromEntries(
        new Intl.DateTimeFormat('en-GB', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hour12: false, weekday: 'short' })
            .formatToParts(new Date())
            .map((p) => [p.type, p.value])
    );
    const date = `${parts.year}-${parts.month}-${parts.day}`;
    return { date, year: Number(parts.year), month: Number(parts.month), day: Number(parts.day), hour: Number(parts.hour) % 24, weekday: parts.weekday as string, timeZone: tz };
}

/** Insert an idempotency marker; returns false if this exact action already succeeded (failed ones may retry). */
export async function claimOnce(churchId: string, kind: string, entityId: string, channel: string, recipient: string, periodKey: string): Promise<boolean> {
    const { rowCount } = await pool.query(
        `INSERT INTO automation_log (church_id, kind, entity_id, channel, recipient, period_key)
         VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (church_id, kind, entity_id, channel, recipient, period_key)
         DO UPDATE SET status = 'retrying', created_at = NOW()
         WHERE automation_log.status = 'failed'`,
        [churchId, kind, entityId, channel, recipient.slice(0, 255), periodKey]
    );
    return (rowCount || 0) > 0;
}

export async function markAutomationResult(churchId: string, kind: string, entityId: string, channel: string, recipient: string, periodKey: string, ok: boolean, error?: string) {
    await pool.query(
        `UPDATE automation_log SET status = $7, error_message = $8
         WHERE church_id = $1 AND kind = $2 AND entity_id = $3 AND channel = $4 AND recipient = $5 AND period_key = $6`,
        [churchId, kind, entityId, channel, recipient.slice(0, 255), periodKey, ok ? 'sent' : 'failed', error?.slice(0, 500) || null]
    ).catch(() => undefined);
}
