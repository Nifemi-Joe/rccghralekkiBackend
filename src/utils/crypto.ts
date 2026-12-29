// src/utils/crypto.ts
// Application-level encryption helpers (ISO 27001 A.8.24 use of cryptography,
// NDPA s.39 / GDPR Art. 32 security of processing).
//
//   • AES-256-GCM with a random 96-bit IV per message (authenticated encryption)
//   • Key comes from DATA_ENCRYPTION_KEY: 32 random bytes as base64 or hex.
//     Generate one with:  node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
//   • Format of encrypted strings:  v1:<iv b64>:<tag b64>:<ciphertext b64>
//   • Format of encrypted buffers:  "CPB1" | iv(12) | tag(16) | ciphertext
import crypto from 'crypto';
import logger from '@config/logger';

const isProduction = process.env.NODE_ENV === 'production';
let cachedKey: Buffer | null = null;

export const getDataKey = (): Buffer => {
    if (cachedKey) return cachedKey;
    const raw = (process.env.DATA_ENCRYPTION_KEY || '').trim();
    let key: Buffer | null = null;
    if (raw) {
        if (/^[0-9a-f]{64}$/i.test(raw)) key = Buffer.from(raw, 'hex');
        else {
            const b = Buffer.from(raw, 'base64');
            if (b.length === 32) key = b;
        }
    }
    if (!key) {
        if (isProduction) throw new Error('DATA_ENCRYPTION_KEY must be 32 random bytes (base64 or hex) in production');
        logger.warn('DATA_ENCRYPTION_KEY not set — using an insecure development key');
        key = crypto.createHash('sha256').update('dev-only-data-key-change-me').digest();
    }
    cachedKey = key;
    return key;
};

/** Short, non-reversible identifier of the key in use (recorded with backups). */
export const keyFingerprint = (): string =>
    crypto.createHash('sha256').update(getDataKey()).digest('hex').slice(0, 16);

export const encryptString = (plain: string): string => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', getDataKey(), iv);
    const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `v1:${iv.toString('base64')}:${tag.toString('base64')}:${enc.toString('base64')}`;
};

export const decryptString = (payload: string): string => {
    const [version, ivB64, tagB64, dataB64] = String(payload || '').split(':');
    if (version !== 'v1' || !ivB64 || !tagB64 || dataB64 === undefined) throw new Error('Unrecognised encrypted value');
    const decipher = crypto.createDecipheriv('aes-256-gcm', getDataKey(), Buffer.from(ivB64, 'base64'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(dataB64, 'base64')), decipher.final()]).toString('utf8');
};

const MAGIC = Buffer.from('CPB1');

export const encryptBuffer = (plain: Buffer, key: Buffer = getDataKey()): Buffer => {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
    return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), enc]);
};

export const decryptBuffer = (payload: Buffer, key: Buffer = getDataKey()): Buffer => {
    if (payload.length < 32 || !payload.subarray(0, 4).equals(MAGIC)) throw new Error('Not an encrypted ChurchPlus backup');
    const iv = payload.subarray(4, 16);
    const tag = payload.subarray(16, 32);
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(payload.subarray(32)), decipher.final()]);
};

export const sha256Hex = (data: Buffer | string): string => crypto.createHash('sha256').update(data).digest('hex');

export const randomToken = (bytes = 32): string => crypto.randomBytes(bytes).toString('base64url');
