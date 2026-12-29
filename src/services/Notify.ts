// src/services/Notify.ts
// Small wrapper for "tell this person something": an in-app notification plus,
// optionally, a transactional email. Failures are logged, never thrown.
import { pool } from '@config/database';
import logger from '@config/logger';
import { messaging } from '@services/MessagingService';

export const esc = (s: unknown): string =>
    String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

export const churchName = async (churchId: string): Promise<string> => {
    const { rows } = await pool.query(`SELECT name FROM churches WHERE id = $1`, [churchId]);
    return rows[0]?.name || 'Your church';
};

export async function notifyUser(
    churchId: string,
    userId: string | null | undefined,
    title: string,
    message: string,
    opts: { actionUrl?: string; type?: string; email?: { to?: string | null; subject?: string; html: string } } = {}
): Promise<void> {
    try {
        if (userId) await messaging.sendInApp(churchId, userId, title, message.slice(0, 1000), { type: opts.type || 'general', actionUrl: opts.actionUrl });
    } catch (e: any) {
        logger.warn(`in-app notification failed: ${e.message}`);
    }
    if (opts.email) {
        try {
            let to = opts.email.to || null;
            if (!to && userId) {
                const { rows } = await pool.query(`SELECT email FROM users WHERE id = $1`, [userId]);
                to = rows[0]?.email || null;
            }
            if (to) {
                await messaging.sendEmail(churchId, to, opts.email.subject || title, opts.email.html, {
                    reference: `notify-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
                    churchName: await churchName(churchId),
                    userId: userId || undefined,
                });
            }
        } catch (e: any) {
            logger.warn(`notification email failed: ${e.message}`);
        }
    }
}

/** Notify everyone in the church who has a given permission (e.g. marketplace approvers). */
export async function notifyPermissionHolders(churchId: string, roles: string[], title: string, message: string, actionUrl?: string): Promise<void> {
    try {
        const { rows } = await pool.query(
            `SELECT id FROM users WHERE church_id = $1 AND role = ANY($2) AND status = 'active' AND deleted_at IS NULL LIMIT 50`,
            [churchId, roles]
        );
        for (const r of rows) await notifyUser(churchId, r.id, title, message, { actionUrl });
    } catch (e: any) {
        logger.warn(`notifyPermissionHolders failed: ${e.message}`);
    }
}
