// src/services/ministry/SpendingService.ts
// Spending requests and budgets. A department raises a request; it moves through
// the church's approval stages (e.g. Head of department → Finance → Pastor for
// larger amounts); finance records the payment, which posts an expense to the
// ledger; and each department's spending is tracked against its budget.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, money, num, requireCan, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { actorName, churchSettings, isoDate, logAction, mediaList, optionalMember, recordExpense, reference, saveSetting, tx, usersWith } from './common';

type Approver = 'department_leader' | 'finance' | 'pastor' | 'admin';
interface Stage { label: string; approver: Approver; minAmount?: number }
const DEFAULT_STAGES: Stage[] = [
    { label: 'Head of department', approver: 'department_leader' },
    { label: 'Finance', approver: 'finance' },
    { label: 'Pastor', approver: 'pastor', minAmount: 200000 },
];

class SpendingService {
    async settings(churchId: string): Promise<{ stages: Stage[] }> {
        const s = await churchSettings(churchId);
        const stages = Array.isArray(s.spending?.stages) && s.spending.stages.length ? s.spending.stages : DEFAULT_STAGES;
        return { stages };
    }

    async saveSettings(a: Actor, body: any) {
        await requireCan(a, 'settings', 'edit');
        const stages: Stage[] = (Array.isArray(body.stages) ? body.stages : []).slice(0, 6).map((s: any) => ({
            label: requiredText(s?.label, 60, 'Stage name'),
            approver: ['department_leader', 'finance', 'pastor', 'admin'].includes(s?.approver) ? s.approver : 'finance',
            minAmount: s?.minAmount ? money(Math.max(0, Number(s.minAmount))) : undefined,
        }));
        if (!stages.length) throw new AppError('Add at least one approval stage', 400);
        await saveSetting(a.churchId, 'spending', { stages });
        return { stages };
    }

    /** Can this user approve a request at this stage? */
    private async canApprove(a: Actor, stage: Stage, groupId: string | null): Promise<boolean> {
        if (['admin', 'super_admin'].includes(a.role)) return true;
        switch (stage.approver) {
            case 'department_leader': {
                if (!groupId) return can(a, 'spending', 'approve');
                const me = await optionalMember(a);
                const { rowCount } = await pool.query(
                    `SELECT 1 FROM groups g WHERE g.id = $1 AND (g.leader_id = $2 OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.member_id = $2 AND gm.role IN ('leader', 'co_leader')))`,
                    [groupId, me]
                ).catch(() => ({ rowCount: 0 }));
                return !!rowCount;
            }
            // Finance: the finance role, or someone who can edit the church's finances
            case 'finance': return (await can(a, 'spending', 'approve')) && (a.role === 'finance' || (await can(a, 'financials', 'edit')));
            case 'pastor': return a.role === 'pastor';
            default: return false;
        }
    }

    private async stageUsers(churchId: string, stage: Stage, groupId: string | null): Promise<string[]> {
        if (stage.approver === 'department_leader' && groupId) {
            const { rows } = await pool.query(
                `SELECT DISTINCT COALESCE(u.id, u2.id) AS id FROM groups g LEFT JOIN group_members gm ON gm.group_id = g.id AND gm.role IN ('leader', 'co_leader')
                   LEFT JOIN users u ON u.member_id IN (g.leader_id, gm.member_id) LEFT JOIN members m ON m.id IN (g.leader_id, gm.member_id) LEFT JOIN users u2 ON u2.id = m.user_id
                  WHERE g.id = $1`, [groupId]
            ).catch(() => ({ rows: [] as any[] }));
            return rows.map((r) => r.id).filter(Boolean);
        }
        if (stage.approver === 'pastor') return (await pool.query(`SELECT id FROM users WHERE church_id = $1 AND role = 'pastor' AND COALESCE(is_active, true) LIMIT 10`, [churchId])).rows.map((r) => r.id);
        if (stage.approver === 'admin') return (await pool.query(`SELECT id FROM users WHERE church_id = $1 AND role IN ('admin', 'super_admin') AND COALESCE(is_active, true) LIMIT 10`, [churchId])).rows.map((r) => r.id);
        return usersWith(churchId, 'spending', 'approve', 15);
    }

    async create(a: Actor, body: any) {
        const amount = money(num(body.amount, 1, 1e11, 'Amount'));
        const groupId = body.groupId || null;
        if (groupId) {
            const { rowCount } = await pool.query(`SELECT 1 FROM groups WHERE id = $1 AND church_id = $2`, [groupId, a.churchId]);
            if (!rowCount) throw new AppError('Department not found', 404);
        } else if (!(await can(a, 'spending', 'create'))) {
            throw new AppError('Choose the department this request is for', 400);
        }
        let budgetId = body.budgetId || null;
        if (!budgetId && groupId) {
            const { rows } = await pool.query(`SELECT id FROM budgets WHERE church_id = $1 AND group_id = $2 AND kind = 'expense' AND CURRENT_DATE BETWEEN period_start AND period_end ORDER BY period_start DESC LIMIT 1`, [a.churchId, groupId]);
            budgetId = rows[0]?.id || null;
        }
        const { stages } = await this.settings(a.churchId);
        const applicable = stages.filter((s) => !s.minAmount || amount >= s.minAmount);
        const ref = reference('SPR');
        const { rows } = await pool.query(
            `INSERT INTO spending_requests (church_id, reference, group_id, budget_id, title, description, category, vendor, amount, needed_by, attachments, stages, requested_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13) RETURNING *`,
            [a.churchId, ref, groupId, budgetId, requiredText(body.title, 200, 'What is it for'), text(body.description, 4000), text(body.category, 100), text(body.vendor, 150), amount,
             body.neededBy ? isoDate(body.neededBy, 'Needed by') : null, JSON.stringify(await mediaList(a.churchId, body.attachments, 8)), JSON.stringify(applicable), a.id]
        );
        await this.event(rows[0].id, a, 'submitted', null, null, text(body.description, 500));
        await this.notifyStage(a.churchId, rows[0]);
        return rows[0];
    }

    private async event(id: string, a: Actor, action: string, stage: number | null, label: string | null, note?: string | null) {
        await pool.query(
            `INSERT INTO spending_events (request_id, church_id, stage, stage_label, actor_user_id, actor_name, action, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
            [id, a.churchId, stage, label, a.id, await actorName(a), action, note || null]
        );
        await logAction(a, action === 'approved' ? 'approve' : action === 'rejected' ? 'reject' : 'update', 'spending_request', id, `Spending request ${action}${label ? ` (${label})` : ''}`, undefined, 'expense');
    }

    private async notifyStage(churchId: string, r: any) {
        const stage: Stage | undefined = r.stages[r.current_stage];
        if (!stage) return;
        for (const uid of await this.stageUsers(churchId, stage, r.group_id)) {
            await notifyUser(churchId, uid, `Spending request to approve (${stage.label})`, `${r.reference}: ${r.title} — ${Number(r.amount).toLocaleString()}`, { actionUrl: `/spending/${r.id}`, type: 'spending' });
        }
    }

    async list(a: Actor, q: { status?: string; mine?: boolean; groupId?: string }) {
        const all = (await can(a, 'spending', 'view')) && !q.mine;
        const me = await optionalMember(a);
        const { rows } = await pool.query(
            `SELECT r.*, g.name AS department, b.name AS budget_name, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS requested_by_name
               FROM spending_requests r LEFT JOIN groups g ON g.id = r.group_id LEFT JOIN budgets b ON b.id = r.budget_id LEFT JOIN users u ON u.id = r.requested_by
              WHERE r.church_id = $1 AND ($2::boolean OR r.requested_by = $3
                    OR (r.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM groups gg WHERE gg.id = r.group_id AND (gg.leader_id = $4 OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = gg.id AND gm.member_id = $4 AND gm.role IN ('leader', 'co_leader'))))))
                AND ($5::text IS NULL OR r.status = $5) AND ($6::uuid IS NULL OR r.group_id = $6)
              ORDER BY CASE r.status WHEN 'submitted' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END, r.created_at DESC LIMIT 300`,
            [a.churchId, all, a.id, me, q.status || null, q.groupId || null]
        );
        const out = [];
        for (const r of rows) {
            const stage = r.status === 'submitted' ? r.stages[r.current_stage] : null;
            out.push({ ...r, currentStageLabel: stage?.label || null, canAct: stage ? await this.canApprove(a, stage, r.group_id) && r.requested_by !== a.id : false });
        }
        return { requests: out, canPay: await can(a, 'spending', 'edit'), canSeeAll: all };
    }

    async get(a: Actor, id: string) {
        const { requests } = await this.list(a, {});
        let r = requests.find((x) => x.id === id);
        if (!r) {
            const { rows } = await pool.query(`SELECT * FROM spending_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
            if (!rows[0]) throw new AppError('Request not found', 404);
            const stage = rows[0].status === 'submitted' ? rows[0].stages[rows[0].current_stage] : null;
            if (!stage || !(await this.canApprove(a, stage, rows[0].group_id))) throw new AppError('Request not found', 404);
            r = { ...rows[0], currentStageLabel: stage.label, canAct: rows[0].requested_by !== a.id };
        }
        const { rows: events } = await pool.query(`SELECT * FROM spending_events WHERE request_id = $1 ORDER BY created_at`, [id]);
        return { ...r, events, canPay: await can(a, 'spending', 'edit') };
    }

    async decide(a: Actor, id: string, body: any) {
        const approve = body.decision === 'approve';
        if (!approve && body.decision !== 'reject') throw new AppError('Decision must be approve or reject', 400);
        return tx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM spending_requests WHERE id = $1 AND church_id = $2 FOR UPDATE`, [id, a.churchId]);
            const r = rows[0];
            if (!r) throw new AppError('Request not found', 404);
            if (r.status !== 'submitted') throw new AppError('This request is no longer waiting for approval', 409);
            if (r.requested_by === a.id) throw new AppError('You cannot approve your own request', 403);
            const stage: Stage = r.stages[r.current_stage];
            if (!stage || !(await this.canApprove(a, stage, r.group_id))) throw new AppError(`This stage (${stage?.label}) needs a different approver`, 403);
            // Separation of duties: one person approves at most one stage (admins may override; it is logged)
            if (approve && !['admin', 'super_admin'].includes(a.role)) {
                const { rowCount } = await c.query(`SELECT 1 FROM spending_events WHERE request_id = $1 AND actor_user_id = $2 AND action = 'approved'`, [id, a.id]);
                if (rowCount) throw new AppError('You have already approved an earlier stage of this request — someone else must approve this one', 403);
            }
            const note = text(body.note, 1000);
            if (!approve && !note) throw new AppError('Please give a reason so the department knows what to change', 400);
            const next = r.current_stage + 1;
            const finished = approve && next >= r.stages.length;
            await c.query(`UPDATE spending_requests SET status = $1, current_stage = $2, updated_at = NOW() WHERE id = $3`, [approve ? (finished ? 'approved' : 'submitted') : 'rejected', approve ? next : r.current_stage, id]);
            await c.query(
                `INSERT INTO spending_events (request_id, church_id, stage, stage_label, actor_user_id, actor_name, action, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
                [id, a.churchId, r.current_stage, stage.label, a.id, await actorName(a), approve ? 'approved' : 'rejected', note]
            );
            return { r, approve, finished, next, stage };
        }).then(async ({ r, approve, finished, next, stage }) => {
            await logAction(a, approve ? 'approve' : 'reject', 'spending_request', id, `${stage.label}: ${approve ? 'approved' : 'rejected'} ${r.reference}`, undefined, 'expense');
            if (r.requested_by) {
                await notifyUser(a.churchId, r.requested_by, approve ? (finished ? 'Spending request approved' : `${stage.label} approved your request`) : 'Spending request not approved',
                    `${r.reference}: ${r.title}${!approve && body.note ? ` — ${String(body.note).slice(0, 140)}` : ''}`, { actionUrl: `/spending/${id}` });
            }
            if (approve && !finished) await this.notifyStage(a.churchId, { ...r, current_stage: next });
            if (finished) for (const uid of await usersWith(a.churchId, 'spending', 'edit', 10)) await notifyUser(a.churchId, uid, 'Approved — ready to pay', `${r.reference}: ${r.title} — ${Number(r.amount).toLocaleString()}`, { actionUrl: `/spending/${id}` });
            return this.get(a, id);
        });
    }

    async pay(a: Actor, id: string, body: any) {
        await requireCan(a, 'spending', 'edit');
        await tx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM spending_requests WHERE id = $1 AND church_id = $2 FOR UPDATE`, [id, a.churchId]);
            const r = rows[0];
            if (!r) throw new AppError('Request not found', 404);
            if (r.status !== 'approved') throw new AppError('Only fully approved requests can be paid', 409);
            const amount = money(num(body.amount ?? r.amount, 1, Number(r.amount), 'Amount paid'));
            const { rows: g } = await c.query(`SELECT name FROM groups WHERE id = $1`, [r.group_id]);
            const txId = await recordExpense(c, { churchId: a.churchId, accountId: body.accountId || null, amount, category: r.category || g[0]?.name || 'Department spending', description: `${r.reference} — ${r.title}${g[0] ? ` (${g[0].name})` : ''}`, reference: r.reference, method: text(body.method, 20), userId: a.id });
            await c.query(
                `UPDATE spending_requests SET status = 'paid', paid_amount = $1, paid_at = NOW(), account_id = $2, payment_method = $3, payment_reference = $4, transaction_id = $5, updated_at = NOW() WHERE id = $6`,
                [amount, body.accountId || null, text(body.method, 20), text(body.reference, 120), txId, id]
            );
            await c.query(`INSERT INTO spending_events (request_id, church_id, actor_user_id, actor_name, action, note) VALUES ($1, $2, $3, $4, 'paid', $5)`, [id, a.churchId, a.id, await actorName(a), `Paid ${amount.toLocaleString()}${body.reference ? ` · ref ${body.reference}` : ''}`]);
            if (r.requested_by) await notifyUser(a.churchId, r.requested_by, 'Payment made', `${r.reference}: ${amount.toLocaleString()} has been paid.`, { actionUrl: `/spending/${id}` });
        });
        await logAction(a, 'update', 'spending_request', id, 'Spending request paid', undefined, 'expense');
        return this.get(a, id);
    }

    async cancel(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM spending_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0] || (rows[0].requested_by !== a.id && !(await can(a, 'spending', 'edit')))) throw new AppError('Request not found', 404);
        if (!['submitted', 'approved'].includes(rows[0].status)) throw new AppError('This request can no longer be cancelled', 409);
        await pool.query(`UPDATE spending_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [id]);
        await this.event(id, a, 'cancelled', null, null);
        return { ok: true };
    }

    // ---- Budgets -------------------------------------------------------------------------
    async budgets(a: Actor, year?: number) {
        const y = year || new Date().getFullYear();
        const all = await can(a, 'spending', 'view');
        const me = await optionalMember(a);
        const { rows } = await pool.query(
            `SELECT b.*, g.name AS department,
                    COALESCE((SELECT SUM(paid_amount) FROM spending_requests r WHERE r.budget_id = b.id AND r.status = 'paid'), 0) AS spent,
                    COALESCE((SELECT SUM(amount) FROM spending_requests r WHERE r.budget_id = b.id AND r.status IN ('submitted', 'approved')), 0) AS committed,
                    COALESCE((SELECT ABS(SUM(t.amount)) FROM transactions t WHERE t.church_id = b.church_id AND t.transaction_type = 'expense' AND b.group_id IS NULL AND b.category IS NOT NULL
                              AND LOWER(t.expense_category) = LOWER(b.category) AND t.transaction_date BETWEEN b.period_start AND b.period_end AND COALESCE(t.approval_status, 'approved') = 'approved'
                              AND NOT EXISTS (SELECT 1 FROM spending_requests r WHERE r.transaction_id = t.id)), 0) AS other_spent
               FROM budgets b LEFT JOIN groups g ON g.id = b.group_id
              WHERE b.church_id = $1 AND b.kind = 'expense' AND EXTRACT(YEAR FROM b.period_start) <= $2 AND EXTRACT(YEAR FROM b.period_end) >= $2
                AND ($3::boolean OR (b.group_id IS NOT NULL AND EXISTS (SELECT 1 FROM groups gg WHERE gg.id = b.group_id AND (gg.leader_id = $4 OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = gg.id AND gm.member_id = $4 AND gm.role IN ('leader', 'co_leader'))))))
              ORDER BY g.name NULLS LAST, b.name`,
            [a.churchId, y, all, me]
        );
        return {
            year: y, canEdit: await can(a, 'financials', 'edit'),
            budgets: rows.map((b) => {
                const spent = Number(b.spent) + Number(b.other_spent);
                return { ...b, spent, committed: Number(b.committed), remaining: Number(b.amount) - spent, percent: Number(b.amount) ? Math.round((spent / Number(b.amount)) * 100) : 0 };
            }),
        };
    }

    async saveBudget(a: Actor, body: any, id?: string) {
        await requireCan(a, 'financials', id ? 'edit' : 'create');
        const vals = [requiredText(body.name, 150, 'Name'), text(body.category, 100), body.groupId || null, isoDate(body.periodStart, 'Start'), isoDate(body.periodEnd, 'End'), money(num(body.amount, 0, 1e12, 'Amount')), text(body.notes, 1000)];
        if (vals[4]! < vals[3]!) throw new AppError('The budget must end after it starts', 400);
        if (id) {
            const { rows } = await pool.query(`UPDATE budgets SET name=$1, category=$2, group_id=$3, period_start=$4, period_end=$5, amount=$6, notes=$7, updated_at=NOW() WHERE id=$8 AND church_id=$9 RETURNING *`, [...vals, id, a.churchId]);
            if (!rows[0]) throw new AppError('Budget not found', 404);
            return rows[0];
        }
        const { rows } = await pool.query(`INSERT INTO budgets (name, category, group_id, period_start, period_end, amount, notes, church_id, kind, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'expense',$9) RETURNING *`, [...vals, a.churchId, a.id]);
        await logAction(a, 'create', 'budget', rows[0].id, `Budget ${rows[0].name}: ${rows[0].amount}`, undefined, 'financial');
        return rows[0];
    }

    /** Departments the user can raise requests for (their own; or all for spending admins). */
    async myDepartments(a: Actor) {
        const all = await can(a, 'spending', 'create');
        const me = await optionalMember(a);
        const { rows } = await pool.query(
            `SELECT g.id, g.name FROM groups g WHERE g.church_id = $1 AND ($2::boolean OR g.leader_id = $3 OR EXISTS (SELECT 1 FROM group_members gm WHERE gm.group_id = g.id AND gm.member_id = $3)) ORDER BY g.name LIMIT 200`,
            [a.churchId, all, me]
        );
        return rows;
    }
}

export const spending = new SpendingService();
