// src/services/MfaService.ts
// Time-based one-time passwords (RFC 6238, 30 s, 6 digits, SHA-1) for staff
// sign-in — ISO 27001 A.8.5 secure authentication, NDPA s.39 / GDPR Art. 32.
// Works with Google Authenticator, Microsoft Authenticator, Zoho OneAuth, Authy…
//
//   • the shared secret is stored encrypted (AES-256-GCM, utils/crypto) in its
//     own table (user_mfa) so it never travels with SELECT * FROM users
//   • 10 single-use recovery codes, stored as SHA-256 hashes
//   • a code can't be replayed inside its 30-second step
//   • MFA_REQUIRED_ROLES=admin,pastor,finance_officer flags users in those roles
//     who haven't set it up (the app prompts them after sign-in)
import crypto from 'crypto';
import QRCode from 'qrcode';
import jwt from 'jsonwebtoken';
import { pool } from '@config/database';
import { getJwtSecret } from '@config/security';
import { decryptString, encryptString, sha256Hex } from '@utils/crypto';
import { AppError } from '@utils/AppError';

const STEP = 30;
const DIGITS = 6;
const B32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

export const base32Encode = (buf: Buffer): string => {
    let bits = 0;
    let value = 0;
    let out = '';
    for (const byte of buf) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += B32[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += B32[(value << (5 - bits)) & 31];
    return out;
};

export const base32Decode = (input: string): Buffer => {
    const clean = input.toUpperCase().replace(/=+$/, '').replace(/\s/g, '');
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const ch of clean) {
        const idx = B32.indexOf(ch);
        if (idx < 0) throw new Error('Invalid base32');
        value = (value << 5) | idx;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(out);
};

export const totpAt = (secret: Buffer, counter: number): string => {
    const msg = Buffer.alloc(8);
    msg.writeBigUInt64BE(BigInt(counter));
    const h = crypto.createHmac('sha1', secret).update(msg).digest();
    const offset = h[h.length - 1] & 0xf;
    const code = ((h[offset] & 0x7f) << 24) | (h[offset + 1] << 16) | (h[offset + 2] << 8) | h[offset + 3];
    return String(code % 10 ** DIGITS).padStart(DIGITS, '0');
};

/** Returns the matching time-step (for replay protection) or null. ±1 step tolerance. */
export const verifyTotp = (secretB32: string, code: string, now = Date.now()): number | null => {
    const c = String(code || '').replace(/\s/g, '');
    if (!/^\d{6}$/.test(c)) return null;
    const secret = base32Decode(secretB32);
    const counter = Math.floor(now / 1000 / STEP);
    for (const drift of [0, -1, 1]) {
        const expected = totpAt(secret, counter + drift);
        if (crypto.timingSafeEqual(Buffer.from(expected), Buffer.from(c))) return counter + drift;
    }
    return null;
};

const requiredRoles = () =>
    (process.env.MFA_REQUIRED_ROLES || '')
        .split(',')
        .map((r) => r.trim().toLowerCase())
        .filter(Boolean);

export class MfaService {
    async status(userId: string) {
        const { rows } = await pool.query(
            `SELECT u.role, COALESCE(m.enabled, false) AS mfa_enabled, m.enabled_at AS mfa_enabled_at,
                    COALESCE(jsonb_array_length(m.recovery_hashes), 0) AS recovery_codes_left
               FROM users u LEFT JOIN user_mfa m ON m.user_id = u.id WHERE u.id = $1`,
            [userId]
        );
        if (!rows[0]) throw new AppError('User not found', 404);
        return {
            enabled: rows[0].mfa_enabled,
            enabledAt: rows[0].mfa_enabled_at,
            recoveryCodesLeft: rows[0].recovery_codes_left,
            required: requiredRoles().includes(String(rows[0].role).toLowerCase()),
        };
    }

    async isEnabled(userId: string): Promise<boolean> {
        const { rows } = await pool.query(`SELECT enabled FROM user_mfa WHERE user_id = $1`, [userId]);
        return Boolean(rows[0]?.enabled);
    }

    isRequiredForRole(role: string): boolean {
        return requiredRoles().includes(String(role || '').toLowerCase());
    }

    /** Starts enrolment: new secret (kept pending until a code proves the app works). */
    async beginSetup(userId: string) {
        const { rows } = await pool.query(
            `SELECT u.email, COALESCE(m.enabled, false) AS mfa_enabled FROM users u LEFT JOIN user_mfa m ON m.user_id = u.id WHERE u.id = $1`,
            [userId]
        );
        if (!rows[0]) throw new AppError('User not found', 404);
        if (rows[0].mfa_enabled) throw new AppError('Two-step verification is already on. Turn it off first to re-enrol.', 400);
        const secret = base32Encode(crypto.randomBytes(20));
        await pool.query(
            `INSERT INTO user_mfa (user_id, pending_secret_enc) VALUES ($1, $2)
             ON CONFLICT (user_id) DO UPDATE SET pending_secret_enc = EXCLUDED.pending_secret_enc, updated_at = NOW()`,
            [userId, encryptString(secret)]
        );
        const issuer = encodeURIComponent(process.env.MFA_ISSUER || 'ChurchPlus');
        const label = encodeURIComponent(`${process.env.MFA_ISSUER || 'ChurchPlus'}:${rows[0].email}`);
        const otpauthUrl = `otpauth://totp/${label}?secret=${secret}&issuer=${issuer}&algorithm=SHA1&digits=${DIGITS}&period=${STEP}`;
        const qrDataUrl = await QRCode.toDataURL(otpauthUrl, { margin: 1, width: 220 });
        return { secret, otpauthUrl, qrDataUrl };
    }

    async enable(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
        const { rows } = await pool.query(`SELECT pending_secret_enc FROM user_mfa WHERE user_id = $1`, [userId]);
        if (!rows[0]?.pending_secret_enc) throw new AppError('Start set-up first', 400);
        const secret = decryptString(rows[0].pending_secret_enc);
        const step = verifyTotp(secret, code);
        if (step === null) throw new AppError('That code is not right. Check the time on your phone and try again.', 400);
        const recoveryCodes = Array.from({ length: 10 }, () => {
            const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
            return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
        });
        await pool.query(
            `UPDATE user_mfa SET enabled = true, secret_enc = $2, pending_secret_enc = NULL, enabled_at = NOW(),
                    last_step = $3, recovery_hashes = $4::jsonb, updated_at = NOW() WHERE user_id = $1`,
            [userId, encryptString(secret), step, JSON.stringify(recoveryCodes.map((c) => sha256Hex(c)))]
        );
        return { recoveryCodes };
    }

    async disable(userId: string, code: string) {
        await this.verifyForUser(userId, code);
        await pool.query(`DELETE FROM user_mfa WHERE user_id = $1`, [userId]);
    }

    async regenerateRecoveryCodes(userId: string, code: string): Promise<{ recoveryCodes: string[] }> {
        await this.verifyForUser(userId, code);
        const recoveryCodes = Array.from({ length: 10 }, () => {
            const raw = crypto.randomBytes(6).toString('hex').toUpperCase();
            return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
        });
        await pool.query(`UPDATE user_mfa SET recovery_hashes = $2::jsonb, updated_at = NOW() WHERE user_id = $1`, [userId, JSON.stringify(recoveryCodes.map((c) => sha256Hex(c)))]);
        return { recoveryCodes };
    }

    /** Accepts a 6-digit app code or a recovery code (which is then used up). */
    async verifyForUser(userId: string, code: string): Promise<void> {
        const { rows } = await pool.query(
            `SELECT enabled, secret_enc, last_step, recovery_hashes FROM user_mfa WHERE user_id = $1`,
            [userId]
        );
        const u = rows[0];
        if (!u?.enabled || !u.secret_enc) throw new AppError('Two-step verification is not on for this account', 400);
        const input = String(code || '').trim().toUpperCase();

        if (/^\d{6}$/.test(input.replace(/\s/g, ''))) {
            const step = verifyTotp(decryptString(u.secret_enc), input);
            if (step === null) throw new AppError('Invalid verification code', 400);
            if (u.last_step !== null && Number(u.last_step) >= step) throw new AppError('That code was already used. Wait for the next one.', 400);
            await pool.query(`UPDATE user_mfa SET last_step = $2 WHERE user_id = $1`, [userId, step]);
            return;
        }
        const hashes: string[] = Array.isArray(u.recovery_hashes) ? u.recovery_hashes : [];
        const h = sha256Hex(input);
        if (!hashes.includes(h)) throw new AppError('Invalid verification code', 400);
        await pool.query(`UPDATE user_mfa SET recovery_hashes = $2::jsonb, updated_at = NOW() WHERE user_id = $1`, [userId, JSON.stringify(hashes.filter((x) => x !== h))]);
    }

    /** Short-lived token proving the password step passed (5 minutes). */
    issueChallenge(userId: string): string {
        return jwt.sign({ sub: userId, purpose: 'mfa' }, getJwtSecret(), { expiresIn: '5m' });
    }

    readChallenge(token: string): string {
        try {
            const payload: any = jwt.verify(token, getJwtSecret());
            if (payload?.purpose !== 'mfa' || !payload?.sub) throw new Error('bad');
            return String(payload.sub);
        } catch {
            throw new AppError('Your sign-in session expired. Please sign in again.', 400);
        }
    }
}

export const mfaService = new MfaService();
