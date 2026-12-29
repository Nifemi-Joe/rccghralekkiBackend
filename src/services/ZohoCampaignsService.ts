// src/services/ZohoCampaignsService.ts
// Bulk / newsletter email through Zoho Campaigns. Zoho CPaaS (ZeptoMail) is
// transactional-only, so any email campaign at or above
// ZOHO_CAMPAIGNS_MIN_RECIPIENTS goes here instead.
//
// Flow per campaign:
//   1. create a private mailing list for exactly these recipients
//   2. add contacts (10 per call) and set first/last names
//   3. publish the HTML at a one-time, expiring public URL (Campaigns imports
//      content from a URL) — the token is random and unguessable
//   4. createCampaign → sendcampaign
// Unsubscribes made in Zoho flow back to members.email_opt_in daily.
//
// Env: ZOHO_CAMPAIGNS_FROM_EMAIL (a sender verified in Campaigns),
//      API_PUBLIC_URL (public base URL of this API, e.g. https://api.example.org),
//      ZOHO_CAMPAIGNS_MIN_RECIPIENTS (default 20), ZOHO_CAMPAIGNS_ENABLED=false to switch off.
import { pool } from '@config/database';
import logger from '@config/logger';
import { providerHealth } from '@services/ProviderHealth';
import { zohoDomains, zohoOAuthConfigured, zohoRequest } from '@config/zoho';
import { randomToken } from '@utils/crypto';
import { sanitizeEmailHtml, wrapEmailLayout } from '@services/EmailProvider';

export interface CampaignRecipient {
    email: string;
    name?: string;
    memberId?: string;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const chunk = <T>(arr: T[], n: number): T[][] => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

export const zohoCampaignsConfigured = (): boolean =>
    process.env.ZOHO_CAMPAIGNS_ENABLED !== 'false' &&
    zohoOAuthConfigured() &&
    Boolean(process.env.ZOHO_CAMPAIGNS_FROM_EMAIL && process.env.API_PUBLIC_URL);

export const campaignsThreshold = (): number => Math.max(1, parseInt(process.env.ZOHO_CAMPAIGNS_MIN_RECIPIENTS || '20', 10) || 20);

/** Should a send to this many recipients go through Zoho Campaigns? */
export const useZohoCampaigns = (recipientCount: number): boolean =>
    zohoCampaignsConfigured() && recipientCount >= campaignsThreshold() && providerHealth.isUsableSync('zoho_campaigns');

const api = (path: string) => `${zohoDomains().campaigns}/api/v1.1${path}`;

/** Convert the app's {{placeholders}} to Zoho Campaigns merge tags. */
export const toCampaignMergeTags = (html: string, churchName: string): string =>
    html
        .replace(/\{\{\s*(first_name|name)\s*\}\}/gi, '$[UD:FIRST_NAME|Friend|]$')
        .replace(/#name/gi, '$[UD:FIRST_NAME|Friend|]$')
        .replace(/\{\{\s*last_name\s*\}\}/gi, '$[UD:LAST_NAME||]$')
        .replace(/\{\{\s*church_name\s*\}\}/gi, churchName);

export class ZohoCampaignsService {
    async sendBulk(input: {
        churchId: string;
        churchName: string;
        subject: string;
        html: string;
        recipients: CampaignRecipient[];
        emailCampaignId?: string;
        replyTo?: string;
    }): Promise<{ runId: string; listKey: string; campaignKey: string; contacts: number }> {
        const recipients = dedupe(input.recipients);
        if (!recipients.length) throw new Error('No recipients');

        const { rows } = await pool.query(
            `INSERT INTO zoho_campaign_runs (church_id, email_campaign_id, recipients, status) VALUES ($1, $2, $3, 'preparing') RETURNING id`,
            [input.churchId, input.emailCampaignId || null, recipients.length]
        );
        const runId: string = rows[0].id;

        try {
            // 1-2. Mailing list with exactly these recipients
            const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
            const listName = `${input.churchName} | ${input.subject}`.slice(0, 70) + ` | ${stamp} | ${runId.slice(0, 6)}`;
            const [first, ...rest] = chunk(recipients, 10);
            const created = await zohoRequest<any>('POST', api('/addlistandcontacts'), {
                form: new URLSearchParams({
                    resfmt: 'JSON',
                    listname: listName,
                    signupform: 'private',
                    mode: 'newlist',
                    listdescription: 'Created by ChurchPlus for one email campaign',
                    emailids: first.map((r) => r.email).join(','),
                }),
            });
            const listKey: string = created?.listkey;
            if (!listKey) throw new Error('Zoho Campaigns did not return a list key');
            await pool.query(`UPDATE zoho_campaign_runs SET list_key = $2 WHERE id = $1`, [runId, listKey]);

            for (const batch of rest) {
                await zohoRequest('POST', api('/addlistsubscribersinbulk'), {
                    form: new URLSearchParams({ resfmt: 'JSON', listkey: listKey, emailids: batch.map((r) => r.email).join(',') }),
                });
                await sleep(150);
            }
            await this.setNames(listKey, recipients);

            // 3. Content at a one-time public URL (expires in 3 days)
            const token = randomToken(32);
            const html = wrapEmailLayout(toCampaignMergeTags(sanitizeEmailHtml(input.html), input.churchName), {
                churchName: input.churchName,
                footer: 'You are receiving this because you are part of our church family. Use the unsubscribe link below to stop these emails.',
            });
            await pool.query(
                `INSERT INTO campaign_public_content (token, church_id, html, expires_at) VALUES ($1, $2, $3, NOW() + INTERVAL '3 days')`,
                [token, input.churchId, html]
            );
            const contentUrl = `${String(process.env.API_PUBLIC_URL).replace(/\/+$/, '')}/api/${process.env.API_VERSION || 'v1'}/public/campaign-content/${token}`;

            // 4. Create and send
            const campaign = await zohoRequest<any>('POST', api('/createCampaign'), {
                form: new URLSearchParams({
                    resfmt: 'JSON',
                    campaignname: `${input.subject}`.slice(0, 90) + ` (${runId.slice(0, 6)})`,
                    from_email: process.env.ZOHO_CAMPAIGNS_FROM_EMAIL as string,
                    subject: input.subject.slice(0, 150),
                    content_url: contentUrl,
                    list_details: JSON.stringify({ [listKey]: [] }),
                    ...(input.replyTo ? { reply_to: input.replyTo } : {}),
                }),
            });
            const campaignKey: string = campaign?.campaignKey || campaign?.campaignkey;
            if (!campaignKey) throw new Error('Zoho Campaigns did not return a campaign key');

            await zohoRequest('POST', api('/sendcampaign'), { form: new URLSearchParams({ resfmt: 'JSON', campaignkey: campaignKey }) });

            await pool.query(
                `UPDATE zoho_campaign_runs SET campaign_key = $2, status = 'sent', sent_at = NOW() WHERE id = $1`,
                [runId, campaignKey]
            );
            logger.info(`Zoho Campaigns: campaign ${campaignKey} sent to ${recipients.length} contacts (run ${runId})`);
            return { runId, listKey, campaignKey, contacts: recipients.length };
        } catch (error: any) {
            await pool.query(`UPDATE zoho_campaign_runs SET status = 'failed', error = $2 WHERE id = $1`, [runId, String(error.message).slice(0, 500)]).catch(() => undefined);
            throw error;
        }
    }

    /** Names are optional — failures here never block the send. */
    private async setNames(listKey: string, recipients: CampaignRecipient[]) {
        const named = recipients.filter((r) => r.name && r.name.trim());
        for (const group of chunk(named, 4)) {
            await Promise.all(
                group.map((r) => {
                    const [firstName, ...lastParts] = String(r.name).trim().split(/\s+/);
                    const contactinfo = JSON.stringify({ 'Contact Email': r.email, 'First Name': firstName, 'Last Name': lastParts.join(' ') });
                    return zohoRequest('POST', api('/json/listsubscribe'), {
                        form: new URLSearchParams({ resfmt: 'JSON', listkey: listKey, contactinfo }),
                    }).catch((e) => logger.warn(`Zoho Campaigns name update skipped: ${e.message}`));
                })
            );
        }
    }

    /**
     * Pull unsubscribes from lists used in the last 60 days and record them as
     * email opt-outs (so the transactional path respects them too).
     */
    async syncUnsubscribes(): Promise<{ optedOut: number }> {
        if (!zohoCampaignsConfigured()) return { optedOut: 0 };
        const { rows } = await pool.query(
            `SELECT DISTINCT church_id, list_key FROM zoho_campaign_runs
              WHERE list_key IS NOT NULL AND created_at > NOW() - INTERVAL '60 days'`
        );
        let optedOut = 0;
        for (const run of rows) {
            try {
                const data = await zohoRequest<any>('GET', api('/getlistsubscribers'), {
                    query: { resfmt: 'JSON', listkey: run.list_key, status: 'unsub', sort: 'desc', fromindex: 1, range: 1000 },
                });
                const emails: string[] = (data?.list_of_details || [])
                    .map((d: any) => String(d.contact_email || d.email || '').trim().toLowerCase())
                    .filter(Boolean);
                if (!emails.length) continue;
                const updated = await pool.query(
                    `UPDATE members SET email_opt_in = false, updated_at = NOW()
                      WHERE church_id = $1 AND LOWER(email) = ANY($2::text[]) AND COALESCE(email_opt_in, true) = true
                      RETURNING id`,
                    [run.church_id, emails]
                );
                for (const m of updated.rows) {
                    await pool.query(
                        `INSERT INTO consent_records (church_id, member_id, purpose, granted, source) VALUES ($1, $2, 'email', false, 'zoho_campaigns_unsubscribe')`,
                        [run.church_id, m.id]
                    ).catch(() => undefined);
                }
                optedOut += updated.rowCount || 0;
                await sleep(200);
            } catch (error: any) {
                logger.warn(`Unsubscribe sync failed for a list: ${error.message}`);
            }
        }
        if (optedOut) logger.info(`Zoho Campaigns: ${optedOut} unsubscribe(s) recorded as email opt-outs`);
        await pool.query(`DELETE FROM campaign_public_content WHERE expires_at < NOW()`).catch(() => undefined);
        return { optedOut };
    }

    async recentRuns(churchId: string, limit = 20) {
        const { rows } = await pool.query(
            `SELECT id, email_campaign_id, recipients, status, error, campaign_key, created_at, sent_at
               FROM zoho_campaign_runs WHERE church_id = $1 ORDER BY created_at DESC LIMIT $2`,
            [churchId, limit]
        );
        return rows;
    }
}

function dedupe(list: CampaignRecipient[]): CampaignRecipient[] {
    const seen = new Set<string>();
    const out: CampaignRecipient[] = [];
    for (const r of list) {
        const e = String(r.email || '').trim().toLowerCase();
        if (!e || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e) || seen.has(e)) continue;
        seen.add(e);
        out.push({ ...r, email: e });
    }
    return out;
}

/** Served without auth to Zoho's content importer; returns null when expired/unknown. */
export async function getPublicCampaignContent(token: string): Promise<string | null> {
    if (!/^[A-Za-z0-9_-]{30,64}$/.test(token)) return null;
    const { rows } = await pool.query(`SELECT html FROM campaign_public_content WHERE token = $1 AND expires_at > NOW()`, [token]);
    return rows[0]?.html ?? null;
}

export const zohoCampaigns = new ZohoCampaignsService();
