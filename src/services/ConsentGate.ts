// src/services/ConsentGate.ts
// Removes recipients who have opted out of a channel before any bulk send
// (NDPA 2023 s.26 & s.36 right to object, GDPR Art. 7(3) & Art. 21).
//
// Matching is by member id when known, otherwise by phone (last 10 digits)
// or email, so contacts typed in or uploaded by hand are also respected.
import { pool } from '@config/database';
import logger from '@config/logger';

export type ConsentChannel = 'sms' | 'email' | 'whatsapp';

const COLUMN: Record<ConsentChannel, string> = {
    sms: 'sms_opt_in',
    email: 'email_opt_in',
    whatsapp: 'whatsapp_opt_in',
};

type AnyRecipient = { memberId?: string | null; phone?: string | null; phoneNumber?: string | null; email?: string | null };

const phoneKey = (p?: string | null) => {
    const d = String(p || '').replace(/\D/g, '');
    return d.length >= 10 ? d.slice(-10) : '';
};

export async function filterOptedOut<T extends AnyRecipient>(
    churchId: string,
    channel: ConsentChannel,
    recipients: T[]
): Promise<{ allowed: T[]; skipped: number }> {
    if (!recipients.length) return { allowed: recipients, skipped: 0 };
    try {
        const { rows } = await pool.query(
            `SELECT id::text AS id, email, phone FROM members
              WHERE church_id = $1 AND ${COLUMN[channel]} = false
             ${channel === 'email' ? `UNION ALL SELECT NULL, email, NULL FROM email_suppressions WHERE church_id = $1` : ''}`,
            [churchId]
        );
        if (!rows.length) return { allowed: recipients, skipped: 0 };
        const ids = new Set(rows.filter((r) => r.id).map((r) => String(r.id)));
        const emails = new Set(rows.map((r) => String(r.email || '').trim().toLowerCase()).filter(Boolean));
        const phones = new Set(rows.map((r) => phoneKey(r.phone)).filter(Boolean));

        const allowed = recipients.filter((r) => {
            if (r.memberId && ids.has(String(r.memberId))) return false;
            const e = String(r.email || '').trim().toLowerCase();
            if (e && emails.has(e)) return false;
            const p = phoneKey(r.phone || r.phoneNumber);
            if (p && phones.has(p)) return false;
            return true;
        });
        return { allowed, skipped: recipients.length - allowed.length };
    } catch (error: any) {
        // Fail closed for bulk sends: if consent can't be checked, don't send.
        logger.error(`Consent check failed (${channel}): ${error.message}`);
        throw new Error('Could not verify recipients’ communication preferences; nothing was sent');
    }
}

/** Single-recipient check used by automated messages (birthdays, reminders). */
export async function hasOptedOut(churchId: string, channel: ConsentChannel, r: AnyRecipient): Promise<boolean> {
    const { skipped } = await filterOptedOut(churchId, channel, [r]);
    return skipped > 0;
}
