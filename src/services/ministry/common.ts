// src/services/ministry/common.ts
// Helpers shared by the ministry-suite services (check-in, welfare, records, rotas …).
import crypto from 'crypto';
import { PoolClient } from 'pg';
import { pool } from '@config/database';
import logger from '@config/logger';
import { AuditLogService } from '@services/AuditLogService';
import { AuditAction, AuditActionType } from '@/dtos/auditLog.types';
import { Actor, can, memberIdForUser } from '@utils/routeHelpers';
import { AppError } from '@utils/AppError';

const audit = new AuditLogService();

/** Writes to the church's immutable audit trail. Never throws. */
export async function logAction(a: Actor, action: AuditAction, entityType: string, entityId: string | undefined, description: string, newValues?: Record<string, any>, actionType: AuditActionType = 'system') {
    try {
        await audit.createLog({ churchId: a.churchId, userId: a.id, userEmail: a.email || undefined, action, actionType, entityType, entityId, description: description.slice(0, 500), newValues });
    } catch (e: any) {
        logger.warn(`audit log failed: ${e.message}`);
    }
}

/** Short human reference like WEL-7K3Q9D (unambiguous letters only). */
export const reference = (prefix: string, len = 6): string => {
    const abc = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
    const bytes = crypto.randomBytes(len);
    let out = '';
    for (let i = 0; i < len; i++) out += abc[bytes[i] % abc.length];
    return `${prefix}-${out}`;
};

export const token = (bytes = 18): string => crypto.randomBytes(bytes).toString('base64url');

/** The member record linked to this login, or a clear error. */
export async function requireMember(a: Actor): Promise<string> {
    const id = await memberIdForUser(a.id);
    if (!id) throw new AppError('Your login is not linked to a member record yet. Ask the church office to link it.', 400);
    return id;
}

export const optionalMember = (a: Actor) => memberIdForUser(a.id);

export async function actorName(a: Actor): Promise<string> {
    const { rows } = await pool.query(`SELECT TRIM(CONCAT(first_name, ' ', last_name)) AS n FROM users WHERE id = $1`, [a.id]);
    return rows[0]?.n || a.email || 'Staff';
}

export const isAdmin = (a: Actor) => ['super_admin', 'admin'].includes(a.role);

/** Runs fn inside a transaction. */
export async function tx<T>(fn: (c: PoolClient) => Promise<T>): Promise<T> {
    const c = await pool.connect();
    try {
        await c.query('BEGIN');
        const out = await fn(c);
        await c.query('COMMIT');
        return out;
    } catch (e) {
        await c.query('ROLLBACK').catch(() => undefined);
        throw e;
    } finally {
        c.release();
    }
}

/** Users with a permission on a module (for notifications). Admins always count. */
export async function usersWith(churchId: string, module: Parameters<typeof can>[1], action: Parameters<typeof can>[2], limit = 40): Promise<string[]> {
    const { rows } = await pool.query(
        `SELECT id, role, email FROM users WHERE church_id = $1 AND COALESCE(is_active, true) = true AND role <> 'member' LIMIT 300`,
        [churchId]
    );
    const out: string[] = [];
    for (const u of rows) {
        if (out.length >= limit) break;
        if (await can({ id: u.id, churchId, role: u.role, email: u.email }, module, action)) out.push(u.id);
    }
    return out;
}

/** The login for a member (if they have one). */
export async function userForMember(memberId: string): Promise<string | null> {
    const { rows } = await pool.query(
        `SELECT u.id FROM users u WHERE (u.member_id = $1 OR u.id = (SELECT user_id FROM members WHERE id = $1)) AND COALESCE(u.is_active, true) = true LIMIT 1`,
        [memberId]
    );
    return rows[0]?.id || null;
}

export const isoDate = (v: unknown, label = 'Date'): string => {
    const s = String(v ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || Number.isNaN(Date.parse(s))) throw new AppError(`${label} must be a date (YYYY-MM-DD)`, 400);
    return s;
};

export const isoTime = (v: unknown, label = 'Time'): Date => {
    const d = new Date(String(v ?? ''));
    if (Number.isNaN(d.getTime())) throw new AppError(`${label} is not a valid date and time`, 400);
    return d;
};

export const oneOf = <T extends string>(v: unknown, allowed: readonly T[], label: string, dflt?: T): T => {
    if ((v === undefined || v === null || v === '') && dflt) return dflt;
    if (!allowed.includes(v as T)) throw new AppError(`${label} must be one of: ${allowed.join(', ')}`, 400);
    return v as T;
};

/** Church settings JSON (churches.settings). */
export async function churchSettings(churchId: string): Promise<Record<string, any>> {
    const { rows } = await pool.query(`SELECT COALESCE(settings, '{}'::jsonb) AS s, name, timezone, currency FROM churches WHERE id = $1`, [churchId]);
    return { ...(rows[0]?.s || {}), __name: rows[0]?.name, __tz: rows[0]?.timezone || 'Africa/Lagos', __currency: rows[0]?.currency || 'NGN' };
}

export async function saveSetting(churchId: string, key: string, value: unknown) {
    await pool.query(`UPDATE churches SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), $2, $3::jsonb, true) WHERE id = $1`, [churchId, `{${key}}`, JSON.stringify(value)]);
}

/** Media ids → validated list (must belong to the church). */
export async function mediaList(churchId: string, v: unknown, max = 6): Promise<Array<{ id: string; url: string; name?: string }>> {
    if (!Array.isArray(v)) return [];
    const ids = v.map((x: any) => (typeof x === 'string' ? x : x?.id)).filter((x: any) => /^[0-9a-f-]{36}$/i.test(String(x))).slice(0, max);
    if (!ids.length) return [];
    const { rows } = await pool.query(`SELECT id, original_name FROM media_files WHERE church_id = $1 AND id = ANY($2::uuid[])`, [churchId, ids]);
    return rows.map((r) => ({ id: r.id, url: `/api/v1/media/${r.id}`, name: r.original_name || undefined }));
}

/** Records a church expense in the transactions table; the ledger job posts it. */
export async function recordExpense(c: PoolClient, input: { churchId: string; accountId?: string | null; amount: number; category: string; description: string; reference: string; method?: string | null; userId: string }): Promise<string | null> {
    let accountId = input.accountId || null;
    if (!accountId) {
        const { rows } = await c.query(`SELECT id FROM accounts WHERE church_id = $1 AND COALESCE(is_active, true) = true ORDER BY created_at LIMIT 1`, [input.churchId]);
        accountId = rows[0]?.id || null;
    }
    if (!accountId) return null;
    const { rows } = await c.query(
        `INSERT INTO transactions (church_id, account_id, transaction_type, amount, description, reference_number, expense_category, payment_method, transaction_date, recorded_by, approval_status)
         VALUES ($1, $2, 'expense', $3, $4, $5, $6, $7, CURRENT_DATE, $8, 'approved') RETURNING id`,
        [input.churchId, accountId, -Math.abs(input.amount), input.description.slice(0, 500), input.reference, input.category, input.method || 'bank_transfer', input.userId]
    );
    // Expenses are stored as negative amounts and reduce the account balance
    await c.query(`UPDATE accounts SET balance = balance - $1, updated_at = NOW() WHERE id = $2 AND church_id = $3`, [Math.abs(input.amount), accountId, input.churchId]);
    return rows[0].id;
}
