// src/config/zoho.ts
// Shared Zoho plumbing: data-centre domains, OAuth 2.0 access tokens from a
// refresh token (Self Client), and a small fetch-based HTTP helper.
//
// One OAuth client covers Zoho Campaigns, Books and WorkDrive. Zoho CPaaS
// (email / WhatsApp / voice) uses its own API keys — see config/zohoCpaas.ts.
//
// Env:
//   ZOHO_DC=us                      us | eu | in | au | ca | jp | sa
//   ZOHO_CLIENT_ID=1000.xxx
//   ZOHO_CLIENT_SECRET=xxx
//   ZOHO_REFRESH_TOKEN=1000.xxx     (generated with the scopes listed in the README)
import logger from '@config/logger';
import { providerHealth } from '@services/ProviderHealth';

export type ZohoDC = 'us' | 'eu' | 'in' | 'au' | 'ca' | 'jp' | 'sa';

const TLD: Record<ZohoDC, string> = {
    us: 'com',
    eu: 'eu',
    in: 'in',
    au: 'com.au',
    ca: 'ca',
    jp: 'jp',
    sa: 'sa',
};

export const zohoDC = (): ZohoDC => {
    const dc = (process.env.ZOHO_DC || 'us').toLowerCase() as ZohoDC;
    return dc in TLD ? dc : 'us';
};

export const zohoDomains = () => {
    const tld = TLD[zohoDC()];
    return {
        accounts: `https://accounts.zoho.${tld}`,
        apis: `https://www.zohoapis.${tld}`,
        campaigns: `https://campaigns.zoho.${tld}`,
        cpaas: `https://cpaas.zoho.${tld}`,
    };
};

export const zohoOAuthConfigured = (): boolean =>
    Boolean(process.env.ZOHO_CLIENT_ID && process.env.ZOHO_CLIENT_SECRET && process.env.ZOHO_REFRESH_TOKEN);

// ---------------------------------------------------------------------------
// Access tokens: cached in memory until 5 minutes before expiry. Concurrent
// callers share one refresh (Zoho rate-limits token generation).
// ---------------------------------------------------------------------------
let cached: { token: string; expiresAt: number } | null = null;
let inflight: Promise<string> | null = null;

export async function getZohoAccessToken(forceRefresh = false): Promise<string> {
    if (!zohoOAuthConfigured()) throw new Error('Zoho is not connected: set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN');
    if (!forceRefresh && cached && cached.expiresAt > Date.now()) return cached.token;
    if (inflight) return inflight;

    inflight = (async () => {
        const params = new URLSearchParams({
            refresh_token: process.env.ZOHO_REFRESH_TOKEN as string,
            client_id: process.env.ZOHO_CLIENT_ID as string,
            client_secret: process.env.ZOHO_CLIENT_SECRET as string,
            grant_type: 'refresh_token',
        });
        const res = await fetch(`${zohoDomains().accounts}/oauth/v2/token`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
            body: params.toString(),
            signal: AbortSignal.timeout(20000),
        });
        const data: any = await res.json().catch(() => ({}));
        if (!res.ok || !data?.access_token) {
            throw new Error(`Zoho token refresh failed: ${data?.error || res.status}`);
        }
        const ttlSeconds = Number(data.expires_in) || 3600;
        cached = { token: data.access_token, expiresAt: Date.now() + Math.max(60, ttlSeconds - 300) * 1000 };
        return cached.token;
    })().finally(() => {
        inflight = null;
    });
    return inflight;
}

export class ZohoApiError extends Error {
    constructor(message: string, public status: number, public body?: any) {
        super(message);
    }
}

type Body = Record<string, any> | URLSearchParams | FormData | undefined;

/**
 * Authenticated request to a Zoho OAuth API. Retries once with a fresh token
 * on 401. Never logs tokens or request bodies (they can hold personal data).
 */
/** Which Zoho app a URL belongs to, for provider health tracking. */
const zohoAppFor = (u: URL): 'zoho_books' | 'zoho_campaigns' | 'zoho_workdrive' | null => {
    if (u.pathname.startsWith('/books/')) return 'zoho_books';
    if (u.hostname.startsWith('campaigns.')) return 'zoho_campaigns';
    if (u.pathname.startsWith('/workdrive/')) return 'zoho_workdrive';
    return null;
};

export async function zohoRequest<T = any>(
    method: 'GET' | 'POST' | 'PUT' | 'DELETE',
    url: string,
    opts: { query?: Record<string, string | number | undefined>; json?: Record<string, any>; form?: URLSearchParams; multipart?: FormData; timeoutMs?: number } = {}
): Promise<T> {
    const u = new URL(url);
    for (const [k, v] of Object.entries(opts.query || {})) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));

    const attempt = async (token: string) => {
        const headers: Record<string, string> = { Authorization: `Zoho-oauthtoken ${token}`, Accept: 'application/json' };
        let body: Body;
        if (opts.json) {
            headers['Content-Type'] = 'application/json';
            body = JSON.stringify(opts.json) as any;
        } else if (opts.form) {
            headers['Content-Type'] = 'application/x-www-form-urlencoded';
            body = opts.form.toString() as any;
        } else if (opts.multipart) {
            body = opts.multipart; // fetch sets the boundary header itself
        }
        return fetch(u, { method, headers, body: body as any, signal: AbortSignal.timeout(opts.timeoutMs || 30000) });
    };

    let res = await attempt(await getZohoAccessToken());
    if (res.status === 401) res = await attempt(await getZohoAccessToken(true));

    const text = await res.text();
    let data: any = text;
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        /* non-JSON body */
    }
    // Campaigns reports errors with HTTP 200 and status:"error"
    // Books reports errors as a non-zero "code"
    const appError =
        data && typeof data === 'object' &&
        (String(data.status).toLowerCase() === 'error' || (u.pathname.startsWith('/books/') && typeof data.code === 'number' && data.code !== 0));
    if (!res.ok || appError) {
        const message = (data && (data.message || data.error || data?.errors?.[0]?.title)) || `HTTP ${res.status}`;
        logger.error(`Zoho ${method} ${u.hostname}${u.pathname} failed: ${message}`);
        const err = new ZohoApiError(`Zoho: ${message}`, res.status, data);
        const app = zohoAppFor(u);
        if (app) await providerHealth.recordFailure(app, err);
        throw err;
    }
    const app = zohoAppFor(u);
    if (app) void providerHealth.recordSuccess(app);
    return data as T;
}
