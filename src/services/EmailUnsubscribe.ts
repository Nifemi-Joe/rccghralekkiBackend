// src/services/EmailUnsubscribe.ts
// One-click unsubscribe for bulk email sent by the built-in sender (used when
// Zoho Campaigns is not configured or not renewed). Required for marketing /
// bulk email under NDPA 2023 s.26 (right to object) and GDPR Art. 21, and by
// Gmail/Yahoo bulk-sender rules.
//
// Links are signed (HMAC-SHA256) so nobody can unsubscribe someone else, and
// work for people who are not members (stored in email_suppressions).
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getJwtSecret } from '@config/security';

const secret = () => process.env.UNSUBSCRIBE_SECRET || `${getJwtSecret()}:unsubscribe`;
const b64url = (s: string) => Buffer.from(s, 'utf8').toString('base64url');
const fromB64url = (s: string) => Buffer.from(s, 'base64url').toString('utf8');
const norm = (e: string) => String(e || '').trim().toLowerCase();

export const unsubscribeToken = (churchId: string, email: string): string =>
    crypto.createHmac('sha256', secret()).update(`${churchId}|${norm(email)}`).digest('base64url').slice(0, 32);

export function unsubscribeUrl(churchId: string, email: string): string | null {
    const base = (process.env.API_PUBLIC_URL || '').replace(/\/+$/, '');
    if (!base) return null;
    return `${base}/api/${process.env.API_VERSION || 'v1'}/email/unsubscribe?c=${encodeURIComponent(churchId)}&e=${b64url(norm(email))}&t=${unsubscribeToken(churchId, email)}`;
}

export function verifyUnsubscribe(churchId: string, encodedEmail: string, token: string): string | null {
    try {
        const email = norm(fromB64url(encodedEmail));
        if (!email.includes('@')) return null;
        const expected = unsubscribeToken(churchId, email);
        if (!token || token.length !== expected.length) return null;
        return crypto.timingSafeEqual(Buffer.from(token), Buffer.from(expected)) ? email : null;
    } catch {
        return null;
    }
}

export async function unsubscribe(churchId: string, email: string, ip?: string): Promise<void> {
    const e = norm(email);
    await pool.query(
        `INSERT INTO email_suppressions (church_id, email, reason) VALUES ($1, $2, 'unsubscribe_link')
         ON CONFLICT (church_id, email) DO NOTHING`,
        [churchId, e]
    );
    const { rows } = await pool.query(
        `UPDATE members SET email_opt_in = false, updated_at = NOW() WHERE church_id = $1 AND LOWER(email) = $2 RETURNING id`,
        [churchId, e]
    ).catch(() => ({ rows: [] as any[] }));
    for (const m of rows) {
        await pool.query(
            `INSERT INTO consent_records (church_id, member_id, purpose, granted, source, ip_address) VALUES ($1,$2,'email',false,'unsubscribe_link',$3)`,
            [churchId, m.id, ip || null]
        ).catch(() => undefined);
    }
    logger.info(`Email unsubscribe recorded for church ${churchId}`);
}

/** Adds an unsubscribe footer to bulk email HTML. */
export function withUnsubscribeFooter(html: string, churchId: string, email: string): string {
    const url = unsubscribeUrl(churchId, email);
    if (!url) return html;
    const footer = `<div style="margin-top:24px;padding-top:12px;border-top:1px solid #e5e7eb;font-size:12px;color:#6b7280;text-align:center">` +
        `Don’t want these emails? <a href="${url}" style="color:#2563eb">Unsubscribe</a>.</div>`;
    return /<\/body>/i.test(html) ? html.replace(/<\/body>/i, `${footer}</body>`) : `${html}${footer}`;
}
