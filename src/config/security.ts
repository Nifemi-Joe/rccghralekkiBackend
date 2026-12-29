// src/config/security.ts
// Centralised security configuration (ISMS / ISO 27001 A.8 technological controls).
import logger from '@config/logger';

const isProduction = process.env.NODE_ENV === 'production';
const DEV_FALLBACK_SECRET = 'dev-only-insecure-secret-change-me';
const DEV_FALLBACK_REFRESH_SECRET = 'dev-only-insecure-refresh-secret-change-me';
const KNOWN_WEAK = new Set(['SecretKey123!', 'SecretRefreshKey123!', 'secret', 'changeme']);

function resolveSecret(name: string, fallback: string): string {
    const value = process.env[name];
    if (!value || KNOWN_WEAK.has(value) || value.length < 32) {
        if (isProduction) {
            // Fail closed: never run production with a guessable signing key.
            throw new Error(`${name} must be set to a random value of at least 32 characters in production`);
        }
        if (value) return value;
        logger.warn(`${name} is not set — using an insecure development fallback`);
        return fallback;
    }
    return value;
}

let cachedJwtSecret: string | null = null;
let cachedRefreshSecret: string | null = null;

export const getJwtSecret = (): string => {
    if (!cachedJwtSecret) cachedJwtSecret = resolveSecret('JWT_SECRET', DEV_FALLBACK_SECRET);
    return cachedJwtSecret;
};

export const getJwtRefreshSecret = (): string => {
    if (!cachedRefreshSecret) cachedRefreshSecret = resolveSecret('JWT_REFRESH_SECRET', DEV_FALLBACK_REFRESH_SECRET);
    return cachedRefreshSecret;
};

/** Origins allowed to call the API. Comma separated in ALLOWED_ORIGINS. */
export const getAllowedOrigins = (): string[] => {
    const raw = process.env.ALLOWED_ORIGINS || '';
    const origins = raw.split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean);
    if (!isProduction) {
        origins.push('http://localhost:5173', 'http://localhost:8080', 'http://localhost:3000', 'http://127.0.0.1:5173');
    }
    return [...new Set(origins)];
};

export const LOCKOUT = {
    maxFailedAttempts: parseInt(process.env.LOGIN_MAX_ATTEMPTS || '5', 10),
    lockMinutes: parseInt(process.env.LOGIN_LOCK_MINUTES || '15', 10),
};

/** Password policy: 10+ chars, upper, lower, digit, symbol. */
export const PASSWORD_POLICY = {
    minLength: 10,
    pattern: /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{10,128}$/,
    description: 'at least 10 characters with upper and lower case letters, a number and a symbol',
};

export const validatePasswordStrength = (password: string): string | null => {
    if (!password || !PASSWORD_POLICY.pattern.test(password)) {
        return `Password must be ${PASSWORD_POLICY.description}`;
    }
    return null;
};

/** Field names whose values must never be written to logs or audit trails. */
const SENSITIVE_KEYS = [
    'password', 'password_hash', 'passwordhash', 'newpassword', 'oldpassword', 'currentpassword',
    'confirmpassword', 'token', 'accesstoken', 'refreshtoken', 'resettoken', 'otp', 'secret',
    'authorization', 'api_key', 'apikey', 'cardnumber', 'cvv', 'pin', 'bvn', 'nin', 'account_number',
    'accountnumber', 'recoverycode', 'otpauth', 'qrdataurl', 'enczapikey',
];
/** Keys redacted only on an exact match (too generic for substring matching). */
const EXACT_SENSITIVE_KEYS = new Set(['code']);
const PII_KEYS = ['email', 'phone', 'phone_number', 'phonenumber', 'date_of_birth', 'dateofbirth', 'address', 'address_line1'];

const maskEmail = (v: string) => v.replace(/^(.{1,2}).*(@.*)$/, '$1***$2');
const maskPhone = (v: string) => (v.length > 4 ? `${'*'.repeat(Math.max(0, v.length - 4))}${v.slice(-4)}` : '****');

/**
 * Deep-copies a value replacing secrets with "[REDACTED]" and masking PII.
 * Used by the audit middleware and request logging (NDPA s.39 / GDPR Art. 32).
 */
export const redact = (value: any, depth = 0): any => {
    if (value === null || value === undefined || depth > 6) return value;
    if (Array.isArray(value)) return value.slice(0, 50).map((v) => redact(v, depth + 1));
    if (typeof value !== 'object') return value;
    const out: Record<string, any> = {};
    for (const [key, val] of Object.entries(value)) {
        const k = key.toLowerCase().replace(/[-\s]/g, '');
        if (SENSITIVE_KEYS.some((s) => k.includes(s)) || EXACT_SENSITIVE_KEYS.has(k)) {
            out[key] = '[REDACTED]';
        } else if (PII_KEYS.includes(k) && typeof val === 'string') {
            out[key] = k.includes('email') ? maskEmail(val) : maskPhone(val);
        } else if (typeof val === 'string' && val.length > 2000) {
            out[key] = `${val.slice(0, 200)}…[truncated ${val.length} chars]`;
        } else {
            out[key] = redact(val, depth + 1);
        }
    }
    return out;
};
