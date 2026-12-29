// src/services/FinanceInsightsService.ts
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { messaging } from '@services/MessagingService';
import { getChurch } from '@services/PeopleDirectory';
import { analyticsService } from '@services/AnalyticsService';

const num = (v: any) => (Number.isFinite(parseFloat(v)) ? parseFloat(v) : 0);
const pct = (a: number, b: number) => (b ? Math.round(((a - b) / b) * 1000) / 10 : a > 0 ? 100 : 0);
const INCOME = `t.transaction_type <> 'expense' AND t.amount > 0`;
const EXPENSE = `t.transaction_type = 'expense' AND COALESCE(t.approval_status, 'approved') = 'approved'`;

export class FinanceInsightsService {
    // ------------------------------------------------------------------
    // Budgets
    // ------------------------------------------------------------------
    async listBudgets(churchId: string, year?: number) {
        const y = year || new Date().getFullYear();
        const { rows } = await pool.query(
            `SELECT b.*,
               CASE WHEN b.kind = 'expense' THEN (
                   SELECT COALESCE(SUM(ABS(t.amount)), 0) FROM transactions t
                   LEFT JOIN expense_categories ec ON ec.id = t.expense_category_id
                   WHERE t.church_id = b.church_id AND ${EXPENSE}
                     AND t.transaction_date BETWEEN b.period_start AND b.period_end
                     AND (b.category IS NULL OR b.category = '' OR ec.name ILIKE b.category))
               ELSE (
                   SELECT COALESCE(SUM(t.amount), 0) FROM transactions t
                   WHERE t.church_id = b.church_id AND ${INCOME}
                     AND t.transaction_date BETWEEN b.period_start AND b.period_end
                     AND (b.category IS NULL OR b.category = '' OR t.transaction_type ILIKE b.category))
               END AS actual
             FROM budgets b
             WHERE b.church_id = $1 AND EXTRACT(YEAR FROM b.period_start) <= $2 AND EXTRACT(YEAR FROM b.period_end) >= $2
             ORDER BY b.kind, b.name`,
            [churchId, y]
        );
        return rows.map((b) => {
            const amount = num(b.amount);
            const actual = num(b.actual);
            const used = amount ? Math.round((actual / amount) * 1000) / 10 : 0;
            const elapsed = Math.min(1, Math.max(0, (Date.now() - new Date(b.period_start).getTime()) / (new Date(b.period_end).getTime() - new Date(b.period_start).getTime() + 86400000)));
            const status = b.kind === 'expense'
                ? used >= 100 ? 'over' : used >= 90 ? 'warning' : used > elapsed * 100 + 15 ? 'ahead_of_pace' : 'on_track'
                : used >= 100 ? 'achieved' : used < elapsed * 100 - 15 ? 'behind' : 'on_track';
            return { ...b, amount, actual, remaining: amount - actual, usedPercent: used, elapsedPercent: Math.round(elapsed * 1000) / 10, status };
        });
    }

    async saveBudget(churchId: string, input: any, userId: string, id?: string) {
        const name = String(input.name || '').trim().slice(0, 150);
        const amount = num(input.amount);
        if (!name || amount <= 0) throw new AppError('Budget needs a name and an amount greater than zero', 400);
        if (!input.periodStart || !input.periodEnd || input.periodStart > input.periodEnd) throw new AppError('Valid period start and end are required', 400);
        const kind = input.kind === 'income' ? 'income' : 'expense';
        const params = [churchId, name, input.category?.toString().slice(0, 100) || null, kind, input.periodStart, input.periodEnd, amount, input.notes?.toString().slice(0, 1000) || null];
        const { rows } = id
            ? await pool.query(
                `UPDATE budgets SET name = $2, category = $3, kind = $4, period_start = $5, period_end = $6, amount = $7, notes = $8, updated_at = NOW()
                 WHERE church_id = $1 AND id = $9 RETURNING *`, [...params, id])
            : await pool.query(
                `INSERT INTO budgets (church_id, name, category, kind, period_start, period_end, amount, notes, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`, [...params, userId]);
        if (!rows[0]) throw new AppError('Budget not found', 404);
        return rows[0];
    }

    async deleteBudget(churchId: string, id: string) {
        const { rowCount } = await pool.query(`DELETE FROM budgets WHERE church_id = $1 AND id = $2`, [churchId, id]);
        if (!rowCount) throw new AppError('Budget not found', 404);
    }

    // ------------------------------------------------------------------
    // Giving statements
    // ------------------------------------------------------------------
    async givingStatement(churchId: string, memberId: string, year: number) {
        const { rows: m } = await pool.query(`SELECT id, first_name, last_name, email, phone FROM members WHERE id = $1 AND church_id = $2`, [memberId, churchId]);
        if (!m[0]) throw new AppError('Member not found', 404);
        const { rows } = await pool.query(
            `SELECT t.transaction_date, t.transaction_type, t.amount, t.payment_method, t.reference_number, t.description
             FROM transactions t WHERE t.church_id = $1 AND t.member_id = $2 AND ${INCOME}
               AND EXTRACT(YEAR FROM t.transaction_date) = $3 ORDER BY t.transaction_date`,
            [churchId, memberId, year]
        );
        const byType: Record<string, number> = {};
        for (const r of rows) byType[r.transaction_type] = (byType[r.transaction_type] || 0) + num(r.amount);
        return {
            member: m[0],
            year,
            church: await getChurch(churchId),
            items: rows.map((r) => ({ ...r, amount: num(r.amount) })),
            byType,
            total: rows.reduce((a, r) => a + num(r.amount), 0),
            generatedAt: new Date().toISOString(),
        };
    }

    async emailGivingStatement(churchId: string, memberId: string, year: number, userId: string) {
        const s = await this.givingStatement(churchId, memberId, year);
        if (!s.member.email) throw new AppError('This member has no email address', 400);
        const { rows: c } = await pool.query(`SELECT currency FROM churches WHERE id = $1`, [churchId]);
        const cur = c[0]?.currency || 'NGN';
        const fmt = (n: number) => new Intl.NumberFormat('en-NG', { style: 'currency', currency: cur }).format(n);
        const rowsHtml = s.items.map((i) => `<tr><td style="padding:6px;border-bottom:1px solid #eee">${new Date(i.transaction_date).toDateString()}</td><td style="padding:6px;border-bottom:1px solid #eee;text-transform:capitalize">${i.transaction_type}</td><td style="padding:6px;border-bottom:1px solid #eee" align="right">${fmt(i.amount)}</td></tr>`).join('');
        const html = `<p>Dear ${s.member.first_name},</p><p>Thank you for your faithful giving in <strong>${year}</strong>. Here is your statement.</p>
            <table width="100%" cellpadding="0" cellspacing="0" style="border-collapse:collapse;font-size:14px">
            <tr style="background:#f3f4f6"><th align="left" style="padding:6px">Date</th><th align="left" style="padding:6px">Type</th><th align="right" style="padding:6px">Amount</th></tr>
            ${rowsHtml || '<tr><td colspan="3" style="padding:6px">No recorded giving</td></tr>'}
            <tr><td colspan="2" style="padding:6px"><strong>Total</strong></td><td align="right" style="padding:6px"><strong>${fmt(s.total)}</strong></td></tr></table>
            <p>If anything looks wrong, simply reply to this email.</p>`;
        const r = await messaging.sendEmail(churchId, s.member.email, `${year} Giving Statement — ${s.church.name}`, html, { reference: `giving-${memberId}-${year}`, recipientName: s.member.first_name, churchName: s.church.name, userId });
        if (!r.success) throw new AppError(`Email failed: ${r.error}`, 502);
        return { sent: true, to: s.member.email };
    }

    // ------------------------------------------------------------------
    // Insights
    // ------------------------------------------------------------------
    async insights(churchId: string, months = 12) {
        months = Math.min(Math.max(months, 3), 36);
        const { rows: monthly } = await pool.query(
            `SELECT DATE_TRUNC('month', t.transaction_date)::date AS month,
                    COALESCE(SUM(t.amount) FILTER (WHERE ${INCOME}), 0) AS income,
                    COALESCE(SUM(ABS(t.amount)) FILTER (WHERE ${EXPENSE}), 0) AS expenses,
                    COUNT(DISTINCT t.member_id) FILTER (WHERE ${INCOME} AND t.member_id IS NOT NULL) AS givers
             FROM transactions t WHERE t.church_id = $1 AND t.transaction_date >= DATE_TRUNC('month', CURRENT_DATE) - ($2 || ' months')::interval
             GROUP BY 1 ORDER BY 1`,
            [churchId, String(months - 1)]
        );
        const { rows: byType } = await pool.query(
            `SELECT t.transaction_type AS type, COALESCE(SUM(t.amount), 0) AS total, COUNT(*)::int AS count
             FROM transactions t WHERE t.church_id = $1 AND ${INCOME} AND t.transaction_date >= CURRENT_DATE - INTERVAL '12 months'
             GROUP BY 1 ORDER BY total DESC`, [churchId]);
        const { rows: topExpenses } = await pool.query(
            `SELECT COALESCE(ec.name, t.expense_category, 'Uncategorised') AS category, COALESCE(SUM(ABS(t.amount)), 0) AS total
             FROM transactions t LEFT JOIN expense_categories ec ON ec.id = t.expense_category_id
             WHERE t.church_id = $1 AND ${EXPENSE} AND t.transaction_date >= CURRENT_DATE - INTERVAL '12 months'
             GROUP BY 1 ORDER BY total DESC LIMIT 8`, [churchId]).catch(() => ({ rows: [] as any[] }));
        const { rows: lapsed } = await pool.query(
            `SELECT COUNT(*)::int AS c FROM (
                SELECT t.member_id FROM transactions t WHERE t.church_id = $1 AND ${INCOME} AND t.member_id IS NOT NULL
                GROUP BY t.member_id
                HAVING MAX(t.transaction_date) < CURRENT_DATE - INTERVAL '60 days'
                   AND COUNT(*) FILTER (WHERE t.transaction_date >= CURRENT_DATE - INTERVAL '180 days') >= 2) x`, [churchId]);
        const { rows: balances } = await pool.query(`SELECT COALESCE(SUM(balance), 0) AS total FROM accounts WHERE church_id = $1 AND COALESCE(is_active, true)`, [churchId]).catch(() => ({ rows: [{ total: 0 }] }));
        const budgets = await this.listBudgets(churchId);

        const series = monthly.map((r) => ({ month: new Date(r.month).toISOString().slice(0, 7), income: num(r.income), expenses: num(r.expenses), net: num(r.income) - num(r.expenses), givers: num(r.givers) }));
        const last = series[series.length - 1] || { income: 0, expenses: 0, net: 0, givers: 0 };
        const prev = series[series.length - 2] || { income: 0, expenses: 0, net: 0, givers: 0 };
        const avgExpenses = series.length ? series.reduce((a, s) => a + s.expenses, 0) / series.length : 0;
        const totalIncome = series.reduce((a, s) => a + s.income, 0);
        const totalExpenses = series.reduce((a, s) => a + s.expenses, 0);

        // Giving vs attendance & service factors
        const att = await analyticsService.getAttendanceInsights(churchId, { months: Math.min(months, 12) });
        const servicesWithOffering = att.recentServices.filter((s: any) => s.offering > 0 && s.headcount > 0);
        const perHead = servicesWithOffering.length
            ? Math.round(servicesWithOffering.reduce((a: number, s: any) => a + s.offering / s.headcount, 0) / servicesWithOffering.length)
            : null;

        const insights: Array<{ type: 'positive' | 'warning' | 'info'; title: string; detail: string }> = [];
        if (prev.income) insights.push({ type: last.income >= prev.income ? 'positive' : 'warning', title: `Income ${last.income >= prev.income ? 'up' : 'down'} ${Math.abs(pct(last.income, prev.income))}% this month`, detail: `${last.income.toLocaleString()} vs ${prev.income.toLocaleString()} last month.` });
        if (totalIncome) {
            const ratio = Math.round((totalExpenses / totalIncome) * 100);
            insights.push({ type: ratio > 90 ? 'warning' : 'info', title: `Expenses are ${ratio}% of income`, detail: ratio > 90 ? 'Spending is close to or above income — review discretionary costs.' : 'Healthy margin between income and spending.' });
        }
        if (avgExpenses > 0 && num(balances[0]?.total) > 0) {
            const runway = Math.round((num(balances[0].total) / avgExpenses) * 10) / 10;
            insights.push({ type: runway < 3 ? 'warning' : 'info', title: `${runway} months of reserves`, detail: 'Account balances divided by average monthly spending.' });
        }
        if (num(lapsed[0]?.c)) insights.push({ type: 'warning', title: `${lapsed[0].c} regular giver(s) have not given in 60 days`, detail: 'They gave at least twice in the last 6 months. A pastoral check-in may reveal a need.' });
        if (perHead) insights.push({ type: 'info', title: `About ${perHead.toLocaleString()} given per attendee per service`, detail: 'Based on services with both a headcount and recorded income.' });
        for (const b of budgets.filter((b) => b.kind === 'expense' && (b.status === 'over' || b.status === 'warning'))) {
            insights.push({ type: 'warning', title: `Budget "${b.name}" is ${b.usedPercent}% used`, detail: `${b.actual.toLocaleString()} of ${b.amount.toLocaleString()} with ${100 - b.elapsedPercent}% of the period left.` });
        }
        const guest = att.factors.find((f: any) => f.key === 'guest_minister');
        if (guest && guest.servicesWith >= 2) {
            const withG = att.recentServices.filter((s: any) => s.factors?.guest_minister && s.offering > 0);
            const withoutG = att.recentServices.filter((s: any) => !s.factors?.guest_minister && s.offering > 0);
            if (withG.length && withoutG.length) {
                const a = withG.reduce((x: number, s: any) => x + s.offering, 0) / withG.length;
                const b = withoutG.reduce((x: number, s: any) => x + s.offering, 0) / withoutG.length;
                insights.push({ type: 'info', title: `Services with a guest minister raise ${pct(a, b)}% ${a >= b ? 'more' : 'less'}`, detail: 'Compared with recent services without one; remember to budget honoraria.' });
            }
        }

        return {
            series,
            thisMonth: last,
            lastMonth: prev,
            incomeByType: byType.map((r) => ({ ...r, total: num(r.total) })),
            topExpenseCategories: topExpenses.map((r: any) => ({ ...r, total: num(r.total) })),
            totals: { income: totalIncome, expenses: totalExpenses, net: totalIncome - totalExpenses, accountBalances: num(balances[0]?.total) },
            lapsedGivers: num(lapsed[0]?.c),
            givingPerAttendee: perHead,
            budgets,
            insights,
        };
    }
}

export const financeInsights = new FinanceInsightsService();
