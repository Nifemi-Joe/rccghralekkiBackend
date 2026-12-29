// src/services/AnalyticsService.ts
// Attendance intelligence, dashboard metrics, weekly highlights and live counts.
//
// Headcount for a service = the highest of: check-in rows, the instance's
// recorded total, and the service report's headcount — so churches that count
// manually and churches that scan QR codes both get accurate numbers.
import { pool } from '@config/database';
import logger from '@config/logger';

const q = async <T = any>(sql: string, params: any[] = []): Promise<T[]> => (await pool.query(sql, params)).rows as T[];
const num = (v: any): number => {
    const n = typeof v === 'number' ? v : parseFloat(v);
    return Number.isFinite(n) ? n : 0;
};
const round = (v: number, d = 1) => Math.round(v * 10 ** d) / 10 ** d;
const pct = (current: number, previous: number): number => {
    if (!previous) return current > 0 ? 100 : 0;
    return round(((current - previous) / previous) * 100, 1);
};
const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
const iso = (d: Date) => d.toISOString().slice(0, 10);
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const SERVICE_FACTORS: Array<{ key: string; label: string; negative?: boolean }> = [
    { key: 'food_provided', label: 'Food / refreshments provided' },
    { key: 'guest_minister', label: 'Guest minister' },
    { key: 'special_program', label: 'Special programme (thanksgiving, crusade, concert…)' },
    { key: 'publicity', label: 'Publicity / invitation drive' },
    { key: 'outreach_before', label: 'Outreach / evangelism in the week before' },
    { key: 'transport_provided', label: 'Transport provided' },
    { key: 'giveaways', label: 'Gifts or giveaways' },
    { key: 'online_stream', label: 'Live-streamed online' },
    { key: 'holiday', label: 'Public holiday weekend', negative: true },
    { key: 'bad_weather', label: 'Heavy rain / bad weather', negative: true },
    { key: 'fuel_scarcity', label: 'Fuel scarcity / transport strike', negative: true },
];

/** Members counted as workers: flagged individually, or in a department/unit group type. */
const WORKERS_CTE = `
    workers AS (
        SELECT m.id AS member_id
        FROM members m
        WHERE m.church_id = $1 AND m.deleted_at IS NULL
          AND (
            COALESCE(m.is_worker, false)
            OR EXISTS (
                SELECT 1 FROM group_members gm
                JOIN groups g ON g.id = gm.group_id
                LEFT JOIN group_types gt ON gt.id = g.group_type_id
                WHERE gm.member_id = m.id AND g.deleted_at IS NULL
                  AND COALESCE(gm.approval_status, 'approved') = 'approved'
                  AND (gt.name ILIKE ANY (ARRAY['%department%', '%unit%', '%worker%', '%workforce%'])
                       OR g.name ILIKE ANY (ARRAY['%department%', '%workforce%', '%usher%', '%choir%', '%protocol%', '%technical%', '%media%', '%sanctuary%']))
            )
          )
    )`;

export interface ServiceRow {
    instanceId: string;
    eventId: string;
    eventName: string;
    eventType: string;
    date: string;
    weekday: number;
    month: number;
    year: number;
    capacity: number | null;
    factors: Record<string, any>;
    checkins: number;
    members: number;
    firstTimers: number;
    guests: number;
    workers: number;
    headcount: number;
    men: number;
    women: number;
    children: number;
    preacher: string | null;
    offering: number;
}

export class AnalyticsService {
    // ======================================================================
    // Service-level data
    // ======================================================================
    async getServices(churchId: string, startDate: string, endDate: string, eventType?: string, eventId?: string): Promise<ServiceRow[]> {
        const rows = await q(
            `WITH ${WORKERS_CTE},
             inst AS (
                SELECT ei.id, ei.event_id, TO_CHAR(ei.instance_date, 'YYYY-MM-DD') AS instance_date, e.name AS event_name, e.event_type, e.capacity,
                       COALESCE(ei.service_factors, '{}'::jsonb) AS factors,
                       COALESCE(ei.total_attendance, 0) AS recorded_total
                FROM event_instances ei
                JOIN events e ON e.id = ei.event_id
                WHERE ei.church_id = $1
                  AND ei.instance_date BETWEEN $2::date AND LEAST($3::date, CURRENT_DATE)
                  AND COALESCE(ei.status, 'scheduled') <> 'cancelled'
                  AND e.deleted_at IS NULL
                  AND ($4::text IS NULL OR e.event_type = $4)
                  AND ($5::uuid IS NULL OR e.id = $5)
             ),
             att AS (
                SELECT a.event_instance_id,
                       COUNT(*) AS checkins,
                       COUNT(DISTINCT a.member_id) FILTER (WHERE a.member_id IS NOT NULL AND NOT COALESCE(a.is_first_time, false)) AS members,
                       COUNT(*) FILTER (WHERE COALESCE(a.is_first_time, false)) AS first_timers,
                       COUNT(*) FILTER (WHERE a.member_id IS NULL AND NOT COALESCE(a.is_first_time, false)) AS guests,
                       COUNT(DISTINCT a.member_id) FILTER (WHERE w.member_id IS NOT NULL) AS workers
                FROM attendance a
                LEFT JOIN workers w ON w.member_id = a.member_id
                WHERE a.event_instance_id IN (SELECT id FROM inst)
                GROUP BY a.event_instance_id
             ),
             sr AS (
                SELECT event_instance_id,
                       MAX(total_attendance) AS total, MAX(first_timers) AS first_timers,
                       MAX(attendance_men) AS men, MAX(attendance_women) AS women, MAX(attendance_children) AS children,
                       MAX(preacher) AS preacher, MAX(total_income) AS income
                FROM service_reports
                WHERE church_id = $1 AND event_instance_id IN (SELECT id FROM inst)
                GROUP BY event_instance_id
             )
             SELECT inst.*, COALESCE(att.checkins, 0) AS checkins, COALESCE(att.members, 0) AS members,
                    GREATEST(COALESCE(att.first_timers, 0), COALESCE(sr.first_timers, 0)) AS first_timers,
                    COALESCE(att.guests, 0) AS guests, COALESCE(att.workers, 0) AS workers,
                    GREATEST(COALESCE(att.checkins, 0), inst.recorded_total, COALESCE(sr.total, 0)) AS headcount,
                    COALESCE(sr.men, 0) AS men, COALESCE(sr.women, 0) AS women, COALESCE(sr.children, 0) AS children,
                    sr.preacher, COALESCE(sr.income, 0) AS income
             FROM inst
             LEFT JOIN att ON att.event_instance_id = inst.id
             LEFT JOIN sr ON sr.event_instance_id = inst.id
             ORDER BY inst.instance_date`,
            [churchId, startDate, endDate, eventType || null, eventId || null]
        );

        return rows.map((r) => {
            // instance_date is a YYYY-MM-DD string (avoids DST shifts); parse as UTC noon
            const d = new Date(`${r.instance_date}T12:00:00Z`);
            const factors = typeof r.factors === 'string' ? JSON.parse(r.factors) : r.factors || {};
            return {
                instanceId: r.id,
                eventId: r.event_id,
                eventName: r.event_name,
                eventType: r.event_type,
                date: iso(d),
                weekday: d.getUTCDay(),
                month: d.getUTCMonth(),
                year: d.getUTCFullYear(),
                capacity: r.capacity ? num(r.capacity) : null,
                factors,
                checkins: num(r.checkins),
                members: num(r.members),
                firstTimers: num(r.first_timers),
                guests: num(r.guests),
                workers: num(r.workers),
                headcount: num(r.headcount),
                men: num(r.men),
                women: num(r.women),
                children: num(r.children),
                preacher: r.preacher || factors.guest_minister_name || null,
                offering: num(r.income),
            };
        });
    }

    // ======================================================================
    // Attendance intelligence
    // ======================================================================
    async getAttendanceInsights(churchId: string, opts: { months?: number; startDate?: string; endDate?: string; eventType?: string; eventId?: string } = {}) {
        const end = opts.endDate ? new Date(opts.endDate) : new Date();
        const start = opts.startDate ? new Date(opts.startDate) : new Date(Date.UTC(end.getUTCFullYear(), end.getUTCMonth() - ((opts.months || 12) - 1), 1));
        const startDate = iso(start);
        const endDate = iso(end);

        const services = (await this.getServices(churchId, startDate, endDate, opts.eventType, opts.eventId)).filter((s) => s.headcount > 0);

        const [ftMonthly, memberMonthly, retention, lapsed, totals] = await Promise.all([
            q(`SELECT TO_CHAR(DATE_TRUNC('month', first_visit_date), 'YYYY-MM-01') AS m, COUNT(*)::int AS c,
                      COUNT(*) FILTER (WHERE status = 'converted')::int AS converted,
                      COUNT(*) FILTER (WHERE COALESCE(visit_count, 1) > 1)::int AS returned
               FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date BETWEEN $2 AND $3
               GROUP BY 1 ORDER BY 1`, [churchId, startDate, endDate]).catch(() => []),
            q(`SELECT TO_CHAR(DATE_TRUNC('month', created_at), 'YYYY-MM-01') AS m, COUNT(*)::int AS c
               FROM members WHERE church_id = $1 AND deleted_at IS NULL AND created_at BETWEEN $2 AND ($3::date + 1)
               GROUP BY 1 ORDER BY 1`, [churchId, startDate, endDate]),
            q(`SELECT COUNT(*)::int AS total,
                      COUNT(*) FILTER (WHERE COALESCE(visit_count, 1) > 1 OR status IN ('regular_visitor', 'converted'))::int AS returned,
                      COUNT(*) FILTER (WHERE status = 'converted')::int AS converted
               FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date BETWEEN $2 AND $3`,
              [churchId, startDate, endDate]).catch(() => [{ total: 0, returned: 0, converted: 0 }]),
            q(`SELECT COUNT(*)::int AS c FROM members m
               WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.status, 'active') = 'active'
                 AND EXISTS (SELECT 1 FROM attendance a WHERE a.member_id = m.id AND a.checkin_time > NOW() - INTERVAL '120 days')
                 AND NOT EXISTS (SELECT 1 FROM attendance a WHERE a.member_id = m.id AND a.checkin_time > NOW() - INTERVAL '28 days')`,
              [churchId]),
            q(`SELECT COUNT(*)::int AS members,
                      COUNT(*) FILTER (WHERE COALESCE(is_worker, false))::int AS flagged_workers
               FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active'`, [churchId]),
        ]);

        // ---- Series --------------------------------------------------------
        const weekKey = (date: string) => {
            const d = new Date(`${date}T12:00:00Z`);
            const diff = (d.getUTCDay() + 6) % 7; // Monday start
            d.setUTCDate(d.getUTCDate() - diff);
            return iso(d);
        };
        const groupBy = <K extends string | number>(xs: ServiceRow[], key: (s: ServiceRow) => K) => {
            const out = new Map<K, ServiceRow[]>();
            for (const s of xs) {
                const k = key(s);
                out.set(k, [...(out.get(k) || []), s]);
            }
            return out;
        };
        const summarise = (xs: ServiceRow[]) => ({
            services: xs.length,
            headcount: xs.reduce((a, s) => a + s.headcount, 0),
            avgHeadcount: round(avg(xs.map((s) => s.headcount)), 0),
            members: xs.reduce((a, s) => a + s.members, 0),
            avgMembers: round(avg(xs.map((s) => s.members)), 0),
            firstTimers: xs.reduce((a, s) => a + s.firstTimers, 0),
            avgFirstTimers: round(avg(xs.map((s) => s.firstTimers)), 1),
            workers: xs.reduce((a, s) => a + s.workers, 0),
            avgWorkers: round(avg(xs.map((s) => s.workers)), 0),
        });

        const weekly = [...groupBy(services, (s) => weekKey(s.date)).entries()]
            .sort(([a], [b]) => (a < b ? -1 : 1))
            .map(([week, xs]) => ({ period: week, label: new Date(`${week}T12:00:00Z`).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', timeZone: 'UTC' }), ...summarise(xs) }));

        const ftByMonth = new Map(ftMonthly.map((r: any) => [String(r.m).slice(0, 7), r]));
        const memByMonth = new Map(memberMonthly.map((r: any) => [String(r.m).slice(0, 7), num(r.c)]));
        const monthly: any[] = [];
        for (let d = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth(), 1)); d <= end; d.setUTCMonth(d.getUTCMonth() + 1)) {
            const key = iso(d).slice(0, 7);
            const xs = services.filter((s) => s.date.startsWith(key));
            const ft: any = ftByMonth.get(key);
            const s = summarise(xs);
            monthly.push({
                period: key,
                label: `${MONTHS[d.getUTCMonth()]} ${String(d.getUTCFullYear()).slice(2)}`,
                ...s,
                // first-timer registrations are more complete than per-service flags
                firstTimers: Math.max(s.firstTimers, num(ft?.c)),
                firstTimersConverted: num(ft?.converted),
                newMembers: memByMonth.get(key) || 0,
            });
        }

        const byWeekday = WEEKDAYS.map((label, i) => ({ weekday: i, label, ...summarise(services.filter((s) => s.weekday === i)) })).filter((w) => w.services > 0);
        const byMonthOfYear = MONTHS.map((label, i) => ({ month: i + 1, label, ...summarise(services.filter((s) => s.month === i)) })).filter((m) => m.services > 0);
        const byEvent = [...groupBy(services, (s) => s.eventId).values()]
            .map((xs) => ({ eventId: xs[0].eventId, name: xs[0].eventName, eventType: xs[0].eventType, capacity: xs[0].capacity, ...summarise(xs), peak: Math.max(...xs.map((s) => s.headcount)) }))
            .sort((a, b) => b.avgHeadcount - a.avgHeadcount);

        // ---- Factor impact (food, guest minister, …) ----------------------
        // Compare like with like: only within the same event so a Sunday service
        // with food is compared against Sunday services without it.
        const factors = SERVICE_FACTORS.map((f) => {
            const deltas: number[] = [];
            const ftDeltas: number[] = [];
            let withCount = 0;
            let withoutCount = 0;
            const withAll: number[] = [];
            const withoutAll: number[] = [];
            for (const xs of groupBy(services, (s) => s.eventId).values()) {
                const w = xs.filter((s) => s.factors?.[f.key] === true || s.factors?.[f.key] === 'true');
                const wo = xs.filter((s) => !(s.factors?.[f.key] === true || s.factors?.[f.key] === 'true'));
                withCount += w.length;
                withoutCount += wo.length;
                withAll.push(...w.map((s) => s.headcount));
                withoutAll.push(...wo.map((s) => s.headcount));
                if (w.length && wo.length) {
                    const base = avg(wo.map((s) => s.headcount));
                    if (base > 0) deltas.push((avg(w.map((s) => s.headcount)) - base) / base);
                    const ftBase = avg(wo.map((s) => s.firstTimers));
                    ftDeltas.push(avg(w.map((s) => s.firstTimers)) - ftBase);
                }
            }
            return {
                key: f.key,
                label: f.label,
                negative: !!f.negative,
                servicesWith: withCount,
                servicesWithout: withoutCount,
                avgWith: round(avg(withAll), 0),
                avgWithout: round(avg(withoutAll), 0),
                upliftPercent: deltas.length ? round(avg(deltas) * 100, 1) : null,
                firstTimerUplift: ftDeltas.length ? round(avg(ftDeltas), 1) : null,
                confidence: withCount >= 4 && withoutCount >= 4 ? 'good' : withCount >= 2 && withoutCount >= 2 ? 'low' : 'insufficient',
            };
        });

        // ---- Summary -------------------------------------------------------
        const overall = summarise(services);
        const recent = services.slice(-4);
        const prior = services.slice(-8, -4);
        const peak = services.reduce<ServiceRow | null>((best, s) => (!best || s.headcount > best.headcount ? s : best), null);
        const low = services.reduce<ServiceRow | null>((worst, s) => (!worst || s.headcount < worst.headcount ? s : worst), null);
        const ret = retention[0] || { total: 0, returned: 0, converted: 0 };
        const workerRatio = overall.headcount ? round((overall.workers / overall.headcount) * 100, 1) : 0;
        const withFactors = services.filter((s) => Object.values(s.factors || {}).some((v) => v === true || v === 'true')).length;

        const summary = {
            period: { startDate, endDate },
            ...overall,
            recentAvg: round(avg(recent.map((s) => s.headcount)), 0),
            priorAvg: round(avg(prior.map((s) => s.headcount)), 0),
            trendPercent: prior.length ? pct(avg(recent.map((s) => s.headcount)), avg(prior.map((s) => s.headcount))) : 0,
            peakService: peak ? { date: peak.date, name: peak.eventName, headcount: peak.headcount, factors: this.activeFactors(peak) } : null,
            lowestService: low ? { date: low.date, name: low.eventName, headcount: low.headcount, factors: this.activeFactors(low) } : null,
            workerRatio,
            firstTimerRetention: {
                firstTimers: num(ret.total),
                returned: num(ret.returned),
                converted: num(ret.converted),
                returnRate: num(ret.total) ? round((num(ret.returned) / num(ret.total)) * 100, 1) : 0,
                conversionRate: num(ret.total) ? round((num(ret.converted) / num(ret.total)) * 100, 1) : 0,
            },
            lapsedRegulars: num(lapsed[0]?.c),
            activeMembers: num(totals[0]?.members),
            servicesWithFactorsLogged: withFactors,
            genderSplit: {
                men: services.reduce((a, s) => a + s.men, 0),
                women: services.reduce((a, s) => a + s.women, 0),
                children: services.reduce((a, s) => a + s.children, 0),
            },
        };

        const { insights, suggestions } = this.buildNarrative({ summary, monthly, byWeekday, byMonthOfYear, byEvent, factors, services });

        return {
            summary,
            weekly,
            monthly,
            byWeekday,
            byMonthOfYear,
            byEvent,
            factors,
            factorDefinitions: SERVICE_FACTORS,
            recentServices: services.slice(-12).reverse().map((s) => ({ ...s, activeFactors: this.activeFactors(s) })),
            insights,
            suggestions,
            generatedAt: new Date().toISOString(),
        };
    }

    private activeFactors(s: ServiceRow): string[] {
        return SERVICE_FACTORS.filter((f) => s.factors?.[f.key] === true || s.factors?.[f.key] === 'true').map((f) =>
            f.key === 'guest_minister' && s.factors?.guest_minister_name ? `Guest minister: ${s.factors.guest_minister_name}` : f.label
        );
    }

    private buildNarrative(d: any) {
        const insights: Array<{ type: 'positive' | 'warning' | 'info'; title: string; detail: string }> = [];
        const suggestions: Array<{ priority: 'high' | 'medium' | 'low'; title: string; detail: string }> = [];
        const s = d.summary;

        if (s.services === 0) {
            insights.push({ type: 'info', title: 'No attendance recorded yet', detail: 'Check people in at services (QR, manual registration) or submit a service report with the headcount to unlock trends.' });
            suggestions.push({ priority: 'high', title: 'Start recording attendance', detail: 'Use Manual Registration at the door or share the QR check-in link. Even a headcount on the service report is enough to begin.' });
            return { insights, suggestions };
        }

        if (s.priorAvg > 0) {
            if (s.trendPercent >= 5) insights.push({ type: 'positive', title: `Attendance up ${s.trendPercent}%`, detail: `The last 4 services averaged ${s.recentAvg} people versus ${s.priorAvg} in the 4 before.` });
            else if (s.trendPercent <= -5) {
                insights.push({ type: 'warning', title: `Attendance down ${Math.abs(s.trendPercent)}%`, detail: `The last 4 services averaged ${s.recentAvg} versus ${s.priorAvg} previously.` });
                suggestions.push({ priority: 'high', title: 'Investigate the dip', detail: 'Review the attendance flags list for regulars who stopped coming, and ask group leaders to call their members this week.' });
            } else insights.push({ type: 'info', title: 'Attendance is steady', detail: `Recent services average ${s.recentAvg} people (${s.trendPercent >= 0 ? '+' : ''}${s.trendPercent}%).` });
        }

        if (d.byWeekday.length > 1) {
            const best = [...d.byWeekday].sort((a: any, b: any) => b.avgHeadcount - a.avgHeadcount)[0];
            insights.push({ type: 'info', title: `${best.label} draws the most people`, detail: `${best.label} gatherings average ${best.avgHeadcount} attendees across ${best.services} service(s).` });
        }

        if (d.byMonthOfYear.length >= 3) {
            const sorted = [...d.byMonthOfYear].sort((a: any, b: any) => b.avgHeadcount - a.avgHeadcount);
            const top = sorted[0];
            const bottom = sorted[sorted.length - 1];
            insights.push({ type: 'info', title: `${top.label} is your strongest month`, detail: `Average of ${top.avgHeadcount} per service; ${bottom.label} is the weakest at ${bottom.avgHeadcount}.` });
            if (bottom.avgHeadcount < top.avgHeadcount * 0.8) {
                suggestions.push({ priority: 'medium', title: `Plan ahead for ${bottom.label}`, detail: `Attendance typically drops in ${bottom.label}. Schedule an outreach, special programme or guest minister for that month.` });
            }
            const ftTop = [...d.byMonthOfYear].sort((a: any, b: any) => b.avgFirstTimers - a.avgFirstTimers)[0];
            if (ftTop.avgFirstTimers > 0) insights.push({ type: 'info', title: `Most first timers come in ${ftTop.label}`, detail: `${ftTop.avgFirstTimers} first timers per service on average. Make sure the follow-up team is fully staffed then.` });
            const wTop = [...d.byMonthOfYear].sort((a: any, b: any) => b.avgWorkers - a.avgWorkers)[0];
            if (wTop.avgWorkers > 0) insights.push({ type: 'info', title: `Worker turnout peaks in ${wTop.label}`, detail: `${wTop.avgWorkers} workers per service on average.` });
        }

        const strong = d.factors.filter((f: any) => f.upliftPercent !== null && f.confidence !== 'insufficient');
        for (const f of strong.sort((a: any, b: any) => Math.abs(b.upliftPercent) - Math.abs(a.upliftPercent)).slice(0, 4)) {
            const up = f.upliftPercent > 0;
            insights.push({
                type: up ? 'positive' : 'warning',
                title: `${f.label}: ${up ? '+' : ''}${f.upliftPercent}% attendance`,
                detail: `Services with this averaged ${f.avgWith} vs ${f.avgWithout} without (${f.servicesWith} vs ${f.servicesWithout} services${f.confidence === 'low' ? ', limited data' : ''}).${f.firstTimerUplift ? ` First timers ${f.firstTimerUplift > 0 ? '+' : ''}${f.firstTimerUplift} per service.` : ''}`,
            });
            if (up && !f.negative && f.upliftPercent >= 10) {
                suggestions.push({ priority: 'medium', title: `Repeat what works: ${f.label.toLowerCase()}`, detail: `It has lifted attendance by about ${f.upliftPercent}%. Consider doing it on a regular rhythm (e.g. monthly) and before low months.` });
            }
            if (f.negative && f.upliftPercent <= -10) {
                suggestions.push({ priority: 'low', title: `Mitigate: ${f.label.toLowerCase()}`, detail: 'Announce a live stream, arrange transport pick-ups or send a reminder SMS the day before when this is expected.' });
            }
        }
        if (s.servicesWithFactorsLogged < Math.max(3, s.services * 0.3)) {
            suggestions.push({ priority: 'medium', title: 'Record what happened at each service', detail: 'Tick "food provided", "guest minister", "special programme", weather etc. on each service so the system can tell you what actually grows attendance.' });
        }

        if (s.firstTimerRetention.firstTimers > 0) {
            const r = s.firstTimerRetention.returnRate;
            if (r < 30) {
                insights.push({ type: 'warning', title: `Only ${r}% of first timers came back`, detail: `${s.firstTimerRetention.returned} of ${s.firstTimerRetention.firstTimers} returned for a second visit.` });
                suggestions.push({ priority: 'high', title: 'Tighten first-timer follow-up', detail: 'Call within 24 hours, send a welcome SMS, and assign each first timer to a follow-up person. Check-up reminders are now automatic.' });
            } else {
                insights.push({ type: 'positive', title: `${r}% of first timers returned`, detail: `${s.firstTimerRetention.converted} have been converted to members (${s.firstTimerRetention.conversionRate}%).` });
            }
        }

        if (s.workerRatio > 0 && s.workerRatio < 8) {
            suggestions.push({ priority: 'low', title: 'Grow your workforce', detail: `Workers are ${s.workerRatio}% of attendance. Consider a workers' recruitment drive or a membership class pathway into departments.` });
        }
        if (s.lapsedRegulars > 0) {
            insights.push({ type: 'warning', title: `${s.lapsedRegulars} regular(s) not seen in 4 weeks`, detail: 'They attended in the last 4 months but not in the last 4 weeks.' });
            suggestions.push({ priority: 'high', title: 'Reach out to lapsed regulars', detail: 'Open the absence follow-up list — each person is flagged with their usual attendance and can be assigned to a group leader.' });
        }

        for (const e of d.byEvent) {
            if (e.capacity && e.peak >= e.capacity * 0.85) {
                suggestions.push({ priority: 'medium', title: `${e.name} is near capacity`, detail: `Peak of ${e.peak} against capacity ${e.capacity}. Consider an extra service, overflow seating or a second venue.` });
            }
        }

        if (s.genderSplit.men + s.genderSplit.women > 0) {
            const menShare = round((s.genderSplit.men / (s.genderSplit.men + s.genderSplit.women)) * 100, 0);
            if (menShare < 35) suggestions.push({ priority: 'low', title: 'Engage more men', detail: `Men are ${menShare}% of adult attendance. A men's fellowship programme or a targeted invitation drive could help.` });
        }

        const order = { high: 0, medium: 1, low: 2 } as const;
        suggestions.sort((a, b) => order[a.priority] - order[b.priority]);
        return { insights, suggestions };
    }

    // ======================================================================
    // Dashboard stats (contract used by the dashboard cards)
    // ======================================================================
    async getDashboardStats(churchId: string) {
        const [m] = await q(
            `SELECT
                COUNT(*) FILTER (WHERE COALESCE(status, 'active') = 'active')::int AS total,
                COUNT(*) FILTER (WHERE status = 'inactive')::int AS inactive,
                COUNT(*) FILTER (WHERE created_at >= DATE_TRUNC('month', CURRENT_DATE))::int AS this_month,
                COUNT(*) FILTER (WHERE created_at >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
                                   AND created_at < DATE_TRUNC('month', CURRENT_DATE))::int AS last_month,
                COUNT(*) FILTER (WHERE created_at >= DATE_TRUNC('week', CURRENT_DATE))::int AS this_week,
                COUNT(*) FILTER (WHERE COALESCE(is_worker, false) OR EXISTS (
                    SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id LEFT JOIN group_types gt ON gt.id = g.group_type_id
                    WHERE gm.member_id = members.id AND g.deleted_at IS NULL
                      AND gt.name ILIKE ANY (ARRAY['%department%', '%unit%', '%worker%', '%workforce%'])))::int AS workers
             FROM members WHERE church_id = $1 AND deleted_at IS NULL`,
            [churchId]
        );
        const [ft] = await q(
            `SELECT COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE first_visit_date >= DATE_TRUNC('month', CURRENT_DATE))::int AS this_month,
                COUNT(*) FILTER (WHERE first_visit_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
                                   AND first_visit_date < DATE_TRUNC('month', CURRENT_DATE))::int AS last_month,
                COUNT(*) FILTER (WHERE first_visit_date >= DATE_TRUNC('week', CURRENT_DATE))::int AS this_week,
                COUNT(*) FILTER (WHERE status = 'converted')::int AS converted,
                COUNT(*) FILTER (WHERE COALESCE(follow_up_status, 'pending') IN ('pending', 'no_response') AND status <> 'converted')::int AS pending
             FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL`,
            [churchId]
        ).catch(() => [{ total: 0, this_month: 0, last_month: 0, this_week: 0, converted: 0, pending: 0 }]);
        const [fin] = await q(
            `SELECT
                COALESCE(SUM(amount) FILTER (WHERE transaction_type <> 'expense' AND amount > 0
                    AND transaction_date >= DATE_TRUNC('month', CURRENT_DATE)), 0) AS this_month,
                COALESCE(SUM(amount) FILTER (WHERE transaction_type <> 'expense' AND amount > 0
                    AND transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - INTERVAL '1 month'
                    AND transaction_date < DATE_TRUNC('month', CURRENT_DATE)), 0) AS last_month,
                COALESCE(SUM(amount) FILTER (WHERE transaction_type <> 'expense' AND amount > 0
                    AND transaction_date >= DATE_TRUNC('year', CURRENT_DATE)), 0) AS ytd,
                COALESCE(SUM(ABS(amount)) FILTER (WHERE transaction_type = 'expense'
                    AND COALESCE(approval_status, 'approved') = 'approved'
                    AND transaction_date >= DATE_TRUNC('month', CURRENT_DATE)), 0) AS expenses_this_month
             FROM transactions WHERE church_id = $1`,
            [churchId]
        ).catch(() => [{ this_month: 0, last_month: 0, ytd: 0, expenses_this_month: 0 }]);

        const today = new Date();
        const last30 = new Date(today.getTime() - 30 * 86400000);
        const prev30 = new Date(today.getTime() - 60 * 86400000);
        const services = (await this.getServices(churchId, iso(prev30), iso(today))).filter((s) => s.headcount > 0);
        const cur = services.filter((s) => s.date >= iso(last30));
        const prev = services.filter((s) => s.date < iso(last30));
        const curAvg = round(avg(cur.map((s) => s.headcount)), 0);
        const prevAvg = round(avg(prev.map((s) => s.headcount)), 0);

        const [cel] = await q(
            `WITH days AS (SELECT TO_CHAR(CURRENT_DATE + i, 'MM-DD') AS md FROM generate_series(0, 6) AS i)
             SELECT
                COUNT(*) FILTER (WHERE TO_CHAR(date_of_birth, 'MM-DD') IN (SELECT md FROM days))::int AS birthdays,
                COUNT(*) FILTER (WHERE TO_CHAR(wedding_anniversary, 'MM-DD') IN (SELECT md FROM days))::int AS anniversaries
             FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active'`,
            [churchId]
        );

        const memberBase = Math.max(1, num(m.total) - num(m.this_month));
        return {
            // Contract consumed by the dashboard cards
            totalMembers: num(m.total),
            membersChange: num(m.this_month),
            membersChangePercent: round((num(m.this_month) / memberBase) * 100, 1),
            totalFirstTimers: num(ft.total),
            firstTimersChange: num(ft.this_month) - num(ft.last_month),
            firstTimersChangePercent: pct(num(ft.this_month), num(ft.last_month)),
            firstTimersThisMonth: num(ft.this_month),
            averageAttendance: curAvg,
            attendanceChange: curAvg - prevAvg,
            attendanceChangePercent: pct(curAvg, prevAvg),
            totalDonations: num(fin.this_month),
            donationsChange: num(fin.this_month) - num(fin.last_month),
            donationsChangePercent: pct(num(fin.this_month), num(fin.last_month)),
            donationsYearToDate: num(fin.ytd),
            expensesThisMonth: num(fin.expenses_this_month),
            upcomingBirthdays: num(cel?.birthdays),
            upcomingAnniversaries: num(cel?.anniversaries),
            inactiveMembers: num(m.inactive),
            pendingFollowups: num(ft.pending),
            conversionRate: num(ft.total) ? round((num(ft.converted) / num(ft.total)) * 100, 1) : 0,
            workers: num(m.workers),
            servicesLast30Days: cur.length,
            // Legacy field names kept for older screens
            activeMembers: num(m.total),
            newMembersThisMonth: num(m.this_month),
            newMembersThisWeek: num(m.this_week),
            firstTimersThisWeek: num(ft.this_week),
            pendingFollowUps: num(ft.pending),
            revenueThisMonth: num(fin.this_month),
            labels: {
                members: `+${num(m.this_month)} joined this month`,
                firstTimers: `${num(ft.this_month)} this month vs ${num(ft.last_month)} last month`,
                attendance: `Last 30 days (${cur.length} services) vs previous 30 days`,
                donations: 'This month vs last month',
            },
        };
    }

    // ======================================================================
    // This week's highlights
    // ======================================================================
    async getWeekHighlights(churchId: string) {
        // Rolling 7 days (today and the 6 days before) vs the 7 days before that,
        // so a mid-week view still includes last Sunday's service.
        const now = new Date();
        const today = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
        const monday = new Date(today.getTime() - 6 * 86400000);
        const lastMonday = new Date(monday.getTime() - 7 * 86400000);
        const sunday = today;

        const services = await this.getServices(churchId, iso(lastMonday), iso(sunday));
        const thisWeek = services.filter((s) => s.date >= iso(monday) && s.headcount > 0);
        const lastWeek = services.filter((s) => s.date < iso(monday) && s.headcount > 0);
        const sum = (xs: ServiceRow[], k: keyof ServiceRow) => xs.reduce((a, s) => a + num(s[k]), 0);

        const [counts] = await q(
            `SELECT
               (SELECT COUNT(*) FROM members WHERE church_id = $1 AND deleted_at IS NULL AND created_at >= $2)::int AS new_members,
               (SELECT COUNT(*) FROM members WHERE church_id = $1 AND deleted_at IS NULL AND created_at >= $3 AND created_at < $2)::int AS new_members_prev,
               (SELECT COUNT(*) FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date >= $2::date)::int AS first_timers,
               (SELECT COUNT(*) FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date >= $3::date AND first_visit_date < $2::date)::int AS first_timers_prev,
               (SELECT COUNT(*) FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND converted_at >= $2)::int AS converted,
               (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE church_id = $1 AND transaction_type <> 'expense' AND amount > 0 AND transaction_date >= $2::date) AS giving,
               (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE church_id = $1 AND transaction_type <> 'expense' AND amount > 0 AND transaction_date >= $3::date AND transaction_date < $2::date) AS giving_prev,
               (SELECT COUNT(*) FROM event_absence_notices WHERE church_id = $1 AND created_at >= $2)::int AS absence_notices,
               (SELECT COUNT(*) FROM attendance_flags WHERE church_id = $1 AND created_at >= $2)::int AS new_flags,
               (SELECT COUNT(*) FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active'
                   AND TO_CHAR(date_of_birth, 'MM-DD') IN (SELECT TO_CHAR(d, 'MM-DD') FROM generate_series($2::date, $4::date, INTERVAL '1 day') AS d))::int AS birthdays,
               (SELECT COUNT(*) FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active'
                   AND TO_CHAR(wedding_anniversary, 'MM-DD') IN (SELECT TO_CHAR(d, 'MM-DD') FROM generate_series($2::date, $4::date, INTERVAL '1 day') AS d))::int AS anniversaries`,
            [churchId, iso(monday), iso(lastMonday), iso(sunday)]
        ).catch((e) => {
            logger.warn('week highlights counts failed', e);
            return [{}] as any[];
        });

        const att = sum(thisWeek, 'headcount');
        const attPrev = sum(lastWeek, 'headcount');
        const top = thisWeek.reduce<ServiceRow | null>((b, s) => (!b || s.headcount > b.headcount ? s : b), null);

        const narrative: string[] = [];
        if (thisWeek.length === 0) narrative.push('No services with attendance recorded yet this week.');
        else {
            narrative.push(`${thisWeek.length} service(s) held with ${att} total attendance${attPrev ? ` (${pct(att, attPrev) >= 0 ? '+' : ''}${pct(att, attPrev)}% vs last week)` : ''}.`);
            if (top) {
                const f = this.activeFactors(top);
                narrative.push(`Best attended: ${top.eventName} on ${new Date(`${top.date}T12:00:00Z`).toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'short', timeZone: 'UTC' })} with ${top.headcount}${f.length ? ` — ${f.join(', ')}` : ''}.`);
            }
            const workers = sum(thisWeek, 'workers');
            if (workers) narrative.push(`${workers} worker check-ins across the week.`);
        }
        if (num(counts.first_timers)) narrative.push(`${counts.first_timers} first timer(s) welcomed — make sure each has a follow-up person.`);
        if (num(counts.absence_notices)) narrative.push(`${counts.absence_notices} member(s) told us in advance they could not attend.`);
        if (num(counts.new_flags)) narrative.push(`${counts.new_flags} regular attendee(s) newly flagged for a check-in call.`);

        return {
            weekStart: iso(monday),
            weekEnd: iso(sunday),
            services: thisWeek.length,
            attendance: att,
            attendanceChangePercent: pct(att, attPrev),
            averageAttendance: round(avg(thisWeek.map((s) => s.headcount)), 0),
            membersPresent: sum(thisWeek, 'members'),
            workersPresent: sum(thisWeek, 'workers'),
            newMembers: num(counts.new_members),
            newMembersChange: num(counts.new_members) - num(counts.new_members_prev),
            firstTimers: Math.max(num(counts.first_timers), sum(thisWeek, 'firstTimers')),
            firstTimersChange: num(counts.first_timers) - num(counts.first_timers_prev),
            converted: num(counts.converted),
            giving: num(counts.giving),
            givingChangePercent: pct(num(counts.giving), num(counts.giving_prev)),
            birthdays: num(counts.birthdays),
            anniversaries: num(counts.anniversaries),
            absenceNotices: num(counts.absence_notices),
            newAttendanceFlags: num(counts.new_flags),
            topService: top ? { name: top.eventName, date: top.date, headcount: top.headcount, factors: this.activeFactors(top) } : null,
            narrative,
        };
    }

    // ======================================================================
    // Live sidebar / header counts (replaces hard-coded badges)
    // ======================================================================
    async getSidebarCounts(churchId: string, userId: string) {
        const safe = async (sql: string, params: any[]) => {
            try {
                const rows = await q(sql, params);
                return num(rows[0]?.c);
            } catch {
                return 0;
            }
        };
        const [firstTimersNew, followUpsPending, absenceNoticesNew, attendanceFlagsOpen, unreadNotifications, todayCheckins, todayNewVisitors, birthdaysToday, myAssignments] =
            await Promise.all([
                safe(`SELECT COUNT(*) AS c FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND status = 'new'`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND status <> 'converted'
                        AND COALESCE(follow_up_status, 'pending') IN ('pending', 'no_response')`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM event_absence_notices WHERE church_id = $1 AND status = 'new'`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM attendance_flags WHERE church_id = $1 AND status IN ('open', 'contacted')`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM notifications WHERE church_id = $1 AND (user_id = $2 OR user_id IS NULL) AND COALESCE(is_read, false) = false`, [churchId, userId]),
                safe(`SELECT COUNT(*) AS c FROM attendance WHERE church_id = $1 AND checkin_time::date = CURRENT_DATE`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date = CURRENT_DATE`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active'
                        AND TO_CHAR(date_of_birth, 'MM-DD') = TO_CHAR(CURRENT_DATE, 'MM-DD')`, [churchId]),
                safe(`SELECT COUNT(*) AS c FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND follow_up_assigned_to = $2
                        AND COALESCE(follow_up_status, 'pending') NOT IN ('completed')`, [churchId, userId]),
            ]);
        return { firstTimersNew, followUpsPending, absenceNoticesNew, attendanceFlagsOpen, unreadNotifications, todayCheckins, todayNewVisitors, birthdaysToday, myAssignments };
    }

    /** Save what happened at a service (food, guest minister…) for factor analysis. */
    async saveServiceFactors(churchId: string, instanceId: string, factors: Record<string, any>) {
        const allowed = new Set([...SERVICE_FACTORS.map((f) => f.key), 'guest_minister_name', 'program_name', 'theme', 'notes', 'weather']);
        const clean: Record<string, any> = {};
        for (const [k, v] of Object.entries(factors || {})) {
            if (!allowed.has(k)) continue;
            clean[k] = typeof v === 'boolean' ? v : typeof v === 'string' ? v.slice(0, 300) : !!v;
        }
        const rows = await q(
            `UPDATE event_instances SET service_factors = $3::jsonb, updated_at = NOW()
             WHERE id = $1 AND church_id = $2 RETURNING id, service_factors`,
            [instanceId, churchId, JSON.stringify(clean)]
        );
        return rows[0] || null;
    }

    async listInstancesForFactors(churchId: string, limit = 30) {
        return q(
            `SELECT ei.id, ei.instance_date, e.name AS event_name, e.event_type, COALESCE(ei.service_factors, '{}'::jsonb) AS factors,
                    COALESCE(ei.total_attendance, 0) AS total_attendance
             FROM event_instances ei JOIN events e ON e.id = ei.event_id
             WHERE ei.church_id = $1 AND ei.instance_date <= CURRENT_DATE + 7 AND COALESCE(ei.status, 'scheduled') <> 'cancelled'
             ORDER BY ei.instance_date DESC LIMIT $2`,
            [churchId, Math.min(limit, 100)]
        );
    }
}

export const analyticsService = new AnalyticsService();
