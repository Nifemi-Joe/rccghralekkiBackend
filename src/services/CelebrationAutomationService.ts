// src/services/CelebrationAutomationService.ts
// 1. Automated birthday / anniversary greetings to the celebrant on the
//    channels the admin picked (SMS, email, WhatsApp) using their templates.
// 2. Daily, weekly (Mondays) and monthly (1st) celebration digests sent to the
//    relevant people: pastor, admin, extra users, and each celebrant's group /
//    department leaders — by email, SMS and/or in-app.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { messaging, fillTemplate, MessageChannel } from '@services/MessagingService';
import {
    Contact, claimOnce, getChurch, getLeadersForMembers, getUsersByIds, getUsersByRoles, localNow, markAutomationResult, uniqueContacts,
} from '@services/PeopleDirectory';

export interface CelebrationSettings {
    auto_birthday_enabled: boolean;
    auto_anniversary_enabled: boolean;
    member_channels: Array<'sms' | 'email' | 'whatsapp'>;
    birthday_sms: string;
    birthday_email_subject: string;
    birthday_email_html: string;
    birthday_whatsapp: string;
    anniversary_sms: string;
    anniversary_email_subject: string;
    anniversary_email_html: string;
    anniversary_whatsapp: string;
    send_hour: number;
    timezone: string;
    digest_enabled: boolean;
    digest_daily: boolean;
    digest_weekly: boolean;
    digest_monthly: boolean;
    digest_channels: Array<'email' | 'sms' | 'in_app'>;
    digest_roles: string[];
    notify_group_leaders: boolean;
    extra_recipient_user_ids: string[];
}

export const DEFAULT_CELEBRATION_SETTINGS: CelebrationSettings = {
    auto_birthday_enabled: false,
    auto_anniversary_enabled: false,
    member_channels: ['sms'],
    birthday_sms: 'Happy birthday {{first_name}}! The {{church_name}} family celebrates you today. May this new year bring you joy, favour and God\'s abundant blessings.',
    birthday_email_subject: 'Happy Birthday, {{first_name}}! 🎉',
    birthday_email_html:
        '<p>Dear <strong>{{first_name}}</strong>,</p><p>Happy birthday from all of us at <strong>{{church_name}}</strong>! We thank God for your life and pray that this new year is filled with <em>joy, peace and His abundant blessings</em>.</p><p>With love,<br/>{{church_name}}</p>',
    birthday_whatsapp: 'Happy birthday {{first_name}} 🎉 The {{church_name}} family celebrates you today. Have a blessed year ahead!',
    anniversary_sms: 'Happy wedding anniversary {{first_name}}! {{church_name}} celebrates {{years}} years of your union. May God keep blessing your home.',
    anniversary_email_subject: 'Happy Anniversary, {{first_name}}! 💐',
    anniversary_email_html:
        '<p>Dear <strong>{{first_name}}</strong>,</p><p>Congratulations on <strong>{{years}} years</strong> of marriage! The <strong>{{church_name}}</strong> family rejoices with you.</p><p>With love,<br/>{{church_name}}</p>',
    anniversary_whatsapp: 'Happy anniversary {{first_name}} 💐 Celebrating {{years}} years with you. — {{church_name}}',
    send_hour: 7,
    timezone: 'Africa/Lagos',
    digest_enabled: true,
    digest_daily: true,
    digest_weekly: true,
    digest_monthly: true,
    digest_channels: ['email', 'in_app'],
    digest_roles: ['admin', 'pastor'],
    notify_group_leaders: true,
    extra_recipient_user_ids: [],
};

interface Celebrant {
    member_id: string;
    first_name: string;
    last_name: string;
    email: string | null;
    phone: string | null;
    sms_opt_in: boolean;
    email_opt_in: boolean;
    whatsapp_opt_in: boolean;
    kind: 'birthday' | 'anniversary';
    date: string;     // MM-DD
    on: string;       // YYYY-MM-DD in the target year
    years: number | null;
}

const fmtDay = (isoDate: string) =>
    new Date(`${isoDate}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' });

export class CelebrationAutomationService {
    async getSettings(churchId: string): Promise<CelebrationSettings> {
        const { rows } = await pool.query(`SELECT * FROM celebration_settings WHERE church_id = $1`, [churchId]);
        if (!rows[0]) return { ...DEFAULT_CELEBRATION_SETTINGS };
        const merged: any = { ...DEFAULT_CELEBRATION_SETTINGS };
        for (const key of Object.keys(DEFAULT_CELEBRATION_SETTINGS)) {
            if (rows[0][key] !== null && rows[0][key] !== undefined) merged[key] = rows[0][key];
        }
        return merged;
    }

    async saveSettings(churchId: string, input: Partial<CelebrationSettings>, userId: string): Promise<CelebrationSettings> {
        const current = await this.getSettings(churchId);
        const next: any = { ...current };
        const allowChannels = (xs: any, allowed: string[]) => (Array.isArray(xs) ? xs.filter((x) => allowed.includes(x)) : undefined);
        for (const [k, v] of Object.entries(input || {})) {
            if (!(k in DEFAULT_CELEBRATION_SETTINGS)) continue;
            if (k === 'member_channels') next[k] = allowChannels(v, ['sms', 'email', 'whatsapp']) ?? current.member_channels;
            else if (k === 'digest_channels') next[k] = allowChannels(v, ['sms', 'email', 'in_app']) ?? current.digest_channels;
            else if (k === 'digest_roles') next[k] = Array.isArray(v) ? v.map(String).slice(0, 10) : current.digest_roles;
            else if (k === 'extra_recipient_user_ids') next[k] = Array.isArray(v) ? v.map(String).filter((x) => /^[0-9a-f-]{36}$/i.test(x)).slice(0, 50) : [];
            else if (k === 'send_hour') next[k] = Math.min(23, Math.max(0, parseInt(String(v), 10) || 7));
            else if (typeof DEFAULT_CELEBRATION_SETTINGS[k as keyof CelebrationSettings] === 'boolean') next[k] = !!v;
            else if (typeof v === 'string') next[k] = v.slice(0, k.endsWith('_html') ? 50000 : 1000);
        }
        if (next.timezone) {
            try { new Intl.DateTimeFormat('en-GB', { timeZone: next.timezone }); } catch { throw new AppError('Invalid time zone', 400); }
        }
        const keys = Object.keys(DEFAULT_CELEBRATION_SETTINGS);
        await pool.query(
            `INSERT INTO celebration_settings (church_id, ${keys.join(', ')}, updated_by, updated_at)
             VALUES ($1, ${keys.map((_, i) => `$${i + 2}`).join(', ')}, $${keys.length + 2}, NOW())
             ON CONFLICT (church_id) DO UPDATE SET ${keys.map((k) => `${k} = EXCLUDED.${k}`).join(', ')}, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [churchId, ...keys.map((k) => next[k]), userId]
        );
        return next;
    }

    /** Celebrants whose birthday/anniversary falls on the given local dates. */
    async celebrantsOn(churchId: string, dates: string[]): Promise<Celebrant[]> {
        if (!dates.length) return [];
        const mmdd = dates.map((d) => d.slice(5));
        // Feb 29 celebrants are greeted on Feb 28 in non-leap years
        const leapFix = dates.filter((d) => d.endsWith('-02-28') && !isLeap(Number(d.slice(0, 4)))).length ? ['02-29'] : [];
        const { rows } = await pool.query(
            `SELECT id AS member_id, first_name, last_name, email, phone,
                    COALESCE(sms_opt_in, true) AS sms_opt_in, COALESCE(email_opt_in, true) AS email_opt_in, COALESCE(whatsapp_opt_in, true) AS whatsapp_opt_in,
                    TO_CHAR(date_of_birth, 'YYYY-MM-DD') AS date_of_birth, TO_CHAR(wedding_anniversary, 'YYYY-MM-DD') AS wedding_anniversary
             FROM members
             WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active' AND anonymized_at IS NULL
               AND (TO_CHAR(date_of_birth, 'MM-DD') = ANY($2::text[]) OR TO_CHAR(wedding_anniversary, 'MM-DD') = ANY($2::text[]))`,
            [churchId, [...mmdd, ...leapFix]]
        );
        const out: Celebrant[] = [];
        for (const r of rows) {
            for (const kind of ['birthday', 'anniversary'] as const) {
                const src: string | null = kind === 'birthday' ? r.date_of_birth : r.wedding_anniversary;
                if (!src) continue;
                // Work with YYYY-MM-DD strings: JS Dates from DATE columns shift across DST boundaries
                let md = src.slice(5, 10);
                let on = dates.find((x) => x.slice(5) === md);
                if (!on && md === '02-29') {
                    on = dates.find((x) => x.endsWith('-02-28') && !isLeap(Number(x.slice(0, 4))));
                    if (on) md = '02-28';
                }
                if (!on) continue;
                const years = Number(on.slice(0, 4)) - Number(src.slice(0, 4));
                out.push({ ...r, kind, date: md, on, years: years > 0 && years < 130 ? years : null });
            }
        }
        return out.sort((a, b) => (a.on < b.on ? -1 : a.on > b.on ? 1 : a.first_name.localeCompare(b.first_name)));
    }

    renderGreeting(settings: CelebrationSettings, c: Pick<Celebrant, 'first_name' | 'last_name' | 'kind' | 'years'>, churchName: string) {
        const vars = {
            first_name: c.first_name,
            last_name: c.last_name,
            name: `${c.first_name} ${c.last_name}`.trim(),
            church_name: churchName,
            age: c.kind === 'birthday' ? c.years ?? '' : '',
            years: c.years ?? '',
        };
        const b = c.kind === 'birthday';
        return {
            sms: fillTemplate(b ? settings.birthday_sms : settings.anniversary_sms, vars),
            whatsapp: fillTemplate(b ? settings.birthday_whatsapp : settings.anniversary_whatsapp, vars),
            emailSubject: fillTemplate(b ? settings.birthday_email_subject : settings.anniversary_email_subject, vars),
            emailHtml: fillTemplate(b ? settings.birthday_email_html : settings.anniversary_email_html, vars),
        };
    }

    async sendGreeting(churchId: string, settings: CelebrationSettings, c: Celebrant, churchName: string, force = false) {
        const content = this.renderGreeting(settings, c, churchName);
        const results: Array<{ channel: string; success: boolean; error?: string }> = [];
        for (const channel of settings.member_channels) {
            const optedIn = channel === 'sms' ? c.sms_opt_in : channel === 'email' ? c.email_opt_in : c.whatsapp_opt_in;
            const address = channel === 'email' ? c.email : c.phone;
            if (!optedIn || !address) continue;
            const period = c.on.slice(0, 4);
            const kind = `${c.kind}_greeting`;
            if (!force && !(await claimOnce(churchId, kind, c.member_id, channel, address, period))) continue;
            const ref = `${kind}-${c.member_id}-${period}`;
            const name = `${c.first_name} ${c.last_name}`.trim();
            const r =
                channel === 'sms' ? await messaging.sendSms(churchId, address, content.sms, { reference: ref, recipientName: name, memberId: c.member_id })
                : channel === 'whatsapp' ? await messaging.sendWhatsApp(churchId, address, content.whatsapp, { reference: ref, recipientName: name })
                : await messaging.sendEmail(churchId, address, content.emailSubject, content.emailHtml, { reference: ref, recipientName: name, churchName });
            if (!force) await markAutomationResult(churchId, kind, c.member_id, channel, address, period, r.success, r.error);
            results.push({ channel, success: r.success, error: r.error });
        }
        return results;
    }

    /** Who should receive celebration digests for this church. */
    async digestRecipients(churchId: string, settings: CelebrationSettings): Promise<Contact[]> {
        const byRole = await getUsersByRoles(churchId, settings.digest_roles);
        const extra = await getUsersByIds(churchId, settings.extra_recipient_user_ids || []);
        return uniqueContacts([...byRole, ...extra]);
    }

    private digestHtml(title: string, intro: string, celebrants: Celebrant[], churchName: string, leaderMap?: Map<string, string[]>) {
        const rows = celebrants
            .map((c) => {
                const groups = leaderMap?.get(c.member_id)?.join(', ');
                return `<tr>
                    <td style="padding:8px;border-bottom:1px solid #eee">${fmtDay(c.on)}</td>
                    <td style="padding:8px;border-bottom:1px solid #eee"><strong>${escapeHtml(c.first_name)} ${escapeHtml(c.last_name)}</strong>${groups ? `<br/><span style="color:#6b7280;font-size:12px">${escapeHtml(groups)}</span>` : ''}</td>
                    <td style="padding:8px;border-bottom:1px solid #eee">${c.kind === 'birthday' ? `🎂 Birthday${c.years ? ` (${c.years})` : ''}` : `💍 Anniversary${c.years ? ` (${c.years} yrs)` : ''}`}</td>
                    <td style="padding:8px;border-bottom:1px solid #eee">${c.phone ? escapeHtml(c.phone) : '—'}</td>
                </tr>`;
            })
            .join('');
        return `<h2 style="margin:0 0 8px">${escapeHtml(title)}</h2><p>${intro}</p>
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">
            <tr style="background:#f3f4f6"><th align="left" style="padding:8px">Day</th><th align="left" style="padding:8px">Name</th><th align="left" style="padding:8px">Celebration</th><th align="left" style="padding:8px">Phone</th></tr>
            ${rows}</table>
            <p style="margin-top:16px">Consider a call, a visit or a mention in service. — ${escapeHtml(churchName)} Church Management</p>`;
    }

    private digestSms(prefix: string, celebrants: Celebrant[]) {
        const names = celebrants.slice(0, 8).map((c) => `${c.first_name} ${c.last_name.charAt(0)}. (${c.kind === 'birthday' ? 'bday' : 'anniv'} ${c.date.slice(3)}/${c.date.slice(0, 2)})`);
        return `${prefix}: ${names.join(', ')}${celebrants.length > 8 ? ` +${celebrants.length - 8} more` : ''}. Details in the app.`;
    }

    async sendDigest(churchId: string, settings: CelebrationSettings, period: 'daily' | 'weekly' | 'monthly', dates: string[], periodKey: string, churchName: string) {
        const celebrants = await this.celebrantsOn(churchId, dates);
        if (!celebrants.length) return { sent: 0, celebrants: 0 };

        const label = period === 'daily' ? "Today's celebrations" : period === 'weekly' ? "This week's celebrations" : "This month's celebrations";
        const leaders = settings.notify_group_leaders ? await getLeadersForMembers(churchId, [...new Set(celebrants.map((c) => c.member_id))]) : [];
        const groupMap = new Map<string, string[]>();
        for (const l of leaders) groupMap.set(l.forMemberId, [...new Set([...(groupMap.get(l.forMemberId) || []), l.groupName])]);

        let sent = 0;
        const kind = `celebration_digest_${period}`;
        const intro = `${celebrants.filter((c) => c.kind === 'birthday').length} birthday(s) and ${celebrants.filter((c) => c.kind === 'anniversary').length} anniversary(ies).`;
        const html = this.digestHtml(label, intro, celebrants, churchName, groupMap);

        // Pastor / admin / chosen users get the full list
        for (const r of await this.digestRecipients(churchId, settings)) {
            for (const channel of settings.digest_channels as MessageChannel[]) {
                const address = channel === 'email' ? r.email : channel === 'sms' ? r.phone : r.userId;
                if (!address) continue;
                if (!(await claimOnce(churchId, kind, churchId, channel, address, periodKey))) continue;
                const [res] = await messaging.multiChannel(churchId, { name: r.name, email: r.email, phone: r.phone, userId: r.userId }, [channel],
                    { subject: `${label} — ${churchName}`, html, text: channel === 'sms' ? this.digestSms(label, celebrants) : `${label}: ${intro}` },
                    { reference: `${kind}-${periodKey}`, churchName, actionUrl: '/members?tab=celebrations', type: 'celebration_digest' });
                await markAutomationResult(churchId, kind, churchId, channel, address, periodKey, !!res?.success, res?.error);
                if (res?.success) sent++;
            }
        }

        // Each group / department leader hears about their own people
        const byLeader = new Map<string, { leader: typeof leaders[number]; celebrants: Celebrant[] }>();
        for (const l of leaders) {
            const key = l.userId || l.email || l.phone || l.memberId || l.name;
            const entry = byLeader.get(key) || { leader: l, celebrants: [] };
            entry.celebrants.push(...celebrants.filter((c) => c.member_id === l.forMemberId && !entry.celebrants.includes(c)));
            byLeader.set(key, entry);
        }
        for (const { leader, celebrants: own } of byLeader.values()) {
            const channels: MessageChannel[] = settings.digest_channels.filter((c) => (c === 'in_app' ? !!leader.userId : true)) as MessageChannel[];
            if (!channels.includes('in_app') && leader.userId) channels.push('in_app');
            for (const channel of channels) {
                const address = channel === 'email' ? leader.email : channel === 'sms' ? leader.phone : leader.userId;
                if (!address) continue;
                if (!(await claimOnce(churchId, `${kind}_leader`, churchId, channel, address, periodKey))) continue;
                const leaderHtml = this.digestHtml(`${label} in your group`, `Hello ${escapeHtml(leader.name.split(' ')[0] || '')}, these members of <strong>${escapeHtml(leader.groupName)}</strong> are celebrating.`, own, churchName, groupMap);
                const [res] = await messaging.multiChannel(churchId, { name: leader.name, email: leader.email, phone: leader.phone, userId: leader.userId }, [channel],
                    { subject: `${label} in ${leader.groupName}`, html: leaderHtml, text: channel === 'sms' ? this.digestSms(`${leader.groupName} celebrations`, own) : `${own.length} member(s) of ${leader.groupName} are celebrating.` },
                    { reference: `${kind}-leader-${periodKey}`, churchName, actionUrl: '/groups', type: 'celebration_digest' });
                await markAutomationResult(churchId, `${kind}_leader`, churchId, channel, address, periodKey, !!res?.success, res?.error);
                if (res?.success) sent++;
            }
        }
        return { sent, celebrants: celebrants.length };
    }

    /** Hourly job entry point: acts once the church's local send hour is reached. */
    async runForChurch(churchId: string) {
        const settings = await this.getSettings(churchId);
        const church = await getChurch(churchId);
        const now = localNow(settings.timezone || church.timezone);
        if (now.hour < settings.send_hour) return;

        const summary: Record<string, any> = {};
        if (settings.auto_birthday_enabled || settings.auto_anniversary_enabled) {
            const todays = await this.celebrantsOn(churchId, [now.date]);
            let greeted = 0;
            for (const c of todays) {
                if (c.kind === 'birthday' && !settings.auto_birthday_enabled) continue;
                if (c.kind === 'anniversary' && !settings.auto_anniversary_enabled) continue;
                const results = await this.sendGreeting(churchId, settings, c, church.name);
                greeted += results.filter((r) => r.success).length;
            }
            summary.greetings = greeted;
        }

        if (settings.digest_enabled) {
            if (settings.digest_daily) summary.daily = await this.sendDigest(churchId, settings, 'daily', [now.date], now.date, church.name);
            if (settings.digest_weekly && now.weekday === 'Mon') {
                summary.weekly = await this.sendDigest(churchId, settings, 'weekly', rangeDates(now.date, 7), `W${now.date}`, church.name);
            }
            if (settings.digest_monthly && now.day === 1) {
                const days = new Date(Date.UTC(now.year, now.month, 0)).getUTCDate();
                summary.monthly = await this.sendDigest(churchId, settings, 'monthly', rangeDates(now.date, days), `M${now.date.slice(0, 7)}`, church.name);
            }
        }
        return summary;
    }

    async runAll() {
        const { rows } = await pool.query(`SELECT id FROM churches WHERE COALESCE(is_active, true) = true AND deleted_at IS NULL`);
        for (const { id } of rows) {
            try {
                await this.runForChurch(id);
            } catch (error) {
                logger.error(`Celebration automation failed for church ${id}`, error);
            }
        }
    }

    /** Admin "send test" — sends the greeting immediately to one member. */
    async sendTest(churchId: string, memberId: string, kind: 'birthday' | 'anniversary', channels?: string[]) {
        const settings = await this.getSettings(churchId);
        const church = await getChurch(churchId);
        const { rows } = await pool.query(
            `SELECT id AS member_id, first_name, last_name, email, phone, TO_CHAR(date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
                    TO_CHAR(wedding_anniversary, 'YYYY-MM-DD') AS wedding_anniversary FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`,
            [memberId, churchId]
        );
        if (!rows[0]) throw new AppError('Member not found', 404);
        const r = rows[0];
        const src = kind === 'birthday' ? r.date_of_birth : r.wedding_anniversary;
        const today = localNow(settings.timezone).date;
        const c: Celebrant = {
            ...r, sms_opt_in: true, email_opt_in: true, whatsapp_opt_in: true, kind, date: today.slice(5), on: today,
            years: src ? Number(today.slice(0, 4)) - Number(String(src).slice(0, 4)) : null,
        };
        const custom = { ...settings, member_channels: (channels?.length ? channels : settings.member_channels) as any };
        return this.sendGreeting(churchId, custom, c, church.name, true);
    }

    async preview(churchId: string, kind: 'birthday' | 'anniversary', overrides?: Partial<CelebrationSettings>) {
        const settings = { ...(await this.getSettings(churchId)), ...(overrides || {}) };
        const church = await getChurch(churchId);
        return this.renderGreeting(settings as CelebrationSettings, { first_name: 'Adaeze', last_name: 'Okafor', kind, years: kind === 'birthday' ? 34 : 10 }, church.name);
    }

    async upcoming(churchId: string, days = 31) {
        const settings = await this.getSettings(churchId);
        const today = localNow(settings.timezone).date;
        const celebrants = await this.celebrantsOn(churchId, rangeDates(today, Math.min(Math.max(days, 1), 366)));
        const { rows: logs } = await pool.query(
            `SELECT entity_id, kind, channel, status, created_at FROM automation_log
             WHERE church_id = $1 AND kind IN ('birthday_greeting', 'anniversary_greeting') AND created_at > NOW() - INTERVAL '400 days'`,
            [churchId]
        );
        return celebrants.map((c) => ({
            memberId: c.member_id,
            name: `${c.first_name} ${c.last_name}`,
            kind: c.kind,
            on: c.on,
            years: c.years,
            phone: c.phone,
            email: c.email,
            greetings: logs.filter((l) => l.entity_id === c.member_id && l.kind === `${c.kind}_greeting` && String(new Date(l.created_at).getUTCFullYear()) === c.on.slice(0, 4))
                .map((l) => ({ channel: l.channel, status: l.status, at: l.created_at })),
        }));
    }

    async history(churchId: string, limit = 100) {
        const { rows } = await pool.query(
            `SELECT l.kind, l.channel, l.status, l.error_message, l.created_at, l.period_key,
                    m.first_name, m.last_name
             FROM automation_log l LEFT JOIN members m ON m.id::text = l.entity_id
             WHERE l.church_id = $1 AND l.kind LIKE ANY (ARRAY['%greeting', 'celebration_digest%'])
             ORDER BY l.created_at DESC LIMIT $2`,
            [churchId, Math.min(limit, 500)]
        );
        return rows;
    }
}

function isLeap(y: number) {
    return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function rangeDates(startIso: string, days: number): string[] {
    const out: string[] = [];
    const d = new Date(`${startIso}T12:00:00Z`);
    for (let i = 0; i < days; i++) {
        out.push(d.toISOString().slice(0, 10));
        d.setUTCDate(d.getUTCDate() + 1);
    }
    return out;
}

function escapeHtml(s: string) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export const celebrationAutomation = new CelebrationAutomationService();
