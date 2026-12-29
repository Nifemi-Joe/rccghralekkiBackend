// src/services/GuardianConsent.ts
// Children's records (NDPA s.31; Secure Development Guide: data protection —
// "ask for age first; for under-18s get parent or guardian consent before
// processing, and record it").
//   • A member whose date of birth makes them under 18 can only be saved with a
//     named parent/guardian and confirmation that the guardian agreed.
//   • The consent is stored on the member (who, when, how, recorded by whom)
//     and in consent_records, so it can be shown on request.
//   • Members updating their own record or registering by QR are asked the
//     same thing; a child can't sign themselves up.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import logger from '@config/logger';

export const ADULT_AGE = 18;
export const GUARDIAN_NOTICE_VERSION = '2026-12';

export const ageOn = (dob: string | Date, on = new Date()): number => {
    const d = new Date(dob);
    if (isNaN(d.getTime())) return NaN;
    let age = on.getFullYear() - d.getFullYear();
    const m = on.getMonth() - d.getMonth();
    if (m < 0 || (m === 0 && on.getDate() < d.getDate())) age--;
    return age;
};

export const isMinor = (dob?: string | Date | null): boolean => {
    if (!dob) return false;
    const age = ageOn(dob);
    return Number.isFinite(age) && age >= 0 && age < ADULT_AGE;
};

export interface GuardianInput {
    guardianName?: string;
    guardianPhone?: string;
    guardianMemberId?: string;
    guardianConsent?: boolean;
}

export type ConsentMethod = 'staff_recorded' | 'guardian_form' | 'self_service';

/**
 * Throws if the record is a child's and no guardian consent is given.
 * Returns the guardian fields to save (null for adults).
 */
export const requireGuardianIfMinor = (
    dob: string | Date | null | undefined,
    input: GuardianInput,
    method: ConsentMethod,
    alreadyConsented = false
): GuardianInput & { method: ConsentMethod } | null => {
    if (!isMinor(dob)) return null;
    if (alreadyConsented && !input.guardianName && input.guardianConsent === undefined) return null;
    const name = String(input.guardianName || '').trim();
    if (name.length < 2 || input.guardianConsent !== true) {
        throw new AppError(
            method === 'staff_recorded'
                ? 'This person is under 18. Enter their parent or guardian’s name and confirm the guardian has agreed before saving.'
                : 'Because you are under 18, a parent or guardian needs to fill this in with you and confirm they agree.',
            400
        );
    }
    return {
        guardianName: name.slice(0, 200),
        guardianPhone: input.guardianPhone ? String(input.guardianPhone).slice(0, 30) : undefined,
        guardianMemberId: input.guardianMemberId || undefined,
        guardianConsent: true,
        method,
    };
};

/** Save guardian consent on the member and in the consent log. */
export const recordGuardianConsent = async (
    churchId: string,
    memberId: string,
    g: GuardianInput & { method: ConsentMethod },
    recordedBy?: string | null,
    ip?: string | null
): Promise<void> => {
    await pool.query(
        `UPDATE members SET guardian_name = $3, guardian_phone = $4, guardian_member_id = $5,
                guardian_consent_at = NOW(), guardian_consent_method = $6, guardian_consent_recorded_by = $7
          WHERE id = $1 AND church_id = $2`,
        [memberId, churchId, g.guardianName, g.guardianPhone || null, g.guardianMemberId || null, g.method, recordedBy || null]
    );
    await pool.query(
        `INSERT INTO consent_records (church_id, member_id, purpose, granted, source, policy_version, ip_address, recorded_by)
         VALUES ($1, $2, 'guardian_consent', true, $3, $4, $5, $6)`,
        [churchId, memberId, g.method, GUARDIAN_NOTICE_VERSION, ip || null, recordedBy || null]
    ).catch((e) => logger.warn('Guardian consent log failed', { error: (e as Error).message }));
};
