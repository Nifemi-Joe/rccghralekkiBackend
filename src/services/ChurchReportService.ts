// src/services/ChurchReportService.ts
// One report that speaks to the whole church: people, growth, attendance,
// first timers, follow-up, care, groups, events, celebrations, finance,
// communication, governance (approvals/audit) and data protection.
// Sections are included only if the viewer may see that module.
import { pool } from '@config/database';
import { Module } from '@config/permissions';
import { accessControl } from '@services/AccessControlService';
import { analyticsService } from '@services/AnalyticsService';
import { financeInsights } from '@services/FinanceInsightsService';
import { getChurch } from '@services/PeopleDirectory';

const num = (v: any) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
const row = async (sql: string, params: any[]) => (await pool.query(sql, params).catch(() => ({ rows: [{}] as any[] }))).rows[0] || {};
const rows = async (sql: string, params: any[]) => (await pool.query(sql, params).catch(() => ({ rows: [] as any[] }))).rows;

export class ChurchReportService {
    async build(user: any, startDate?: string, endDate?: string) {
        const churchId = user.churchId;
        const end = endDate || new Date().toISOString().slice(0, 10);
        const start = startDate || new Date(new Date(end).getFullYear(), new Date(end).getMonth() - 11, 1).toISOString().slice(0, 10);
        const can = async (m: Module) => accessControl.can(user, m, 'view');
        const P = [churchId, start, end];
        const report: any = { church: await getChurch(churchId), period: { start, end }, generatedAt: new Date().toISOString(), sections: [] as string[] };

        if (await can('members')) {
            report.sections.push('membership');
            const totals = await row(
                `SELECT COUNT(*) FILTER (WHERE COALESCE(status, 'active') = 'active')::int AS active,
                        COUNT(*) FILTER (WHERE status = 'inactive')::int AS inactive,
                        COUNT(*) FILTER (WHERE created_at::date BETWEEN $2 AND $3)::int AS joined,
                        COUNT(*) FILTER (WHERE COALESCE(is_worker, false) OR EXISTS (
                            SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id LEFT JOIN group_types gt ON gt.id = g.group_type_id
                            WHERE gm.member_id = members.id AND g.deleted_at IS NULL
                              AND gt.name ILIKE ANY (ARRAY['%department%', '%unit%', '%worker%', '%workforce%'])))::int AS workers,
                        COUNT(*) FILTER (WHERE LOWER(gender) IN ('male', 'm'))::int AS male,
                        COUNT(*) FILTER (WHERE LOWER(gender) IN ('female', 'f'))::int AS female,
                        COUNT(*) FILTER (WHERE LOWER(marital_status) = 'married')::int AS married,
                        COUNT(*) FILTER (WHERE LOWER(marital_status) = 'single')::int AS single,
                        COUNT(*) FILTER (WHERE email IS NULL AND phone IS NULL)::int AS no_contact,
                        COUNT(*) FILTER (WHERE date_of_birth IS NULL)::int AS no_dob
                 FROM members WHERE church_id = $1 AND deleted_at IS NULL`, P);
            const ages = await rows(
                `SELECT CASE WHEN age < 13 THEN '0-12' WHEN age < 18 THEN '13-17' WHEN age < 25 THEN '18-24' WHEN age < 36 THEN '25-35'
                             WHEN age < 50 THEN '36-49' WHEN age < 65 THEN '50-64' ELSE '65+' END AS band, COUNT(*)::int AS count
                 FROM (SELECT DATE_PART('year', AGE(date_of_birth)) AS age FROM members
                       WHERE church_id = $1 AND deleted_at IS NULL AND date_of_birth IS NOT NULL AND COALESCE(status, 'active') = 'active') a
                 GROUP BY 1 ORDER BY MIN(age)`, [churchId]);
            const growth = await rows(
                `SELECT TO_CHAR(DATE_TRUNC('month', created_at), 'YYYY-MM') AS month, COUNT(*)::int AS joined
                 FROM members WHERE church_id = $1 AND deleted_at IS NULL AND created_at::date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 1`, P);
            report.membership = { ...totals, ageBands: ages, growth, families: num((await row(`SELECT COUNT(*) AS c FROM families WHERE church_id = $1`, [churchId])).c) };
        }

        if (await can('first_timers')) {
            report.sections.push('firstTimers');
            report.firstTimers = {
                ...(await row(
                    `SELECT COUNT(*)::int AS total,
                            COUNT(*) FILTER (WHERE status = 'converted')::int AS converted,
                            COUNT(*) FILTER (WHERE COALESCE(visit_count, 1) > 1)::int AS returned,
                            COUNT(*) FILTER (WHERE COALESCE(follow_up_status, 'pending') = 'pending')::int AS awaiting_follow_up,
                            COUNT(*) FILTER (WHERE follow_up_assigned_to IS NULL AND status <> 'converted')::int AS unassigned
                     FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date BETWEEN $2 AND $3`, P)),
                sources: await rows(
                    `SELECT COALESCE(NULLIF(TRIM(how_did_you_hear), ''), 'Not stated') AS source, COUNT(*)::int AS count
                     FROM first_timers WHERE church_id = $1 AND deleted_at IS NULL AND first_visit_date BETWEEN $2 AND $3
                     GROUP BY 1 ORDER BY count DESC LIMIT 10`, P),
            };
        }

        if (await can('follow_up')) {
            report.sections.push('followUp');
            report.followUp = await row(
                `SELECT COUNT(*)::int AS assignments,
                        COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                        COUNT(*) FILTER (WHERE status NOT IN ('completed', 'cancelled') AND due_date < CURRENT_DATE)::int AS overdue
                 FROM follow_up_assignments WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P);
        }

        if (await can('attendance')) {
            report.sections.push('attendance', 'care');
            const insights = await analyticsService.getAttendanceInsights(churchId, { startDate: start, endDate: end });
            report.attendance = {
                summary: insights.summary,
                monthly: insights.monthly,
                byWeekday: insights.byWeekday,
                byEvent: insights.byEvent.slice(0, 10),
                factors: insights.factors.filter((f: any) => f.servicesWith > 0),
                insights: insights.insights,
                suggestions: insights.suggestions,
            };
            report.care = {
                absenceReasons: await rows(
                    `SELECT reason_category, COUNT(*)::int AS count FROM event_absence_notices WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY 1 ORDER BY 2 DESC`, P),
                flags: await row(
                    `SELECT COUNT(*)::int AS raised, COUNT(*) FILTER (WHERE status = 'resolved')::int AS resolved,
                            COUNT(*) FILTER (WHERE status IN ('open', 'contacted'))::int AS open
                     FROM attendance_flags WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P),
            };
        }

        if (await can('groups')) {
            report.sections.push('groups');
            report.groups = {
                totals: await row(`SELECT COUNT(*)::int AS groups FROM groups WHERE church_id = $1 AND deleted_at IS NULL`, [churchId]),
                largest: await rows(
                    `SELECT g.name, gt.name AS type, COUNT(gm.id)::int AS members FROM groups g
                     LEFT JOIN group_types gt ON gt.id = g.group_type_id
                     LEFT JOIN group_members gm ON gm.group_id = g.id AND COALESCE(gm.approval_status, 'approved') = 'approved'
                     WHERE g.church_id = $1 AND g.deleted_at IS NULL GROUP BY g.id, g.name, gt.name ORDER BY members DESC LIMIT 10`, [churchId]),
                withoutLeader: num((await row(`SELECT COUNT(*) AS c FROM groups WHERE church_id = $1 AND deleted_at IS NULL AND leader_id IS NULL`, [churchId])).c),
            };
        }

        if (await can('events')) {
            report.sections.push('events');
            report.events = {
                ...(await row(
                    `SELECT COUNT(DISTINCT e.id)::int AS events, COUNT(ei.id)::int AS occurrences,
                            COUNT(ei.id) FILTER (WHERE ei.status = 'cancelled')::int AS cancelled
                     FROM events e LEFT JOIN event_instances ei ON ei.event_id = e.id AND ei.instance_date BETWEEN $2 AND $3
                     WHERE e.church_id = $1 AND e.deleted_at IS NULL`, P)),
                registrations: num((await row(`SELECT COUNT(*) AS c FROM event_registrations WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P)).c),
                updatesPosted: num((await row(`SELECT COUNT(*) AS c FROM event_updates WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P)).c),
            };
        }

        if (await can('celebrations')) {
            report.sections.push('celebrations');
            report.celebrations = await row(
                `SELECT COUNT(*) FILTER (WHERE kind = 'birthday_greeting' AND status = 'sent')::int AS birthday_greetings,
                        COUNT(*) FILTER (WHERE kind = 'anniversary_greeting' AND status = 'sent')::int AS anniversary_greetings,
                        COUNT(*) FILTER (WHERE kind LIKE 'celebration_digest%' AND status = 'sent')::int AS digests
                 FROM automation_log WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P);
        }

        if (await can('financials')) {
            report.sections.push('finance');
            const fin = await financeInsights.insights(churchId, 12);
            report.finance = { totals: fin.totals, series: fin.series, incomeByType: fin.incomeByType, topExpenseCategories: fin.topExpenseCategories, budgets: fin.budgets, insights: fin.insights, lapsedGivers: fin.lapsedGivers };
        }

        if (await can('communication') || await can('wallet')) {
            report.sections.push('communication');
            report.communication = {
                usage: await rows(
                    `SELECT channel, COALESCE(SUM(units) FILTER (WHERE type = 'debit'), 0)::int AS units_used,
                            COALESCE(SUM(amount) FILTER (WHERE type = 'credit'), 0) AS spent
                     FROM wallet_transactions WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY channel`, P),
                emails: num((await row(`SELECT COUNT(*) AS c FROM emails WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P)).c),
            };
        }

        if (await can('approvals')) {
            report.sections.push('governance');
            report.governance = {
                approvals: await rows(`SELECT status, COUNT(*)::int AS count FROM approval_requests WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3 GROUP BY status`, P),
                auditEvents: num((await row(`SELECT COUNT(*) AS c FROM audit_logs WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P)).c),
                failedLogins: num((await row(`SELECT COUNT(*) AS c FROM audit_logs WHERE church_id = $1 AND action = 'login' AND status = 'failure' AND created_at::date BETWEEN $2 AND $3`, P)).c),
            };
        }

        if (await can('privacy')) {
            report.sections.push('privacy');
            report.privacy = await row(
                `SELECT COUNT(*)::int AS requests, COUNT(*) FILTER (WHERE status = 'completed')::int AS completed,
                        COUNT(*) FILTER (WHERE due_at < NOW() AND status IN ('received', 'in_progress'))::int AS overdue
                 FROM data_subject_requests WHERE church_id = $1 AND created_at::date BETWEEN $2 AND $3`, P);
        }

        report.headlines = this.headlines(report);
        return report;
    }

    private headlines(r: any): string[] {
        const out: string[] = [];
        if (r.membership) out.push(`${r.membership.active} active members; ${r.membership.joined} joined in this period${r.membership.workers ? `, ${r.membership.workers} serving as workers` : ''}.`);
        if (r.attendance?.summary?.services) out.push(`${r.attendance.summary.services} services averaged ${r.attendance.summary.avgHeadcount} people (trend ${r.attendance.summary.trendPercent >= 0 ? '+' : ''}${r.attendance.summary.trendPercent}%).`);
        if (r.firstTimers?.total) out.push(`${r.firstTimers.total} first timers; ${r.firstTimers.returned} returned and ${r.firstTimers.converted} became members.`);
        if (r.finance) out.push(`Income ${Math.round(r.finance.totals.income).toLocaleString()} vs expenses ${Math.round(r.finance.totals.expenses).toLocaleString()} (net ${Math.round(r.finance.totals.net).toLocaleString()}).`);
        if (r.care?.flags?.open) out.push(`${r.care.flags.open} regular attendee(s) currently flagged for follow-up.`);
        if (r.privacy?.overdue) out.push(`⚠ ${r.privacy.overdue} data protection request(s) are past the 30-day deadline.`);
        return out;
    }
}

export const churchReport = new ChurchReportService();
