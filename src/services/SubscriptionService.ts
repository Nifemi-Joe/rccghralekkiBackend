// src/services/SubscriptionService.ts
// Church plan subscriptions, paid into the platform's own Paystack account
// (100% platform revenue). Paying extends the church's paid period; when a
// period ends the church gets a grace period, then drops to the free plan.
// Nothing is ever deleted when a plan lapses.
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getPaystack } from '@config/paystack';
import { AppError } from '@utils/AppError';
import { platformFees, paystackLocalFee } from '@services/PlatformFees';
import { sendEmailMessage, wrapEmailLayout } from '@services/EmailProvider';

const money = (n: number) => Math.round(n * 100) / 100;

export class SubscriptionService {
    async plans() {
        const fees = await platformFees.get();
        return {
            enabled: fees.subscriptions.enabled,
            currency: fees.currency,
            annualDiscountPercent: fees.subscriptions.annualDiscountPercent,
            plans: fees.subscriptions.plans,
        };
    }

    async status(churchId: string) {
        const { rows } = await pool.query(
            `SELECT subscription_plan, subscription_status, subscription_expires_at, trial_ends_at FROM churches WHERE id = $1`,
            [churchId]
        );
        const c = rows[0];
        if (!c) throw new AppError('Church not found', 404);
        const fees = await platformFees.get();
        const plan = fees.subscriptions.plans.find((p) => p.key === c.subscription_plan) || fees.subscriptions.plans.find((p) => p.monthlyPrice === 0);
        const expires = c.subscription_expires_at ? new Date(c.subscription_expires_at) : null;
        const daysLeft = expires ? Math.ceil((expires.getTime() - Date.now()) / 86_400_000) : null;
        const history = await pool.query(
            `SELECT reference, plan, months, amount, status, period_start, period_end, created_at FROM subscription_payments
              WHERE church_id = $1 ORDER BY created_at DESC LIMIT 24`,
            [churchId]
        );
        return {
            plan: plan?.key || 'free',
            planName: plan?.name || 'Starter',
            status: c.subscription_status,
            expiresAt: expires,
            daysLeft,
            inGrace: c.subscription_status === 'past_due',
            history: history.rows.map((r) => ({ ...r, amount: Number(r.amount) })),
        };
    }

    async quote(planKey: string, months: number) {
        const fees = await platformFees.get();
        if (!fees.subscriptions.enabled) throw new AppError('Subscriptions are not open right now', 400);
        const plan = fees.subscriptions.plans.find((p) => p.key === planKey);
        if (!plan) throw new AppError('Unknown plan', 400);
        if (plan.monthlyPrice <= 0) throw new AppError('This plan is free; nothing to pay', 400);
        months = Math.floor(Number(months));
        if (![1, 3, 6, 12, 24].includes(months)) throw new AppError('Choose 1, 3, 6, 12 or 24 months', 400);
        const discount = months >= 12 ? fees.subscriptions.annualDiscountPercent : 0;
        const amount = Math.ceil(plan.monthlyPrice * months * (1 - discount / 100));
        return { plan: plan.key, planName: plan.name, months, monthlyPrice: plan.monthlyPrice, discountPercent: discount, amount, currency: fees.currency };
    }

    async initialize(user: { id: string; email: string; churchId: string }, planKey: string, months: number) {
        const q = await this.quote(planKey, months);
        const reference = `SUB-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        await pool.query(
            `INSERT INTO subscription_payments (reference, church_id, user_id, plan, months, amount, currency) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [reference, user.churchId, user.id, q.plan, q.months, q.amount, q.currency]
        );
        const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
        const r = await getPaystack().initializeTransaction({
            email: user.email,
            amount: Math.round(q.amount * 100),
            reference,
            callback_url: frontend ? `${frontend}/settings/subscription?reference=${reference}` : undefined,
            channels: ['card', 'bank', 'ussd', 'bank_transfer'],
            metadata: { type: 'subscription', churchId: user.churchId, plan: q.plan, months: q.months, reference },
        });
        if (!r?.status) throw new AppError('Could not start payment with Paystack', 502);
        return { reference, authorizationUrl: r.data.authorization_url, accessCode: r.data.access_code, quote: q };
    }

    async confirm(reference: string, expectedChurchId?: string) {
        const { rows } = await pool.query(`SELECT * FROM subscription_payments WHERE reference = $1`, [reference]);
        const sp = rows[0];
        if (!sp) throw new AppError('Unknown payment reference', 404);
        if (expectedChurchId && sp.church_id !== expectedChurchId) throw new AppError('Payment does not belong to this church', 403);
        if (sp.status === 'success') return { status: 'success', alreadyProcessed: true, periodEnd: sp.period_end };

        const v = await getPaystack().verifyTransaction(reference);
        const data = v?.data;
        if (!v?.status || !data) throw new AppError('Could not verify payment', 502);
        if (data.status !== 'success') {
            if (['failed', 'abandoned'].includes(data.status)) await pool.query(`UPDATE subscription_payments SET status = $2, updated_at = NOW() WHERE reference = $1 AND status = 'initialized'`, [reference, data.status]);
            return { status: data.status };
        }
        if (Number(data.amount) < Math.round(Number(sp.amount) * 100) || (data.currency && data.currency !== sp.currency)) {
            throw new AppError('Payment amount does not match; contact support', 409);
        }
        const fee = data.fees !== undefined && data.fees !== null ? Number(data.fees) / 100 : paystackLocalFee(Number(sp.amount));
        const client = await pool.connect();
        let periodEnd: Date;
        try {
            await client.query('BEGIN');
            const locked = await client.query(`SELECT status FROM subscription_payments WHERE reference = $1 FOR UPDATE`, [reference]);
            if (locked.rows[0]?.status === 'success') {
                await client.query('ROLLBACK');
                return { status: 'success', alreadyProcessed: true };
            }
            const church = (await client.query(`SELECT subscription_plan, subscription_expires_at FROM churches WHERE id = $1 FOR UPDATE`, [sp.church_id])).rows[0];
            // Same plan: extend from the current end date. Different plan: start now.
            const currentEnd = church?.subscription_expires_at ? new Date(church.subscription_expires_at) : null;
            const start = church?.subscription_plan === sp.plan && currentEnd && currentEnd > new Date() ? currentEnd : new Date();
            periodEnd = new Date(start);
            periodEnd.setMonth(periodEnd.getMonth() + Number(sp.months));
            await client.query(
                `UPDATE subscription_payments SET status = 'success', paystack_fee = $2, period_start = $3, period_end = $4, processed_at = NOW(), updated_at = NOW() WHERE reference = $1`,
                [reference, fee, start, periodEnd]
            );
            await client.query(
                `UPDATE churches SET subscription_plan = $2, subscription_status = 'active', subscription_expires_at = $3, updated_at = NOW() WHERE id = $1`,
                [sp.church_id, sp.plan, periodEnd]
            );
            await client.query(
                `INSERT INTO platform_revenue (stream, reference, church_id, gross_amount, revenue_amount, paystack_fee, currency, description)
                 VALUES ('subscription', $1, $2, $3, $3, $4, $5, $6) ON CONFLICT (stream, reference) DO NOTHING`,
                [reference, sp.church_id, Number(sp.amount), fee, sp.currency, `${sp.plan} plan, ${sp.months} month(s)`]
            );
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
        await pool.query(
            `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url)
             VALUES ($1,$2,'payment_received','Subscription active',$3,'navigate','/settings/subscription')`,
            [sp.church_id, sp.user_id, `Your plan is paid up to ${periodEnd.toDateString()}.`]
        ).catch(() => undefined);
        return { status: 'success', alreadyProcessed: false, periodEnd };
    }

    /** Daily: reminders 7/3/1 days before expiry, grace period, then free plan. */
    async runLifecycle(): Promise<void> {
        const fees = await platformFees.get();
        const grace = fees.subscriptions.graceDays;
        const { rows } = await pool.query(
            `SELECT id, name, email, subscription_plan, subscription_status, subscription_expires_at,
                    CEIL(EXTRACT(EPOCH FROM (subscription_expires_at - NOW())) / 86400)::int AS days
               FROM churches WHERE subscription_expires_at IS NOT NULL AND subscription_plan <> 'free' AND deleted_at IS NULL`
        );
        for (const c of rows) {
            const days = Number(c.days);
            if ([7, 3, 1].includes(days) && c.subscription_status === 'active') {
                await this.remind(c, `Your ${c.subscription_plan} plan renews in ${days} day${days === 1 ? '' : 's'}`, 'Renew on Settings → Subscription to keep every feature running.');
            }
            if (days <= 0 && c.subscription_status === 'active') {
                await pool.query(`UPDATE churches SET subscription_status = 'past_due', updated_at = NOW() WHERE id = $1`, [c.id]);
                await this.remind(c, 'Your plan has ended', `You have ${grace} days to renew before the church moves to the free Starter plan. No data is deleted.`);
            }
            if (days <= -grace && c.subscription_status === 'past_due') {
                await pool.query(`UPDATE churches SET subscription_plan = 'free', subscription_status = 'canceled', updated_at = NOW() WHERE id = $1`, [c.id]);
                await this.remind(c, 'Your church is now on the free plan', 'Everything you recorded is still there. Renew any time to switch paid features back on.');
                logger.info(`Church ${c.id} moved to the free plan after the grace period`);
            }
        }
        // Abandon stale checkouts and recover missed webhooks
        const pending = await pool.query(
            `SELECT reference FROM subscription_payments WHERE status = 'initialized' AND created_at < NOW() - INTERVAL '10 minutes' AND created_at > NOW() - INTERVAL '3 days' LIMIT 50`
        );
        for (const p of pending.rows) await this.confirm(p.reference).catch(() => undefined);
        await pool.query(`UPDATE subscription_payments SET status = 'abandoned', updated_at = NOW() WHERE status = 'initialized' AND created_at < NOW() - INTERVAL '3 days'`);
    }

    private async remind(church: any, title: string, body: string) {
        const admins = await pool.query(`SELECT id, email, first_name FROM users WHERE church_id = $1 AND role IN ('admin', 'super_admin') AND COALESCE(is_active, true)`, [church.id]);
        for (const u of admins.rows) {
            await pool.query(
                `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url) VALUES ($1,$2,'system',$3,$4,'navigate','/settings/subscription')`,
                [church.id, u.id, title, body]
            ).catch(() => undefined);
            if (u.email) {
                await sendEmailMessage({ to: u.email, toName: u.first_name, subject: title, html: wrapEmailLayout(`<p>${title}.</p><p>${body}</p>`, { churchName: church.name }) }).catch(() => undefined);
            }
        }
    }
}

export const subscriptionService = new SubscriptionService();

/** Platform revenue across every stream. */
export async function platformRevenueReport(from?: string, to?: string) {
    const f = from && /^\d{4}-\d{2}-\d{2}$/.test(from) ? from : '1900-01-01';
    const t = to && /^\d{4}-\d{2}-\d{2}$/.test(to) ? to : '9999-12-31';
    const [byStream, monthly, topChurches, recent] = await Promise.all([
        pool.query(
            `SELECT stream, COUNT(*)::int AS payments, COALESCE(SUM(gross_amount), 0) AS gross, COALESCE(SUM(revenue_amount), 0) AS revenue,
                    COALESCE(SUM(paystack_fee), 0) AS fees
               FROM platform_revenue WHERE occurred_at::date BETWEEN $1::date AND $2::date GROUP BY stream ORDER BY stream`,
            [f, t]
        ),
        pool.query(
            `SELECT TO_CHAR(DATE_TRUNC('month', occurred_at), 'YYYY-MM') AS month, stream, COALESCE(SUM(revenue_amount - paystack_fee), 0) AS net
               FROM platform_revenue WHERE occurred_at > DATE_TRUNC('month', NOW()) - INTERVAL '11 months'
              GROUP BY 1, 2 ORDER BY 1`
        ),
        pool.query(
            `SELECT r.church_id, c.name, COALESCE(SUM(r.revenue_amount - r.paystack_fee), 0) AS net
               FROM platform_revenue r LEFT JOIN churches c ON c.id = r.church_id
              WHERE r.occurred_at::date BETWEEN $1::date AND $2::date GROUP BY r.church_id, c.name ORDER BY net DESC LIMIT 10`,
            [f, t]
        ),
        pool.query(
            `SELECT r.stream, r.reference, r.gross_amount, r.revenue_amount, r.paystack_fee, r.description, r.occurred_at, c.name AS church_name
               FROM platform_revenue r LEFT JOIN churches c ON c.id = r.church_id ORDER BY r.occurred_at DESC LIMIT 50`
        ),
    ]);
    const streams = byStream.rows.map((r) => ({ stream: r.stream, payments: r.payments, gross: Number(r.gross), revenue: Number(r.revenue), fees: Number(r.fees), net: money(Number(r.revenue) - Number(r.fees)) }));
    return {
        from: f === '1900-01-01' ? null : f,
        to: t === '9999-12-31' ? null : t,
        streams,
        totals: {
            gross: money(streams.reduce((a, s) => a + s.gross, 0)),
            revenue: money(streams.reduce((a, s) => a + s.revenue, 0)),
            fees: money(streams.reduce((a, s) => a + s.fees, 0)),
            net: money(streams.reduce((a, s) => a + s.net, 0)),
        },
        monthly: monthly.rows.map((r) => ({ month: r.month, stream: r.stream, net: Number(r.net) })),
        topChurches: topChurches.rows.map((r) => ({ churchId: r.church_id, name: r.name, net: Number(r.net) })),
        recent: recent.rows.map((r) => ({ ...r, gross_amount: Number(r.gross_amount), revenue_amount: Number(r.revenue_amount), paystack_fee: Number(r.paystack_fee) })),
    };
}
