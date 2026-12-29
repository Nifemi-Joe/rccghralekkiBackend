// src/services/ministry/WelfareService.ts
// Welfare and benevolence. Members apply for help (school fees, rent, medical …);
// the welfare committee votes; once enough approvals are in, the request is
// approved and finance records the payment as a church expense. Every step is
// written to welfare_events (and the audit trail), so decisions can be explained.
// Requests are confidential: only the applicant and welfare reviewers can see them.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, money, num, requireCan, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { actorName, churchSettings, logAction, mediaList, oneOf, optionalMember, recordExpense, reference, saveSetting, tx, usersWith } from './common';

const CATEGORIES = ['school_fees', 'rent', 'medical', 'food', 'business', 'bereavement', 'other'] as const;
export const WELFARE_LABELS: Record<string, string> = { school_fees: 'School fees', rent: 'Rent', medical: 'Medical bills', food: 'Food', business: 'Business support', bereavement: 'Bereavement', other: 'Other' };

class WelfareService {
    async settings(churchId: string) {
        const s = await churchSettings(churchId);
        return { requiredApprovals: Math.max(1, Math.min(9, Number(s.welfare?.requiredApprovals) || 2)), maxAmount: Number(s.welfare?.maxAmount) || null, intro: s.welfare?.intro || null };
    }

    async saveSettings(a: Actor, body: any) {
        await requireCan(a, 'settings', 'edit');
        const v = { requiredApprovals: num(body.requiredApprovals ?? 2, 1, 9, 'Approvals needed'), maxAmount: body.maxAmount ? num(body.maxAmount, 1, 1e10, 'Maximum amount') : null, intro: text(body.intro, 1000) };
        await saveSetting(a.churchId, 'welfare', v);
        return v;
    }

    async apply(a: Actor, body: any) {
        const memberId = await optionalMember(a);
        const onBehalf = body.memberId && body.memberId !== memberId;
        if (onBehalf) await requireCan(a, 'welfare', 'create');
        const forMember = onBehalf ? String(body.memberId) : memberId;
        let name = text(body.applicantName, 150);
        let phone = text(body.applicantPhone, 40);
        if (forMember) {
            const { rows } = await pool.query(`SELECT first_name, last_name, phone FROM members WHERE id = $1 AND church_id = $2`, [forMember, a.churchId]);
            if (!rows[0]) throw new AppError('Member not found', 404);
            name = name || `${rows[0].first_name} ${rows[0].last_name}`;
            phone = phone || rows[0].phone;
        }
        if (!name) name = await actorName(a);
        const amount = money(num(body.amount, 1, 1e10, 'Amount'));
        const s = await this.settings(a.churchId);
        if (s.maxAmount && amount > s.maxAmount) throw new AppError(`The most you can request at once is ${s.maxAmount.toLocaleString()}`, 400);
        const { rows: open } = await pool.query(`SELECT COUNT(*)::int AS n FROM welfare_requests WHERE church_id = $1 AND user_id = $2 AND status IN ('submitted', 'under_review')`, [a.churchId, a.id]);
        if (!onBehalf && open[0].n >= 2) throw new AppError('You already have requests waiting for a decision. Please wait for them first.', 409);
        const attachments = await mediaList(a.churchId, body.attachments, 6);
        const ref = reference('WEL');
        const { rows } = await pool.query(
            `INSERT INTO welfare_requests (church_id, reference, member_id, user_id, applicant_name, applicant_phone, category, amount_requested, reason, attachments, submitted_by)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
            [a.churchId, ref, forMember, onBehalf ? null : a.id, name, phone, oneOf(body.category, CATEGORIES, 'Category'), amount, requiredText(body.reason, 4000, 'Reason'), JSON.stringify(attachments), a.id]
        );
        await this.event(rows[0].id, a, 'submitted', { amount, note: onBehalf ? 'Submitted on behalf of the member' : null });
        for (const uid of await usersWith(a.churchId, 'welfare', 'approve')) {
            await notifyUser(a.churchId, uid, 'New welfare request', `${ref}: ${WELFARE_LABELS[rows[0].category]} — ${amount.toLocaleString()}`, { actionUrl: `/welfare/${rows[0].id}`, type: 'welfare' });
        }
        return rows[0];
    }

    private async event(requestId: string, a: Actor, action: string, extra: { vote?: string; amount?: number; note?: string | null } = {}) {
        const { rows } = await pool.query(`SELECT church_id FROM welfare_requests WHERE id = $1`, [requestId]);
        await pool.query(
            `INSERT INTO welfare_events (request_id, church_id, actor_user_id, actor_name, action, vote, amount, note) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (request_id, actor_user_id) WHERE action = 'vote' DO UPDATE SET vote = EXCLUDED.vote, note = EXCLUDED.note, created_at = NOW()`,
            [requestId, rows[0].church_id, a.id, await actorName(a), action, extra.vote || null, extra.amount ?? null, extra.note || null]
        );
        await logAction(a, action === 'vote' ? (extra.vote === 'approve' ? 'approve' : 'reject') : 'update', 'welfare_request', requestId, `Welfare: ${action}${extra.vote ? ` (${extra.vote})` : ''}`, extra, 'financial');
    }

    async list(a: Actor, q: { status?: string; mine?: boolean; category?: string }) {
        const reviewer = await can(a, 'welfare', 'view');
        const mine = q.mine || !reviewer;
        const { rows } = await pool.query(
            `SELECT w.*, (SELECT COUNT(*) FILTER (WHERE vote = 'approve') FROM welfare_events e WHERE e.request_id = w.id AND e.action = 'vote')::int AS approvals,
                    (SELECT COUNT(*) FILTER (WHERE vote = 'decline') FROM welfare_events e WHERE e.request_id = w.id AND e.action = 'vote')::int AS declines,
                    (SELECT vote FROM welfare_events e WHERE e.request_id = w.id AND e.action = 'vote' AND e.actor_user_id = $2) AS my_vote
               FROM welfare_requests w
              WHERE w.church_id = $1 AND ($3::boolean = false OR w.user_id = $2 OR w.submitted_by = $2)
                AND ($4::text IS NULL OR w.status = $4) AND ($5::text IS NULL OR w.category = $5)
              ORDER BY CASE WHEN w.status IN ('submitted', 'under_review') THEN 0 WHEN w.status = 'approved' THEN 1 ELSE 2 END, w.created_at DESC LIMIT 300`,
            [a.churchId, a.id, mine, q.status || null, q.category || null]
        );
        const s = await this.settings(a.churchId);
        const totals = reviewer && !q.mine ? (await pool.query(
            `SELECT COALESCE(SUM(amount_paid) FILTER (WHERE paid_at >= date_trunc('year', NOW())), 0) AS paid_this_year,
                    COUNT(*) FILTER (WHERE status IN ('submitted', 'under_review'))::int AS waiting,
                    COUNT(*) FILTER (WHERE status = 'approved')::int AS to_pay
               FROM welfare_requests WHERE church_id = $1`, [a.churchId])).rows[0] : null;
        return { requests: rows, requiredApprovals: s.requiredApprovals, canReview: reviewer, canVote: await can(a, 'welfare', 'approve'), canPay: await can(a, 'welfare', 'edit'), totals, intro: s.intro };
    }

    async get(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM welfare_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const r = rows[0];
        if (!r) throw new AppError('Request not found', 404);
        const reviewer = await can(a, 'welfare', 'view');
        if (!reviewer && r.user_id !== a.id && r.submitted_by !== a.id) throw new AppError('Request not found', 404);
        const { rows: events } = await pool.query(`SELECT action, vote, amount, note, created_at, ${reviewer ? 'actor_name' : `CASE WHEN action = 'vote' THEN 'Committee member' ELSE actor_name END AS actor_name`} FROM welfare_events WHERE request_id = $1 ORDER BY created_at`, [id]);
        const s = await this.settings(a.churchId);
        return { ...r, events: reviewer ? events : events.filter((e) => e.action !== 'vote'), requiredApprovals: s.requiredApprovals, canVote: await can(a, 'welfare', 'approve'), canPay: await can(a, 'welfare', 'edit') };
    }

    async vote(a: Actor, id: string, body: any) {
        await requireCan(a, 'welfare', 'approve');
        const vote = oneOf(body.vote, ['approve', 'decline'] as const, 'Vote');
        const { rows } = await pool.query(`SELECT * FROM welfare_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const r = rows[0];
        if (!r) throw new AppError('Request not found', 404);
        if (!['submitted', 'under_review'].includes(r.status)) throw new AppError('A decision has already been made on this request', 409);
        if (r.user_id === a.id) throw new AppError('You cannot vote on your own request', 403);
        const amount = vote === 'approve' && body.amount ? money(num(body.amount, 1, 1e10, 'Amount')) : undefined;
        await this.event(id, a, 'vote', { vote, amount, note: text(body.note, 1000) });
        const { rows: v } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE vote = 'approve')::int AS yes, COUNT(*) FILTER (WHERE vote = 'decline')::int AS no,
                    MIN(amount) FILTER (WHERE vote = 'approve' AND amount IS NOT NULL) AS lowest
               FROM welfare_events WHERE request_id = $1 AND action = 'vote'`, [id]);
        const s = await this.settings(a.churchId);
        let status = 'under_review';
        if (v[0].yes >= s.requiredApprovals) status = 'approved';
        else if (v[0].no >= s.requiredApprovals) status = 'declined';
        if (status !== 'under_review') {
            const approved = status === 'approved' ? money(Math.min(Number(r.amount_requested), Number(v[0].lowest || r.amount_requested))) : null;
            await pool.query(`UPDATE welfare_requests SET status = $1, amount_approved = $2, decided_at = NOW(), decision_note = $3, updated_at = NOW() WHERE id = $4`, [status, approved, text(body.note, 1000), id]);
            await this.event(id, a, status, { amount: approved ?? undefined, note: `Decided by committee: ${v[0].yes} approve, ${v[0].no} decline` });
            if (r.user_id) {
                await notifyUser(a.churchId, r.user_id, status === 'approved' ? 'Your welfare request was approved' : 'About your welfare request',
                    status === 'approved' ? `${r.reference}: the church has approved ${approved?.toLocaleString()}. Finance will contact you about payment.` : `${r.reference}: the committee could not approve this request at this time. The pastorate is available if you would like to talk.`,
                    { actionUrl: `/welfare/${id}`, type: 'welfare' });
            }
            if (status === 'approved') for (const uid of await usersWith(a.churchId, 'welfare', 'edit')) await notifyUser(a.churchId, uid, 'Welfare payment to make', `${r.reference}: ${approved?.toLocaleString()} approved for ${r.applicant_name}`, { actionUrl: `/welfare/${id}` });
        } else {
            await pool.query(`UPDATE welfare_requests SET status = 'under_review', updated_at = NOW() WHERE id = $1 AND status = 'submitted'`, [id]);
        }
        return this.get(a, id);
    }

    async pay(a: Actor, id: string, body: any) {
        await requireCan(a, 'welfare', 'edit');
        return tx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM welfare_requests WHERE id = $1 AND church_id = $2 FOR UPDATE`, [id, a.churchId]);
            const r = rows[0];
            if (!r) throw new AppError('Request not found', 404);
            if (r.status !== 'approved') throw new AppError('Only approved requests can be paid', 409);
            const amount = money(num(body.amount ?? r.amount_approved, 1, Number(r.amount_approved) || 1e10, 'Amount paid'));
            const method = text(body.method, 20) || 'bank_transfer';
            const txId = await recordExpense(c, { churchId: a.churchId, accountId: body.accountId || null, amount, category: 'Welfare', description: `Welfare ${r.reference} — ${WELFARE_LABELS[r.category]}`, reference: r.reference, method, userId: a.id });
            await c.query(
                `UPDATE welfare_requests SET status = 'paid', amount_paid = $1, paid_at = NOW(), payment_method = $2, payment_reference = $3, transaction_id = $4, updated_at = NOW() WHERE id = $5`,
                [amount, method, text(body.reference, 120), txId, id]
            );
            await c.query(`INSERT INTO welfare_events (request_id, church_id, actor_user_id, actor_name, action, amount, note) VALUES ($1, $2, $3, $4, 'paid', $5, $6)`, [id, a.churchId, a.id, await actorName(a), amount, text(body.note, 500)]);
            await logAction(a, 'update', 'welfare_request', id, `Welfare ${r.reference} paid: ${amount}`, { amount, method }, 'financial');
            if (r.user_id) await notifyUser(a.churchId, r.user_id, 'Welfare payment sent', `${r.reference}: ${amount.toLocaleString()} has been paid. God bless you.`, { actionUrl: `/welfare/${id}` });
            return { ok: true, transactionId: txId };
        });
    }

    async cancel(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM welfare_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const r = rows[0];
        if (!r) throw new AppError('Request not found', 404);
        if (r.user_id !== a.id && r.submitted_by !== a.id && !(await can(a, 'welfare', 'edit'))) throw new AppError('Request not found', 404);
        if (!['submitted', 'under_review', 'approved'].includes(r.status)) throw new AppError('This request can no longer be cancelled', 409);
        await pool.query(`UPDATE welfare_requests SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [id]);
        await this.event(id, a, 'cancelled');
        return { ok: true };
    }
}

export const welfare = new WelfareService();
