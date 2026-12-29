// src/services/ProviderHealth.ts
// Keeps the platform working when a paid service lapses or goes down
// (ISO 27001 A.5.30 ICT readiness for business continuity).
//
// Every upstream call reports success/failure here. Routing code asks
// isUsable() before choosing a provider:
//   • Subscription / auth / out-of-credit errors (expired plan, revoked token,
//     empty wallet) suspend the provider for 6 hours and alert the platform
//     owner. Traffic moves to the next provider straight away.
//   • Ordinary errors suspend it for 15 minutes after 5 in a row.
//   • A platform admin can switch a provider off for good ("disabled"), e.g.
//     when a subscription will not be renewed, and record renewal dates so
//     reminders go out 30/14/7/3/1 days before.
import { pool } from '@config/database';
import logger from '@config/logger';

export const PROVIDERS = {
    zoho_cpaas_mail: { label: 'Zoho CPaaS email (ZeptoMail)', kind: 'email', fallback: 'Brevo → Resend → SMTP' },
    zoho_cpaas_whatsapp: { label: 'Zoho CPaaS WhatsApp', kind: 'whatsapp', fallback: 'Sendchamp WhatsApp' },
    zoho_cpaas_voice: { label: 'Zoho CPaaS voice', kind: 'voice', fallback: 'Sendchamp voice' },
    zoho_campaigns: { label: 'Zoho Campaigns', kind: 'bulk_email', fallback: 'Built-in bulk sender (Brevo / Resend / SMTP) with unsubscribe links' },
    zoho_books: { label: 'Zoho Books', kind: 'accounting', fallback: 'Built-in accounting (always on; Books is a mirror)' },
    zoho_workdrive: { label: 'Zoho WorkDrive', kind: 'storage', fallback: 'S3-compatible storage and local disk' },
    sendchamp: { label: 'Sendchamp', kind: 'sms', fallback: 'Zoho CPaaS for WhatsApp/voice; SMS has no second provider' },
    brevo: { label: 'Brevo', kind: 'email', fallback: 'Resend → SMTP' },
    resend: { label: 'Resend', kind: 'email', fallback: 'SMTP' },
    smtp: { label: 'SMTP', kind: 'email', fallback: '—' },
    s3_storage: { label: 'S3-compatible storage', kind: 'storage', fallback: 'Local disk and Zoho WorkDrive' },
    paystack: { label: 'Paystack', kind: 'payments', fallback: 'None (payments pause; units and records are safe)' },
} as const;

export type ProviderKey = keyof typeof PROVIDERS;

interface Snapshot {
    mode: 'auto' | 'disabled';
    suspendedUntil: number | null;
    consecutiveFailures: number;
}

const SUBSCRIPTION_PATTERN = /(subscription|plan (has )?expired|expired|suspend|upgrade your|license|licence|billing|payment required|insufficient (fund|balance|credit)|low balance|no credit|out of credit|credits? (exhausted|exceeded)|quota|limit exceeded|not authori[sz]ed|unauthori[sz]ed|invalid[_ ]?(oauth|token|api[_ ]?key|client|authtoken)|access denied|account (is )?(inactive|disabled|blocked)|forbidden)/i;
const SUBSCRIPTION_SUSPEND_MS = Number(process.env.PROVIDER_SUBSCRIPTION_SUSPEND_MINUTES || 360) * 60_000;
const TRANSIENT_SUSPEND_MS = Number(process.env.PROVIDER_TRANSIENT_SUSPEND_MINUTES || 15) * 60_000;
const TRANSIENT_THRESHOLD = Number(process.env.PROVIDER_FAILURE_THRESHOLD || 5);
const ALERT_EVERY_MS = 6 * 60 * 60_000;

export const classifyError = (error: any): 'subscription' | 'transient' => {
    const status = Number(error?.status ?? error?.statusCode ?? error?.response?.status ?? 0);
    if (status === 429 || status >= 500) return 'transient';
    if ([401, 402, 403].includes(status)) return 'subscription';
    const message = String(error?.message || error || '') + ' ' + JSON.stringify(error?.response?.data || error?.body || '');
    return SUBSCRIPTION_PATTERN.test(message) ? 'subscription' : 'transient';
};

class ProviderHealthService {
    private cache = new Map<string, Snapshot>();
    private loadedAt = 0;
    private loading: Promise<void> | null = null;
    private lastSuccessWrite = new Map<string, number>();

    /** Loads all statuses (cached for 30 s). */
    async refresh(force = false): Promise<void> {
        if (!force && Date.now() - this.loadedAt < 30_000) return;
        if (this.loading) return this.loading;
        this.loading = (async () => {
            try {
                const { rows } = await pool.query(`SELECT provider, mode, suspended_until, consecutive_failures FROM provider_status`);
                const next = new Map<string, Snapshot>();
                for (const r of rows) {
                    next.set(r.provider, {
                        mode: r.mode,
                        suspendedUntil: r.suspended_until ? new Date(r.suspended_until).getTime() : null,
                        consecutiveFailures: r.consecutive_failures,
                    });
                }
                this.cache = next;
                this.loadedAt = Date.now();
            } catch (error: any) {
                // Table missing before migration 005 ran: everything stays usable
                logger.debug?.(`ProviderHealth refresh skipped: ${error.message}`);
                this.loadedAt = Date.now();
            } finally {
                this.loading = null;
            }
        })();
        return this.loading;
    }

    /** Synchronous check from the cache (call refresh() at start-up and in jobs). */
    isUsableSync(provider: ProviderKey): boolean {
        if (Date.now() - this.loadedAt > 30_000) void this.refresh();
        const s = this.cache.get(provider);
        if (!s) return true;
        if (s.mode === 'disabled') return false;
        return !(s.suspendedUntil && s.suspendedUntil > Date.now());
    }

    async isUsable(provider: ProviderKey): Promise<boolean> {
        await this.refresh();
        return this.isUsableSync(provider);
    }

    isDisabled(provider: ProviderKey): boolean {
        return this.cache.get(provider)?.mode === 'disabled';
    }

    async recordSuccess(provider: ProviderKey): Promise<void> {
        const s = this.cache.get(provider);
        const wasFailing = !!s && (s.consecutiveFailures > 0 || (s.suspendedUntil ?? 0) > 0);
        const lastWrite = this.lastSuccessWrite.get(provider) || 0;
        if (!wasFailing && Date.now() - lastWrite < 10 * 60_000) return;
        this.lastSuccessWrite.set(provider, Date.now());
        try {
            await pool.query(
                `INSERT INTO provider_status (provider, last_success_at, consecutive_failures, suspended_until)
                 VALUES ($1, NOW(), 0, NULL)
                 ON CONFLICT (provider) DO UPDATE SET last_success_at = NOW(), consecutive_failures = 0, suspended_until = NULL, updated_at = NOW()`,
                [provider]
            );
            if (wasFailing) {
                await this.event(provider, 'recovered', 'Working again');
                logger.info(`Provider ${provider} recovered`);
            }
            if (s) this.cache.set(provider, { ...s, consecutiveFailures: 0, suspendedUntil: null });
        } catch {
            /* best effort */
        }
    }

    async recordFailure(provider: ProviderKey, error: any): Promise<'subscription' | 'transient'> {
        const kind = classifyError(error);
        const message = String(error?.message || error || 'error').slice(0, 500);
        try {
            const { rows } = await pool.query(
                `INSERT INTO provider_status (provider, consecutive_failures, last_error, last_error_at)
                 VALUES ($1, 1, $2, NOW())
                 ON CONFLICT (provider) DO UPDATE SET consecutive_failures = provider_status.consecutive_failures + 1,
                        last_error = $2, last_error_at = NOW(), updated_at = NOW()
                 RETURNING consecutive_failures, suspended_until, last_alert_at, mode`,
                [provider, message]
            );
            const row = rows[0];
            let suspendMs = 0;
            if (kind === 'subscription') suspendMs = SUBSCRIPTION_SUSPEND_MS;
            else if (row.consecutive_failures >= TRANSIENT_THRESHOLD) suspendMs = TRANSIENT_SUSPEND_MS;

            const alreadySuspended = row.suspended_until && new Date(row.suspended_until).getTime() > Date.now();
            if (suspendMs && !alreadySuspended) {
                const until = new Date(Date.now() + suspendMs);
                await pool.query(`UPDATE provider_status SET suspended_until = $2 WHERE provider = $1`, [provider, until]);
                await this.event(provider, 'suspended', `${kind}: ${message}`);
                logger.warn(`Provider ${provider} suspended until ${until.toISOString()} (${kind}): ${message}`);
                this.cache.set(provider, { mode: row.mode, suspendedUntil: until.getTime(), consecutiveFailures: row.consecutive_failures });
                const lastAlert = row.last_alert_at ? new Date(row.last_alert_at).getTime() : 0;
                if (Date.now() - lastAlert > ALERT_EVERY_MS) {
                    await pool.query(`UPDATE provider_status SET last_alert_at = NOW() WHERE provider = $1`, [provider]);
                    void this.alertPlatform(
                        kind === 'subscription'
                            ? `${PROVIDERS[provider].label} rejected requests (subscription, credit or key problem)`
                            : `${PROVIDERS[provider].label} is failing repeatedly`,
                        `${message}\n\nTraffic has moved to: ${PROVIDERS[provider].fallback}.\n` +
                            (kind === 'subscription'
                                ? 'Renew the subscription, top up the wallet or fix the API key, then press "Re-check" on Platform → Providers. If you are not renewing, set the provider to Disabled.'
                                : 'The provider will be retried automatically in a few minutes.')
                    );
                }
            } else {
                const s = this.cache.get(provider);
                this.cache.set(provider, { mode: row.mode, suspendedUntil: s?.suspendedUntil ?? null, consecutiveFailures: row.consecutive_failures });
            }
        } catch {
            /* best effort */
        }
        return kind;
    }

    async recordFailover(from: ProviderKey, to: string, detail?: string) {
        await this.event(from, 'failover', `→ ${to}${detail ? `: ${detail}` : ''}`);
    }

    private async event(provider: string, event: string, detail?: string) {
        await pool.query(`INSERT INTO provider_events (provider, event, detail) VALUES ($1,$2,$3)`, [provider, event, detail?.slice(0, 1000) || null]).catch(() => undefined);
    }

    // ------------------------------------------------------------------
    // Admin
    // ------------------------------------------------------------------
    async list(configured: Record<string, boolean>) {
        await this.refresh(true);
        const { rows } = await pool.query(
            `SELECT provider, mode, TO_CHAR(renews_at, 'YYYY-MM-DD') AS renews_at, plan_note, consecutive_failures, suspended_until,
                    last_error, last_error_at, last_success_at FROM provider_status`
        );
        const byKey = new Map(rows.map((r) => [r.provider, r]));
        return (Object.keys(PROVIDERS) as ProviderKey[]).map((key) => {
            const r: any = byKey.get(key) || {};
            const suspended = r.suspended_until && new Date(r.suspended_until).getTime() > Date.now();
            const daysToRenewal = r.renews_at ? Math.ceil((new Date(r.renews_at).getTime() - Date.now()) / 86_400_000) : null;
            return {
                provider: key,
                ...PROVIDERS[key],
                configured: !!configured[key],
                mode: r.mode || 'auto',
                state: !configured[key] ? 'not_configured' : r.mode === 'disabled' ? 'disabled' : suspended ? 'suspended' : (r.consecutive_failures || 0) > 0 ? 'degraded' : 'healthy',
                suspendedUntil: suspended ? r.suspended_until : null,
                consecutiveFailures: r.consecutive_failures || 0,
                lastError: r.last_error || null,
                lastErrorAt: r.last_error_at || null,
                lastSuccessAt: r.last_success_at || null,
                renewsAt: r.renews_at || null,
                daysToRenewal,
                planNote: r.plan_note || null,
            };
        });
    }

    async update(provider: ProviderKey, input: { mode?: 'auto' | 'disabled'; renewsAt?: string | null; planNote?: string | null; clearSuspension?: boolean }, userId?: string) {
        if (!(provider in PROVIDERS)) throw new Error('Unknown provider');
        if (input.mode && !['auto', 'disabled'].includes(input.mode)) throw new Error('mode must be auto or disabled');
        if (input.renewsAt && !/^\d{4}-\d{2}-\d{2}$/.test(input.renewsAt)) throw new Error('renewsAt must be YYYY-MM-DD');
        await pool.query(
            `INSERT INTO provider_status (provider, mode, renews_at, plan_note, updated_by)
             VALUES ($1, COALESCE($2, 'auto'), $3, $4, $5)
             ON CONFLICT (provider) DO UPDATE SET
                mode = COALESCE($2, provider_status.mode),
                renews_at = CASE WHEN $6::boolean THEN $3::date ELSE provider_status.renews_at END,
                plan_note = CASE WHEN $7::boolean THEN $4 ELSE provider_status.plan_note END,
                suspended_until = CASE WHEN $8::boolean THEN NULL ELSE provider_status.suspended_until END,
                consecutive_failures = CASE WHEN $8::boolean THEN 0 ELSE provider_status.consecutive_failures END,
                updated_by = $5, updated_at = NOW()`,
            [provider, input.mode || null, input.renewsAt || null, input.planNote ?? null, userId || null, input.renewsAt !== undefined, input.planNote !== undefined, !!input.clearSuspension]
        );
        if (input.mode) await this.event(provider, 'mode_changed', input.mode);
        await this.refresh(true);
    }

    async recentEvents(limit = 100) {
        const { rows } = await pool.query(`SELECT provider, event, detail, created_at FROM provider_events ORDER BY created_at DESC LIMIT $1`, [limit]);
        return rows;
    }

    /** Daily: reminders before subscriptions renew (30, 14, 7, 3, 1, 0 days) and after they lapse. */
    async renewalReminders(): Promise<void> {
        const { rows } = await pool.query(
            `SELECT provider, TO_CHAR(renews_at, 'YYYY-MM-DD') AS renews_at, mode, (renews_at - CURRENT_DATE) AS days
               FROM provider_status WHERE renews_at IS NOT NULL AND mode = 'auto'`
        );
        for (const r of rows) {
            const days = Number(r.days);
            const label = PROVIDERS[r.provider as ProviderKey]?.label || r.provider;
            if ([30, 14, 7, 3, 1, 0].includes(days)) {
                await this.event(r.provider, 'renewal_reminder', `${days} day(s) to renewal`);
                await this.alertPlatform(
                    `${label} renews ${days === 0 ? 'today' : `in ${days} day${days === 1 ? '' : 's'}`} (${r.renews_at})`,
                    `If you are renewing, no action is needed beyond paying and updating the renewal date on Platform → Providers.\n\n` +
                        `If you are NOT renewing:\n` +
                        `• Set ${label} to "Disabled" on Platform → Providers. Traffic moves to: ${PROVIDERS[r.provider as ProviderKey]?.fallback}.\n` +
                        (r.provider === 'zoho_books' ? '• Run Financials → Accounting → "Import from Zoho Books" first so any entries made directly in Books are copied into the built-in books.\n' : '') +
                        (r.provider === 'zoho_workdrive' ? '• Make sure S3-compatible backup storage is configured (BACKUP_S3_*), then download any documents you still need from WorkDrive.\n' : '') +
                        (r.provider === 'zoho_campaigns' ? '• Bulk email will use the built-in sender. Check your Brevo/SMTP daily limits.\n' : '')
                );
            } else if (days < 0 && days >= -7) {
                await this.alertPlatform(
                    `${label}: renewal date ${r.renews_at} has passed`,
                    `Update the renewal date if you renewed, or set the provider to Disabled. Failures will also switch traffic to the fallback automatically.`
                );
            }
        }
    }

    /** Email + in-app notification to every PLATFORM_ADMIN_EMAILS user. */
    async alertPlatform(subject: string, body: string): Promise<void> {
        const admins = (process.env.PLATFORM_ADMIN_EMAILS || '').split(',').map((e) => e.trim().toLowerCase()).filter(Boolean);
        if (!admins.length) {
            logger.warn(`[platform alert] ${subject}: ${body}`);
            return;
        }
        try {
            const { rows } = await pool.query(`SELECT id, church_id, email FROM users WHERE LOWER(email) = ANY($1::text[])`, [admins]);
            for (const u of rows) {
                await pool.query(
                    `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url)
                     VALUES ($1,$2,'system','Platform alert',$3,'navigate','/platform/providers')`,
                    [u.church_id, u.id, subject.slice(0, 250)]
                ).catch(() => undefined);
            }
            // Lazy import: EmailProvider reports to this module
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { sendEmailMessage } = require('@services/EmailProvider');
            for (const to of admins) {
                await sendEmailMessage({
                    to,
                    subject: `[Platform] ${subject}`.slice(0, 200),
                    html: `<p>${subject.replace(/</g, '&lt;')}</p><pre style="white-space:pre-wrap;font-family:inherit">${body.replace(/</g, '&lt;')}</pre>`,
                }).catch(() => undefined);
            }
        } catch (error: any) {
            logger.error(`Platform alert failed: ${error.message}`);
        }
    }
}

export const providerHealth = new ProviderHealthService();

/** Wraps a provider call: records the outcome and rethrows errors. */
export async function track<T>(provider: ProviderKey, fn: () => Promise<T>): Promise<T> {
    try {
        const result = await fn();
        void providerHealth.recordSuccess(provider);
        return result;
    } catch (error) {
        await providerHealth.recordFailure(provider, error);
        throw error;
    }
}
