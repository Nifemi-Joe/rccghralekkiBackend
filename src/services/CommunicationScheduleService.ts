// src/services/CommunicationScheduleService.ts
// Recurring messages: "every Saturday at 9am, until next December, send this
// reminder to the choir by SMS and in-app". A job runs every minute and sends
// whatever is due; each run is recorded once (unique schedule_id + run_at).
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor, isUuid, text } from '@utils/routeHelpers';
import { addDays, dayDiff, daysInMonth, isValidTimeZone, parseDate, partsIn, zonedToUtc } from '@utils/timezone';
import { fillTemplate, messaging, MessageChannel, smsPages } from '@services/MessagingService';
import { churchName, esc } from '@services/Notify';

export type Freq = 'once' | 'daily' | 'weekly' | 'monthly';

export interface Recurrence {
    freq: Freq;
    interval: number;            // every N days / weeks / months
    times: string[];             // ["09:00", "18:30"] local time
    weekdays?: number[];         // weekly: 0 = Sunday … 6 = Saturday
    monthDay?: number;           // monthly: 1–31, or -1 for the last day
    nthWeekday?: { nth: number; weekday: number }; // monthly: "first Sunday" (nth 1–4, or -1 = last)
}

export interface Audience {
    type: 'all_members' | 'workers' | 'staff' | 'groups' | 'fellowships' | 'first_timers' | 'members';
    groupIds?: string[];
    fellowshipIds?: string[];
    memberIds?: string[];
    gender?: 'male' | 'female';
}

const CHANNELS: MessageChannel[] = ['sms', 'email', 'whatsapp', 'in_app'];
const MISSED_GRACE_MS = 6 * 60 * 60 * 1000;
const MAX_RECIPIENTS = 20_000;

const timeOk = (t: string) => /^([01]\d|2[0-3]):[0-5]\d$/.test(t);

function cleanRecurrence(r: any): Recurrence {
    const freq: Freq = ['once', 'daily', 'weekly', 'monthly'].includes(r?.freq) ? r.freq : 'weekly';
    const times = (Array.isArray(r?.times) ? r.times : [r?.time || '09:00']).map(String).filter(timeOk).slice(0, 4);
    if (!times.length) throw new AppError('Choose a time like 09:00', 400);
    const out: Recurrence = { freq, interval: Math.min(12, Math.max(1, Math.floor(Number(r?.interval) || 1))), times: (Array.from(new Set(times)) as string[]).sort() };
    if (freq === 'weekly') {
        const wd = (Array.isArray(r?.weekdays) ? r.weekdays : []).map(Number).filter((n: number) => Number.isInteger(n) && n >= 0 && n <= 6);
        if (!wd.length) throw new AppError('Choose at least one day of the week', 400);
        out.weekdays = Array.from(new Set(wd as number[])).sort();
    }
    if (freq === 'monthly') {
        if (r?.nthWeekday && Number.isInteger(Number(r.nthWeekday.weekday))) {
            const nth = Number(r.nthWeekday.nth);
            if (![1, 2, 3, 4, -1].includes(nth)) throw new AppError('Choose first, second, third, fourth or last', 400);
            out.nthWeekday = { nth, weekday: Math.min(6, Math.max(0, Number(r.nthWeekday.weekday))) };
        } else {
            const md = Number(r?.monthDay);
            if (!(md === -1 || (Number.isInteger(md) && md >= 1 && md <= 31))) throw new AppError('Choose a day of the month (1–31 or last)', 400);
            out.monthDay = md;
        }
    }
    return out;
}

/** Does this calendar day match the rule (ignoring time)? */
function dayMatches(r: Recurrence, start: { year: number; month: number; day: number }, d: { year: number; month: number; day: number; weekday: number }): boolean {
    const diff = dayDiff(start, d);
    if (diff < 0) return false;
    switch (r.freq) {
        case 'once':
            return diff === 0;
        case 'daily':
            return diff % r.interval === 0;
        case 'weekly': {
            if (!r.weekdays?.includes(d.weekday)) return false;
            // Week index counted from the Sunday of the start week
            const startWeekday = new Date(Date.UTC(start.year, start.month - 1, start.day)).getUTCDay();
            const week = Math.floor((diff + startWeekday) / 7);
            return week % r.interval === 0;
        }
        case 'monthly': {
            const months = (d.year - start.year) * 12 + (d.month - start.month);
            if (months < 0 || months % r.interval !== 0) return false;
            const dim = daysInMonth(d.year, d.month);
            if (r.nthWeekday) {
                if (d.weekday !== r.nthWeekday.weekday) return false;
                if (r.nthWeekday.nth === -1) return d.day + 7 > dim;
                return Math.ceil(d.day / 7) === r.nthWeekday.nth;
            }
            const target = r.monthDay === -1 ? dim : Math.min(r.monthDay || 1, dim);
            return d.day === target;
        }
    }
}

/** Next send time strictly after `after`, or null when the schedule has ended. */
export function computeNextRun(
    s: { recurrence: Recurrence; timezone: string; start_date: string | Date; end_date?: string | Date | null; max_runs?: number | null; run_count?: number },
    after: Date
): Date | null {
    if (s.max_runs && (s.run_count || 0) >= s.max_runs) return null;
    const toStr = (v: any) => (v instanceof Date ? `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}` : String(v));
    const start = parseDate(toStr(s.start_date));
    if (!start) return null;
    const end = s.end_date ? parseDate(toStr(s.end_date)) : null;
    const tz = s.timezone;
    const local = partsIn(after, tz);
    let cursor = { year: local.year, month: local.month, day: local.day };
    if (dayDiff(cursor, start) > 0) cursor = start;
    const limitDays = s.recurrence.freq === 'monthly' ? 32 * 12 * s.recurrence.interval + 40 : 370 * Math.max(1, s.recurrence.interval);
    for (let i = 0; i <= limitDays; i++) {
        const d = addDays(cursor.year, cursor.month, cursor.day, i);
        if (end && dayDiff(end, d) > 0) return null;
        if (!dayMatches(s.recurrence, start, d)) continue;
        for (const t of s.recurrence.times) {
            const [hh, mm] = t.split(':').map(Number);
            const at = zonedToUtc(d.year, d.month, d.day, hh, mm, tz);
            if (at.getTime() > after.getTime()) return at;
        }
        if (s.recurrence.freq === 'once') return null;
    }
    return null;
}

class CommunicationScheduleService {
    private async churchTz(churchId: string): Promise<string> {
        const { rows } = await pool.query(`SELECT timezone FROM churches WHERE id = $1`, [churchId]);
        const tz = rows[0]?.timezone;
        return tz && isValidTimeZone(tz) ? tz : 'Africa/Lagos';
    }

    private async clean(a: Actor, body: any, existing?: any) {
        const channels = (Array.isArray(body.channels) ? body.channels : existing?.channels || []).filter((c: string) => CHANNELS.includes(c as MessageChannel));
        if (!channels.length) throw new AppError('Choose at least one channel', 400);
        const message = text(body.message ?? existing?.message, 5000);
        if (!message) throw new AppError('Write the message', 400);
        const name = text(body.name ?? existing?.name, 150) || message.slice(0, 60);
        const subject = text(body.subject ?? existing?.subject, 200);
        if (channels.includes('email') && !subject) throw new AppError('Add an email subject', 400);
        const recurrence = cleanRecurrence(body.recurrence ?? existing?.recurrence);
        const tz = text(body.timezone, 60) || existing?.timezone || (await this.churchTz(a.churchId));
        if (!isValidTimeZone(tz)) throw new AppError('Unknown time zone', 400);
        const startDate = parseDate(String(body.startDate ?? body.start_date ?? existing?.start_date ?? ''))
            || (() => { const p = partsIn(new Date(), tz); return { year: p.year, month: p.month, day: p.day }; })();
        const startStr = `${startDate.year}-${String(startDate.month).padStart(2, '0')}-${String(startDate.day).padStart(2, '0')}`;
        let endStr: string | null = null;
        const endIn = body.endDate ?? body.end_date;
        const months = Number(body.forMonths);
        if (endIn) {
            const e = parseDate(String(endIn));
            if (!e) throw new AppError('End date is not valid', 400);
            if (dayDiff(startDate, e) < 0) throw new AppError('The end date is before the start date', 400);
            endStr = `${e.year}-${String(e.month).padStart(2, '0')}-${String(e.day).padStart(2, '0')}`;
        } else if (months > 0 && months <= 60) {
            const target = new Date(Date.UTC(startDate.year, startDate.month - 1 + months, startDate.day - 1));
            endStr = target.toISOString().slice(0, 10);
        } else if (existing && endIn === undefined && body.forMonths === undefined) {
            endStr = existing.end_date ? String(existing.end_date instanceof Date ? existing.end_date.toISOString().slice(0, 10) : existing.end_date).slice(0, 10) : null;
        }
        const maxRuns = body.maxRuns !== undefined && body.maxRuns !== null && body.maxRuns !== '' ? Math.min(10_000, Math.max(1, Math.floor(Number(body.maxRuns)))) : existing && body.maxRuns === undefined ? existing.max_runs : null;
        const audience = await this.cleanAudience(a.churchId, body.audience ?? existing?.audience);
        return { channels, message, name, subject, recurrence, tz, startStr, endStr, maxRuns, audience };
    }

    private async cleanAudience(churchId: string, raw: any): Promise<Audience> {
        const type = ['all_members', 'workers', 'staff', 'groups', 'fellowships', 'first_timers', 'members'].includes(raw?.type) ? raw.type : 'all_members';
        const out: Audience = { type };
        const ids = (v: any) => (Array.isArray(v) ? v.filter(isUuid).slice(0, 2000) : []);
        if (type === 'groups') {
            out.groupIds = ids(raw.groupIds);
            if (!out.groupIds.length) throw new AppError('Choose at least one group', 400);
        }
        if (type === 'fellowships') {
            out.fellowshipIds = ids(raw.fellowshipIds);
            if (!out.fellowshipIds.length) throw new AppError('Choose at least one house fellowship', 400);
        }
        if (type === 'members') {
            out.memberIds = ids(raw.memberIds);
            if (!out.memberIds.length) throw new AppError('Choose at least one member', 400);
        }
        if (raw?.gender === 'male' || raw?.gender === 'female') out.gender = raw.gender;
        return out;
    }

    /** Who the schedule would send to right now. */
    async recipients(churchId: string, aud: Audience): Promise<Array<{ memberId?: string; userId?: string | null; name: string; firstName: string; phone?: string | null; email?: string | null }>> {
        const g = aud.gender ? ` AND LOWER(m.gender) = '${aud.gender}'` : '';
        const memberSelect = `SELECT m.id AS member_id, COALESCE(m.user_id, (SELECT u.id FROM users u WHERE u.member_id = m.id AND u.deleted_at IS NULL LIMIT 1)) AS user_id,
                                     m.first_name, m.last_name, m.phone, m.email FROM members m`;
        let sql: string;
        const params: any[] = [churchId];
        switch (aud.type) {
            case 'workers':
                sql = `${memberSelect} WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.is_worker,false) = true${g}`;
                break;
            case 'groups':
                params.push(aud.groupIds);
                sql = `${memberSelect} WHERE m.church_id = $1 AND m.deleted_at IS NULL${g}
                         AND m.id IN (SELECT gm.member_id FROM group_members gm JOIN groups gr ON gr.id = gm.group_id
                                       WHERE gr.church_id = $1 AND gm.group_id = ANY($2::uuid[]) AND COALESCE(gm.status,'active') = 'active')`;
                break;
            case 'fellowships':
                params.push(aud.fellowshipIds);
                sql = `${memberSelect} WHERE m.church_id = $1 AND m.deleted_at IS NULL${g}
                         AND m.id IN (SELECT fm.member_id FROM fellowship_members fm WHERE fm.church_id = $1 AND fm.fellowship_id = ANY($2::uuid[]) AND fm.status = 'approved')`;
                break;
            case 'members':
                params.push(aud.memberIds);
                sql = `${memberSelect} WHERE m.church_id = $1 AND m.deleted_at IS NULL AND m.id = ANY($2::uuid[])${g}`;
                break;
            case 'staff': {
                const { rows } = await pool.query(
                    `SELECT u.id AS user_id, u.member_id, u.first_name, u.last_name, u.phone, u.email FROM users u
                      WHERE u.church_id = $1 AND u.deleted_at IS NULL AND u.status = 'active' AND u.role <> 'member' LIMIT ${MAX_RECIPIENTS}`,
                    [churchId]
                );
                return rows.map((r) => ({ memberId: r.member_id || undefined, userId: r.user_id, name: `${r.first_name} ${r.last_name}`.trim(), firstName: r.first_name, phone: r.phone, email: r.email }));
            }
            case 'first_timers': {
                const { rows } = await pool.query(
                    `SELECT ft.first_name, ft.last_name, ft.phone, ft.email FROM first_timers ft
                      WHERE ft.church_id = $1 AND COALESCE(ft.status,'new') <> 'converted' LIMIT ${MAX_RECIPIENTS}`,
                    [churchId]
                ).catch(() => ({ rows: [] as any[] }));
                return rows.map((r) => ({ name: `${r.first_name} ${r.last_name}`.trim(), firstName: r.first_name, phone: r.phone, email: r.email }));
            }
            default:
                sql = `${memberSelect} WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.status,'active') = 'active'${g}`;
        }
        const { rows } = await pool.query(`${sql} LIMIT ${MAX_RECIPIENTS}`, params);
        return rows.map((r) => ({ memberId: r.member_id, userId: r.user_id, name: `${r.first_name} ${r.last_name}`.trim(), firstName: r.first_name, phone: r.phone, email: r.email }));
    }

    async preview(a: Actor, body: any) {
        const c = await this.clean(a, body);
        const people = await this.recipients(a.churchId, c.audience);
        const runs: string[] = [];
        let cursor = new Date();
        const sim = { recurrence: c.recurrence, timezone: c.tz, start_date: c.startStr, end_date: c.endStr, max_runs: c.maxRuns, run_count: 0 };
        for (let i = 0; i < 400; i++) {
            const n = computeNextRun({ ...sim, run_count: i }, cursor);
            if (!n) break;
            runs.push(n.toISOString());
            cursor = n;
        }
        const pages = smsPages(c.message);
        const withPhone = people.filter((p) => p.phone).length;
        const withEmail = people.filter((p) => p.email).length;
        const withLogin = people.filter((p) => p.userId).length;
        return {
            recipients: people.length,
            reachable: { sms: withPhone, whatsapp: withPhone, email: withEmail, in_app: withLogin },
            unitsPerRun: { sms: c.channels.includes('sms') ? withPhone * pages : 0, whatsapp: c.channels.includes('whatsapp') ? withPhone : 0 },
            smsPagesPerMessage: pages,
            totalRuns: runs.length >= 400 ? null : runs.length,
            nextRuns: runs.slice(0, 8),
            endsOn: c.endStr,
            timeZone: c.tz,
            sample: people.slice(0, 5).map((p) => p.name),
        };
    }

    async create(a: Actor, body: any) {
        const c = await this.clean(a, body);
        const next = computeNextRun({ recurrence: c.recurrence, timezone: c.tz, start_date: c.startStr, end_date: c.endStr, max_runs: c.maxRuns, run_count: 0 }, new Date());
        if (!next) throw new AppError('This schedule has no future send times — check the dates', 400);
        const { rows } = await pool.query(
            `INSERT INTO communication_schedules (church_id, created_by, name, channels, subject, message, audience, recurrence, timezone, start_date, end_date, max_runs, next_run_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
            [a.churchId, a.id, c.name, c.channels, c.subject, c.message, JSON.stringify(c.audience), JSON.stringify(c.recurrence), c.tz, c.startStr, c.endStr, c.maxRuns, next]
        );
        return rows[0];
    }

    async update(a: Actor, id: string, body: any) {
        const existing = await this.get(a.churchId, id);
        if (['completed', 'cancelled'].includes(existing.status) && body.status !== 'active') throw new AppError('This schedule has finished; create a new one', 400);
        const c = await this.clean(a, body, existing);
        const next = computeNextRun({ recurrence: c.recurrence, timezone: c.tz, start_date: c.startStr, end_date: c.endStr, max_runs: c.maxRuns, run_count: existing.run_count }, new Date());
        const { rows } = await pool.query(
            `UPDATE communication_schedules SET name=$3, channels=$4, subject=$5, message=$6, audience=$7, recurrence=$8, timezone=$9, start_date=$10, end_date=$11,
                    max_runs=$12, next_run_at=$13, status = CASE WHEN $13::timestamptz IS NULL THEN 'completed' ELSE status END, updated_at=NOW()
              WHERE id=$1 AND church_id=$2 RETURNING *`,
            [id, a.churchId, c.name, c.channels, c.subject, c.message, JSON.stringify(c.audience), JSON.stringify(c.recurrence), c.tz, c.startStr, c.endStr, c.maxRuns, next]
        );
        return rows[0];
    }

    async setStatus(a: Actor, id: string, status: 'active' | 'paused' | 'cancelled') {
        const s = await this.get(a.churchId, id);
        if (status === 'active') {
            const next = computeNextRun({ ...s, recurrence: s.recurrence }, new Date());
            if (!next) throw new AppError('No future send times left on this schedule', 400);
            await pool.query(`UPDATE communication_schedules SET status='active', next_run_at=$3, updated_at=NOW() WHERE id=$1 AND church_id=$2`, [id, a.churchId, next]);
        } else {
            await pool.query(`UPDATE communication_schedules SET status=$3, updated_at=NOW() WHERE id=$1 AND church_id=$2`, [id, a.churchId, status]);
        }
        return this.get(a.churchId, id);
    }

    async remove(a: Actor, id: string) {
        await this.get(a.churchId, id);
        await pool.query(`DELETE FROM communication_schedules WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        return { deleted: true };
    }

    async get(churchId: string, id: string) {
        const { rows } = await pool.query(
            `SELECT s.*, u.first_name || ' ' || u.last_name AS created_by_name FROM communication_schedules s
               LEFT JOIN users u ON u.id = s.created_by WHERE s.id = $1 AND s.church_id = $2`,
            [id, churchId]
        );
        if (!rows[0]) throw new AppError('Schedule not found', 404);
        return rows[0];
    }

    async list(churchId: string) {
        const { rows } = await pool.query(
            `SELECT s.*, u.first_name || ' ' || u.last_name AS created_by_name FROM communication_schedules s
               LEFT JOIN users u ON u.id = s.created_by WHERE s.church_id = $1
              ORDER BY CASE s.status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, s.next_run_at NULLS LAST, s.created_at DESC LIMIT 500`,
            [churchId]
        );
        return rows;
    }

    async runs(churchId: string, id: string) {
        const { rows } = await pool.query(
            `SELECT * FROM communication_schedule_runs WHERE schedule_id = $1 AND church_id = $2 ORDER BY run_at DESC LIMIT 100`,
            [id, churchId]
        );
        return rows;
    }

    /** Send one occurrence now (does not move the schedule). */
    async sendNow(a: Actor, id: string) {
        const s = await this.get(a.churchId, id);
        return this.deliver(s, new Date(), true);
    }

    /** Called by the job every minute. */
    async runDue(): Promise<number> {
        let processed = 0;
        for (let i = 0; i < 20; i++) {
            const client = await pool.connect();
            let s: any;
            let runAt: Date;
            try {
                await client.query('BEGIN');
                const { rows } = await client.query(
                    `SELECT * FROM communication_schedules WHERE status = 'active' AND next_run_at <= NOW()
                      ORDER BY next_run_at LIMIT 1 FOR UPDATE SKIP LOCKED`
                );
                s = rows[0];
                if (!s) {
                    await client.query('COMMIT');
                    break;
                }
                runAt = new Date(s.next_run_at);
                const next = computeNextRun({ ...s, run_count: s.run_count + 1 }, new Date(Math.max(runAt.getTime(), Date.now())));
                await client.query(
                    `UPDATE communication_schedules SET next_run_at = $2, last_run_at = $3, run_count = run_count + 1,
                            status = CASE WHEN $2::timestamptz IS NULL THEN 'completed' ELSE status END, updated_at = NOW()
                      WHERE id = $1`,
                    [s.id, next, runAt]
                );
                await client.query('COMMIT');
            } catch (e) {
                await client.query('ROLLBACK').catch(() => undefined);
                client.release();
                logger.error('schedule claim failed', e);
                break;
            }
            client.release();
            processed++;
            if (Date.now() - runAt!.getTime() > MISSED_GRACE_MS) {
                await pool.query(
                    `INSERT INTO communication_schedule_runs (schedule_id, church_id, run_at, error) VALUES ($1,$2,$3,'Missed: the server was not running at the scheduled time') ON CONFLICT DO NOTHING`,
                    [s.id, s.church_id, runAt!]
                );
                continue;
            }
            await this.deliver(s, runAt!, false).catch((e) => logger.error(`schedule ${s.id} delivery failed`, e));
        }
        return processed;
    }

    private async deliver(s: any, runAt: Date, manual: boolean) {
        const ins = await pool.query(
            `INSERT INTO communication_schedule_runs (schedule_id, church_id, run_at) VALUES ($1,$2,$3) ON CONFLICT (schedule_id, run_at) DO NOTHING RETURNING id`,
            [s.id, s.church_id, manual ? new Date() : runAt]
        );
        if (!ins.rowCount) return { skipped: true };
        const runId = ins.rows[0].id;
        const people = await this.recipients(s.church_id, s.audience);
        const name = await churchName(s.church_id);
        let sent = 0, failed = 0, skipped = 0;
        const stamp = runAt.toISOString().slice(0, 16).replace(/[-:T]/g, '');
        for (const p of people) {
            const vars = { first_name: p.firstName, firstname: p.firstName, name: p.name, church: name, church_name: name };
            const body = fillTemplate(s.message, vars);
            const subject = fillTemplate(s.subject || s.name, vars);
            const html = body.split(/\n{2,}/).map((para: string) => `<p>${esc(para).replace(/\n/g, '<br>')}</p>`).join('');
            const results = await messaging.multiChannel(
                s.church_id,
                { name: p.name, phone: p.phone, email: p.email, userId: p.userId, memberId: p.memberId },
                s.channels,
                { subject, html, text: body },
                { reference: `sched-${s.id.slice(0, 8)}-${stamp}-${(p.memberId || p.phone || p.email || '').slice(-12)}`, churchName: name, userId: s.created_by, type: 'scheduled_message', actionUrl: '/notifications' }
            ).catch((e) => [{ success: false, error: e.message } as any]);
            if (!results.length) skipped++;
            else if (results.some((r: any) => r.success)) sent++;
            else if (results.every((r: any) => /opted out/i.test(r.error || ''))) skipped++;
            else failed++;
        }
        const summary = { recipients: people.length, sent, failed, skipped, at: new Date().toISOString(), manual };
        await pool.query(`UPDATE communication_schedule_runs SET recipients=$2, sent=$3, failed=$4, skipped=$5 WHERE id=$1`, [runId, people.length, sent, failed, skipped]);
        await pool.query(`UPDATE communication_schedules SET last_result = $2 WHERE id = $1`, [s.id, JSON.stringify(summary)]);
        return summary;
    }
}

export const communicationSchedules = new CommunicationScheduleService();
