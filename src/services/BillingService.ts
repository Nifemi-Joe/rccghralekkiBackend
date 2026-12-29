// src/services/BillingService.ts
// Reseller billing for messaging units.
//
//   provider cost (Sendchamp, per unit)  ──►  + your markup %  ──►  price per unit the church sees
//   church pays via Paystack (into YOUR Paystack balance)
//   webhook/verify credits the church's units exactly once
//   the provider's share is recorded in provider_settlements as "owed"
//   you settle it (manually after topping up Sendchamp, or automatically via a
//   Paystack Transfer to the provider's funding account) and keep the margin.
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getPaystack } from '@config/paystack';
import { getSendchamp } from '@config/sendchamp';
import { AppError } from '@utils/AppError';
import { Channel, CHANNELS, creditUnits, getBalances } from '@services/UnitLedger';
import { platformSettings } from '@services/PlatformSettingsService';

export interface ChannelPricingConfig {
    provider: string;
    providerCost: number;       // what the provider charges you per unit
    markupPercent: number;      // your margin on top of provider cost
    minUnits: number;
    autoSyncCost: boolean;      // use the cost observed from provider balance deltas
    enabled: boolean;
}

export interface PricingConfig {
    currency: string;
    channels: Record<Channel, ChannelPricingConfig>;
    volumeDiscounts: Array<{ minUnits: number; discountPercent: number }>;
    paystackFeeMode: 'customer' | 'absorb';
    bundles: number[];
}

export const DEFAULT_PRICING: PricingConfig = {
    currency: 'NGN',
    channels: {
        sms: { provider: 'sendchamp', providerCost: 2.5, markupPercent: 60, minUnits: 100, autoSyncCost: true, enabled: true },
        whatsapp: { provider: 'sendchamp', providerCost: 5, markupPercent: 50, minUnits: 50, autoSyncCost: true, enabled: true },
        // Email is sent free on Brevo's plan; enable selling it only if you turn on email billing
        email: { provider: 'zoho_cpaas', providerCost: 0.05, markupPercent: 100, minUnits: 1000, autoSyncCost: false, enabled: false },
        voice: { provider: 'sendchamp', providerCost: 15, markupPercent: 45, minUnits: 20, autoSyncCost: false, enabled: false },
    },
    // Discounts come out of YOUR margin only — never below provider cost
    volumeDiscounts: [
        { minUnits: 5000, discountPercent: 5 },
        { minUnits: 20000, discountPercent: 10 },
        { minUnits: 100000, discountPercent: 15 },
    ],
    paystackFeeMode: 'customer',
    bundles: [500, 1000, 2500, 5000, 10000, 25000],
};

const money = (n: number) => Math.round(n * 100) / 100;

/** Paystack local card fee: 1.5% + ₦100 (₦100 waived under ₦2,500), capped at ₦2,000. */
export const paystackFee = (amount: number): number => {
    const fee = amount * 0.015 + (amount >= 2500 ? 100 : 0);
    return money(Math.min(fee, 2000));
};

/** Gross-up so that after Paystack's fee you still receive `net`. */
const grossUpForFee = (net: number): number => {
    let gross = net;
    for (let i = 0; i < 5; i++) gross = net + paystackFee(gross);
    return Math.ceil(gross);
};

/** Which upstream provider a channel's units are settled with. */
export const providerForChannel = (channel: string): string => {
    if (channel === 'email') return process.env.ZOHO_CPAAS_MAIL_TOKEN ? 'zoho_cpaas' : process.env.BREVO_API_KEY ? 'brevo' : 'smtp';
    if (channel === 'whatsapp') return process.env.ZOHO_CPAAS_WHATSAPP_TOKEN ? 'zoho_cpaas' : 'sendchamp';
    if (channel === 'voice') return process.env.ZOHO_CPAAS_VOICE_TOKEN ? 'zoho_cpaas' : 'sendchamp';
    return 'sendchamp';
};

export class BillingService {
    async getConfig(): Promise<PricingConfig> {
        const stored = await platformSettings.get<Partial<PricingConfig> | null>('channel_pricing', null);
        if (!stored) return JSON.parse(JSON.stringify(DEFAULT_PRICING));
        return {
            ...DEFAULT_PRICING,
            ...stored,
            channels: Object.fromEntries(
                CHANNELS.map((c) => {
                    const merged = { ...DEFAULT_PRICING.channels[c], ...((stored.channels as any)?.[c] || {}) };
                    // The provider is decided by what is configured, not stored
                    merged.provider = providerForChannel(c);
                    return [c, merged];
                })
            ) as Record<Channel, ChannelPricingConfig>,
        };
    }

    async saveConfig(config: Partial<PricingConfig>, userId: string): Promise<PricingConfig> {
        const current = await this.getConfig();
        const next: PricingConfig = {
            ...current,
            ...config,
            channels: Object.fromEntries(
                CHANNELS.map((c) => {
                    const incoming = (config.channels as any)?.[c] || {};
                    const merged = { ...current.channels[c], ...incoming };
                    merged.providerCost = Math.max(0, Number(merged.providerCost) || 0);
                    merged.markupPercent = Math.min(500, Math.max(0, Number(merged.markupPercent) || 0));
                    merged.minUnits = Math.max(1, parseInt(merged.minUnits, 10) || 1);
                    return [c, merged];
                })
            ) as Record<Channel, ChannelPricingConfig>,
            volumeDiscounts: (config.volumeDiscounts || current.volumeDiscounts)
                .map((d) => ({ minUnits: Math.max(1, parseInt(String(d.minUnits), 10) || 1), discountPercent: Math.min(90, Math.max(0, Number(d.discountPercent) || 0)) }))
                .sort((a, b) => a.minUnits - b.minUnits),
        };
        await platformSettings.set('channel_pricing', next, userId);
        return next;
    }

    async effectiveProviderCost(channel: Channel): Promise<{ cost: number; source: 'observed' | 'configured' }> {
        const config = await this.getConfig();
        const ch = config.channels[channel];
        if (ch.autoSyncCost && (channel === 'sms' || channel === 'whatsapp')) {
            const observed = await platformSettings.get<any>(`provider_observed_${channel}`, null);
            if (observed?.costPerUnit && observed.samples >= 3) return { cost: Number(observed.costPerUnit), source: 'observed' };
        }
        return { cost: ch.providerCost, source: 'configured' };
    }

    async unitPrice(channel: Channel) {
        const config = await this.getConfig();
        const { cost, source } = await this.effectiveProviderCost(channel);
        const markup = config.channels[channel].markupPercent;
        return { providerCost: cost, costSource: source, markupPercent: markup, sellPrice: money(cost * (1 + markup / 100)) };
    }

    async quote(channel: Channel, units: number) {
        if (!CHANNELS.includes(channel)) throw new AppError('Invalid channel', 400);
        const config = await this.getConfig();
        const ch = config.channels[channel];
        if (!ch.enabled) throw new AppError(`${channel.toUpperCase()} units are not on sale right now`, 400);
        units = Math.floor(Number(units));
        if (!Number.isFinite(units) || units < ch.minUnits) throw new AppError(`Minimum purchase is ${ch.minUnits} ${channel.toUpperCase()} units`, 400);
        if (units > 5_000_000) throw new AppError('Maximum single purchase is 5,000,000 units', 400);

        const price = await this.unitPrice(channel);
        const providerCostTotal = money(units * price.providerCost);
        const listMargin = money(units * (price.sellPrice - price.providerCost));
        const tier = [...config.volumeDiscounts].reverse().find((d) => units >= d.minUnits);
        const discount = tier ? money(listMargin * (tier.discountPercent / 100)) : 0;
        const subtotal = money(providerCostTotal + listMargin - discount);
        // Paystack minimum charge is ₦100
        const net = Math.max(subtotal, 100);
        const total = config.paystackFeeMode === 'customer' ? grossUpForFee(net) : Math.ceil(net);
        const fee = config.paystackFeeMode === 'customer' ? money(total - net) : paystackFee(total);

        return {
            channel,
            units,
            currency: config.currency,
            providerCostPerUnit: price.providerCost,
            costSource: price.costSource,
            markupPercent: price.markupPercent,
            pricePerUnit: price.sellPrice,
            effectivePricePerUnit: money(total / units),
            providerCostTotal,
            platformMargin: money(listMargin - discount - (config.paystackFeeMode === 'absorb' ? fee : 0)),
            discountPercent: tier?.discountPercent || 0,
            discount,
            subtotal,
            paystackFee: fee,
            paystackFeeMode: config.paystackFeeMode,
            total,
        };
    }

    /** Church-facing price list (no provider cost or margin exposed). */
    async publicPricing() {
        const config = await this.getConfig();
        const channels: any[] = [];
        for (const c of CHANNELS) {
            if (!config.channels[c].enabled) continue;
            const price = await this.unitPrice(c);
            const bundles = [];
            for (const units of config.bundles.filter((b) => b >= config.channels[c].minUnits)) {
                const q = await this.quote(c, units);
                bundles.push({ units, total: q.total, effectivePricePerUnit: q.effectivePricePerUnit, discountPercent: q.discountPercent });
            }
            channels.push({ channel: c, pricePerUnit: price.sellPrice, minUnits: config.channels[c].minUnits, bundles });
        }
        return { currency: config.currency, channels, volumeDiscounts: config.volumeDiscounts, paystackFeeMode: config.paystackFeeMode };
    }

    // ------------------------------------------------------------------
    // Purchases
    // ------------------------------------------------------------------
    async initializePurchase(user: { id: string; email: string; churchId: string }, channel: Channel, units: number, callbackUrl?: string) {
        const q = await this.quote(channel, units);
        const reference = `UNITS-${channel.toUpperCase()}-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
        await pool.query(
            `INSERT INTO payment_intents (reference, church_id, user_id, channel, units, bonus_units, amount, provider_cost, platform_margin, paystack_fee, currency, status, pricing_snapshot)
             VALUES ($1,$2,$3,$4,$5,0,$6,$7,$8,$9,$10,'initialized',$11)`,
            [reference, user.churchId, user.id, channel, q.units, q.total, q.providerCostTotal, q.platformMargin, q.paystackFee, q.currency, JSON.stringify(q)]
        );

        const paystack = getPaystack();
        const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
        const response = await paystack.initializeTransaction({
            email: user.email,
            amount: Math.round(q.total * 100),
            reference,
            callback_url: callbackUrl || (frontend ? `${frontend}/wallet?reference=${reference}` : undefined),
            metadata: { type: 'unit_purchase', churchId: user.churchId, userId: user.id, channel, units: q.units, reference },
            channels: ['card', 'bank', 'ussd', 'bank_transfer'],
        });
        if (!response?.status) throw new AppError('Could not start payment with Paystack', 502);
        return { reference, authorizationUrl: response.data.authorization_url, accessCode: response.data.access_code, quote: q, publicKey: paystack.publicKey };
    }

    /** Verify with Paystack and credit exactly once (safe to call from webhook and redirect). */
    async confirmPayment(reference: string, expectedChurchId?: string) {
        const { rows } = await pool.query(`SELECT * FROM payment_intents WHERE reference = $1`, [reference]);
        const intent = rows[0];
        if (!intent) throw new AppError('Unknown payment reference', 404);
        if (expectedChurchId && intent.church_id !== expectedChurchId) throw new AppError('Payment does not belong to this church', 403);
        if (intent.status === 'success') return { status: 'success', alreadyProcessed: true, units: intent.units, channel: intent.channel, balances: await getBalances(intent.church_id) };

        const paystack = getPaystack();
        const verification = await paystack.verifyTransaction(reference);
        const data = verification?.data;
        if (!verification?.status || !data) throw new AppError('Could not verify payment', 502);

        if (data.status !== 'success') {
            if (['failed', 'abandoned'].includes(data.status)) {
                await pool.query(`UPDATE payment_intents SET status = $2, updated_at = NOW() WHERE reference = $1 AND status = 'initialized'`, [reference, data.status]);
            }
            return { status: data.status, alreadyProcessed: false, units: 0, channel: intent.channel };
        }

        const expectedKobo = Math.round(Number(intent.amount) * 100);
        if (Number(data.amount) < expectedKobo || (data.currency && data.currency !== intent.currency)) {
            logger.error(`Payment ${reference} amount/currency mismatch: got ${data.amount} ${data.currency}, expected ${expectedKobo} ${intent.currency}`);
            throw new AppError('Payment amount does not match the quote; contact support', 409);
        }

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const { rows: locked } = await client.query(`SELECT status FROM payment_intents WHERE reference = $1 FOR UPDATE`, [reference]);
            if (locked[0]?.status === 'success') {
                await client.query('ROLLBACK');
                return { status: 'success', alreadyProcessed: true, units: intent.units, channel: intent.channel, balances: await getBalances(intent.church_id) };
            }
            const actualFee = data.fees !== undefined && data.fees !== null ? Number(data.fees) / 100 : Number(intent.paystack_fee);
            await client.query(
                `UPDATE payment_intents SET status = 'success', processed_at = NOW(), paystack_fee = $2, updated_at = NOW() WHERE reference = $1`,
                [reference, actualFee]
            );
            await creditUnits(intent.church_id, intent.channel, Number(intent.units) + Number(intent.bonus_units || 0), {
                type: 'credit',
                reference,
                description: `Purchased ${intent.units} ${String(intent.channel).toUpperCase()} units`,
                amount: Number(intent.amount),
                paymentMethod: 'paystack',
                paymentReference: reference,
                userId: intent.user_id,
                metadata: { channel: data.channel, paidAt: data.paid_at },
            }, client);
            await client.query(
                `INSERT INTO platform_revenue (stream, reference, church_id, gross_amount, revenue_amount, paystack_fee, currency, description)
                 VALUES ('unit_margin', $1, $2, $3, $4, $5, $6, $7) ON CONFLICT (stream, reference) DO NOTHING`,
                [reference, intent.church_id, Number(intent.amount), Math.max(0, Number(intent.amount) - Number(intent.provider_cost)), actualFee, intent.currency || 'NGN', `${intent.units} ${String(intent.channel).toUpperCase()} units`]
            );
            if (Number(intent.provider_cost) > 0) {
                const config = await this.getConfig();
                await client.query(
                    `INSERT INTO provider_settlements (provider, channel, payment_reference, church_id, units, amount_owed)
                     VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (payment_reference) DO NOTHING`,
                    [config.channels[intent.channel as Channel]?.provider || 'sendchamp', intent.channel, reference, intent.church_id, intent.units, intent.provider_cost]
                );
            }
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }

        await pool.query(
            `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url)
             VALUES ($1,$2,'payment_received','Units added',$3,'navigate','/wallet')`,
            [intent.church_id, intent.user_id, `${Number(intent.units).toLocaleString()} ${String(intent.channel).toUpperCase()} units were added to your wallet.`]
        ).catch(() => undefined);

        return { status: 'success', alreadyProcessed: false, units: intent.units, channel: intent.channel, balances: await getBalances(intent.church_id) };
    }

    verifyWebhookSignature(rawBody: string | undefined, signature: string | undefined): boolean {
        const secret = process.env.PAYSTACK_SECRET_KEY;
        if (!secret || !rawBody || !signature) return false;
        const hash = crypto.createHmac('sha512', secret).update(rawBody).digest('hex');
        try {
            return crypto.timingSafeEqual(Buffer.from(hash), Buffer.from(signature));
        } catch {
            return false;
        }
    }

    async handleWebhook(event: string, data: any) {
        const ref = String(data?.reference || '');
        if (event === 'charge.success' && ref.startsWith('GIVE-')) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { givingService } = require('@services/GivingService');
            await givingService.confirm(ref);
            return;
        }
        if (event === 'charge.success' && ref.startsWith('MKT-')) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { marketplace } = require('@services/MarketplaceService');
            await marketplace.confirmOrderPayment(ref);
            return;
        }
        if (event === 'charge.success' && ref.startsWith('VND-')) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { marketplace } = require('@services/MarketplaceService');
            await marketplace.confirmVendorPayment(ref);
            return;
        }
        if (event === 'charge.success' && ref.startsWith('SUB-')) {
            // eslint-disable-next-line @typescript-eslint/no-var-requires
            const { subscriptionService } = require('@services/SubscriptionService');
            await subscriptionService.confirm(ref);
            return;
        }
        if (event === 'charge.success' && data?.reference) {
            const exists = await pool.query(`SELECT 1 FROM payment_intents WHERE reference = $1`, [data.reference]);
            if (exists.rowCount) await this.confirmPayment(data.reference);
            return;
        }
        if ((event === 'transfer.success' || event === 'transfer.failed' || event === 'transfer.reversed') && data?.reference) {
            const status = event === 'transfer.success' ? 'settled' : 'owed';
            await pool.query(
                `UPDATE provider_settlements SET status = $2, settled_at = CASE WHEN $2 = 'settled' THEN NOW() ELSE NULL END,
                        note = COALESCE(note, '') || $3, updated_at = NOW()
                 WHERE batch_reference = $1`,
                [data.reference, status, event === 'transfer.success' ? '' : ` [${event}]`]
            );
        }
    }

    // ------------------------------------------------------------------
    // Church wallet view
    // ------------------------------------------------------------------
    async walletSummary(churchId: string) {
        const balances = await getBalances(churchId);
        const [usage, recent, purchases, daily] = await Promise.all([
            pool.query(
                `SELECT channel, COALESCE(SUM(units) FILTER (WHERE type = 'debit'), 0)::int AS used,
                        COALESCE(SUM(units) FILTER (WHERE type IN ('credit', 'bonus')), 0)::int AS bought,
                        COALESCE(SUM(units) FILTER (WHERE type = 'refund'), 0)::int AS refunded
                 FROM wallet_transactions WHERE church_id = $1 AND created_at > NOW() - INTERVAL '30 days' GROUP BY channel`,
                [churchId]
            ),
            pool.query(
                `SELECT id, type, channel, units, amount, balance_after, reference, description, status, created_at
                 FROM wallet_transactions WHERE church_id = $1 ORDER BY created_at DESC LIMIT 25`,
                [churchId]
            ),
            pool.query(
                `SELECT reference, channel, units, amount, currency, status, created_at, processed_at
                 FROM payment_intents WHERE church_id = $1 ORDER BY created_at DESC LIMIT 20`,
                [churchId]
            ),
            pool.query(
                `SELECT TO_CHAR(DATE(created_at), 'YYYY-MM-DD') AS day, channel,
                        GREATEST(SUM(CASE WHEN type = 'debit' THEN units WHEN type = 'refund' THEN -units ELSE 0 END), 0)::int AS units
                 FROM wallet_transactions WHERE church_id = $1 AND type IN ('debit', 'refund') AND created_at > NOW() - INTERVAL '30 days'
                 GROUP BY 1, 2 HAVING SUM(CASE WHEN type = 'debit' THEN units WHEN type = 'refund' THEN -units ELSE 0 END) > 0 ORDER BY 1`,
                [churchId]
            ),
        ]);
        const usageMap = Object.fromEntries(usage.rows.map((r) => [r.channel, r]));
        const forecast = Object.fromEntries(
            CHANNELS.map((c) => {
                const used = Math.max(0, Number(usageMap[c]?.used || 0) - Number(usageMap[c]?.refunded || 0));
                const perDay = used / 30;
                return [c, { usedLast30Days: used, perDay: Math.round(perDay * 10) / 10, daysLeft: perDay > 0 ? Math.floor(balances[c] / perDay) : null }];
            })
        );
        return { balances, usage: forecast, recentTransactions: recent.rows, purchases: purchases.rows, dailyUsage: daily.rows, lowBalance: CHANNELS.filter((c) => (forecast[c].daysLeft ?? 99) < 7 && forecast[c].usedLast30Days > 0) };
    }

    // ------------------------------------------------------------------
    // Platform (SaaS owner) view
    // ------------------------------------------------------------------
    async platformOverview() {
        const [totals, owedByProvider, liability, recent] = await Promise.all([
            pool.query(
                `SELECT COUNT(*) FILTER (WHERE status = 'success')::int AS purchases,
                        COALESCE(SUM(amount) FILTER (WHERE status = 'success'), 0) AS gross,
                        COALESCE(SUM(provider_cost) FILTER (WHERE status = 'success'), 0) AS provider_cost,
                        COALESCE(SUM(platform_margin) FILTER (WHERE status = 'success'), 0) AS margin,
                        COALESCE(SUM(paystack_fee) FILTER (WHERE status = 'success'), 0) AS fees,
                        COALESCE(SUM(amount) FILTER (WHERE status = 'success' AND processed_at > DATE_TRUNC('month', NOW())), 0) AS gross_this_month,
                        COALESCE(SUM(platform_margin) FILTER (WHERE status = 'success' AND processed_at > DATE_TRUNC('month', NOW())), 0) AS margin_this_month
                 FROM payment_intents`
            ),
            pool.query(
                `SELECT provider, channel, status, COUNT(*)::int AS count, COALESCE(SUM(amount_owed), 0) AS amount
                 FROM provider_settlements GROUP BY provider, channel, status ORDER BY provider, channel`
            ),
            pool.query(`SELECT COALESCE(SUM(sms_balance), 0)::bigint AS sms, COALESCE(SUM(whatsapp_balance), 0)::bigint AS whatsapp FROM wallets`),
            pool.query(
                `SELECT p.reference, p.channel, p.units, p.amount, p.provider_cost, p.platform_margin, p.status, p.created_at, c.name AS church_name
                 FROM payment_intents p LEFT JOIN churches c ON c.id = p.church_id ORDER BY p.created_at DESC LIMIT 25`
            ),
        ]);

        let providerFloat: any = null;
        try {
            const b = await getSendchamp().getBalance();
            providerFloat = { provider: 'sendchamp', balance: b.balance, currency: b.currency || 'NGN' };
        } catch (error: any) {
            providerFloat = { provider: 'sendchamp', error: error?.message || 'unavailable' };
        }
        const smsCost = (await this.effectiveProviderCost('sms')).cost;
        const waCost = (await this.effectiveProviderCost('whatsapp')).cost;
        const liabilityAmount = Number(liability.rows[0].sms) * smsCost + Number(liability.rows[0].whatsapp) * waCost;
        const t = totals.rows[0];
        return {
            totals: {
                purchases: t.purchases,
                gross: Number(t.gross),
                providerCost: Number(t.provider_cost),
                margin: Number(t.margin),
                paystackFees: Number(t.fees),
                grossThisMonth: Number(t.gross_this_month),
                marginThisMonth: Number(t.margin_this_month),
            },
            settlements: owedByProvider.rows.map((r) => ({ ...r, amount: Number(r.amount) })),
            owedTotal: owedByProvider.rows.filter((r) => r.status === 'owed').reduce((a, r) => a + Number(r.amount), 0),
            unitsOutstanding: { sms: Number(liability.rows[0].sms), whatsapp: Number(liability.rows[0].whatsapp) },
            providerLiability: Math.round(liabilityAmount),
            providerFloat,
            floatWarning: providerFloat?.balance !== undefined && providerFloat.balance < liabilityAmount
                ? `Provider balance (${providerFloat.balance}) is below the cost of units churches hold (${Math.round(liabilityAmount)}). Top up your Sendchamp wallet.`
                : null,
            observedCost: {
                sms: await platformSettings.get('provider_observed_sms', null),
                whatsapp: await platformSettings.get('provider_observed_whatsapp', null),
            },
            recentPurchases: recent.rows,
            autoTransferConfigured: !!process.env.PROVIDER_TRANSFER_RECIPIENT_CODE,
        };
    }

    async listSettlements(status?: string) {
        const { rows } = await pool.query(
            `SELECT s.*, c.name AS church_name FROM provider_settlements s LEFT JOIN churches c ON c.id = s.church_id
             WHERE ($1::text IS NULL OR s.status = $1) ORDER BY s.created_at DESC LIMIT 500`,
            [status || null]
        );
        return rows.map((r) => ({ ...r, amount_owed: Number(r.amount_owed) }));
    }

    /** Mark owed settlements as paid after you topped up the provider manually. */
    async markSettled(ids: string[] | 'all', batchReference: string, note: string | undefined, userId: string) {
        const { rows } = await pool.query(
            `UPDATE provider_settlements SET status = 'settled', settled_at = NOW(), settled_by = $3, batch_reference = $1, note = $2, updated_at = NOW()
             WHERE status = 'owed' AND ($4::uuid[] IS NULL OR id = ANY($4::uuid[]))
             RETURNING amount_owed`,
            [batchReference, note || null, userId, ids === 'all' ? null : ids]
        );
        return { settled: rows.length, amount: rows.reduce((a, r) => a + Number(r.amount_owed), 0) };
    }

    /**
     * Pay what is owed to the provider straight from your Paystack balance using
     * a Transfer to PROVIDER_TRANSFER_RECIPIENT_CODE (create the recipient once
     * in Paystack with the provider's wallet-funding bank account).
     */
    /** Is the "pause all transfers" switch on? */
    async payoutsPaused(): Promise<{ paused: boolean; reason?: string; since?: string }> {
        const { rows } = await pool.query(`SELECT value, updated_at FROM platform_flags WHERE key = 'payouts_paused'`).catch(() => ({ rows: [] as any[] }));
        const v = rows[0]?.value;
        return v?.paused ? { paused: true, reason: v.reason, since: rows[0].updated_at } : { paused: false };
    }

    async setPayoutsPaused(paused: boolean, reason: string | undefined, userId: string) {
        await pool.query(
            `INSERT INTO platform_flags (key, value, updated_by, updated_at) VALUES ('payouts_paused', $1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [JSON.stringify({ paused, reason: reason?.slice(0, 200) || null }), userId]
        );
        logger.warn(`Provider payouts ${paused ? 'PAUSED' : 'resumed'}`, { by: userId, reason });
        return this.payoutsPaused();
    }

    /**
     * Settle earlier batches stuck in "processing" by asking Paystack for their
     * real status — never by retrying blind (a retry must not pay twice).
     * Returns true if a transfer is still genuinely in flight.
     */
    private async reconcileProcessingTransfers(): Promise<boolean> {
        const { rows } = await pool.query(
            `SELECT DISTINCT batch_reference FROM provider_settlements WHERE status = 'processing' AND batch_reference IS NOT NULL`
        );
        let inFlight = false;
        for (const { batch_reference: ref } of rows) {
            const v = await getPaystack().verifyTransfer(ref);
            if (!v.found || ['failed', 'reversed', 'abandoned'].includes(String(v.status))) {
                await pool.query(`UPDATE provider_settlements SET status = 'owed', batch_reference = NULL, transfer_code = NULL WHERE batch_reference = $1`, [ref]);
            } else if (v.status === 'success') {
                await pool.query(`UPDATE provider_settlements SET status = 'settled', settled_at = COALESCE(settled_at, NOW()), transfer_code = COALESCE(transfer_code, $2) WHERE batch_reference = $1`, [ref, v.transferCode || null]).catch(() =>
                    pool.query(`UPDATE provider_settlements SET status = 'settled' WHERE batch_reference = $1`, [ref]));
            } else {
                inFlight = true; // pending / otp / queued: wait for Paystack
            }
        }
        return inFlight;
    }

    async autoTransferOwed(userId?: string) {
        const recipient = process.env.PROVIDER_TRANSFER_RECIPIENT_CODE;
        if (!recipient) throw new AppError('Set PROVIDER_TRANSFER_RECIPIENT_CODE to enable automatic provider payments', 400);

        const pause = await this.payoutsPaused();
        if (pause.paused) return { transferred: false, amount: 0, reason: `Payouts are paused${pause.reason ? `: ${pause.reason}` : ''}` };

        // Resolve anything from a previous run first; never start a second transfer while one is in flight
        if (await this.reconcileProcessingTransfers()) {
            return { transferred: false, amount: 0, reason: 'A previous transfer is still being processed by Paystack' };
        }

        // Only Sendchamp is funded by bank transfer. Zoho CPaaS credits are bought
        // by card in the Zoho console, so those settlements are marked manually.
        const { rows } = await pool.query(`SELECT id, amount_owed FROM provider_settlements WHERE status = 'owed' AND provider = 'sendchamp' ORDER BY created_at`);
        const amount = money(rows.reduce((a, r) => a + Number(r.amount_owed), 0));
        const minimum = Number(process.env.PROVIDER_TRANSFER_MIN || 5000);
        if (amount < minimum) return { transferred: false, amount, reason: `Owed amount below minimum transfer (${minimum})` };

        // Limits per transfer and per day (Secure Development Guide: payment controls)
        const perTransferMax = Number(process.env.PROVIDER_TRANSFER_MAX || 2_000_000);
        const dailyMax = Number(process.env.PROVIDER_TRANSFER_DAILY_MAX || perTransferMax);
        if (amount > perTransferMax) {
            logger.warn('Provider transfer above the per-transfer limit — not sent', { amount, perTransferMax });
            return { transferred: false, amount, reason: `Amount ${amount} is above the per-transfer limit (${perTransferMax}). Pay it manually after review.` };
        }
        const { rows: today } = await pool.query(
            `SELECT COALESCE(SUM(amount_owed), 0)::numeric AS sent FROM provider_settlements
              WHERE status IN ('processing', 'settled') AND batch_reference IS NOT NULL AND updated_at >= date_trunc('day', NOW())`
        );
        if (Number(today[0].sent) + amount > dailyMax) {
            return { transferred: false, amount, reason: `Today's transfer limit (${dailyMax}) would be exceeded` };
        }

        // The unique reference is stored BEFORE Paystack is called
        const reference = `SETTLE-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`;
        const ids = rows.map((r) => r.id);
        await pool.query(
            `UPDATE provider_settlements SET status = 'processing', batch_reference = $1, settled_by = $2, updated_at = NOW() WHERE id = ANY($3::uuid[])`,
            [reference, userId || null, ids]
        );
        try {
            const result = await getPaystack().initiateTransfer({
                source: 'balance',
                amount: Math.round(amount * 100),
                recipient,
                reason: `Messaging provider settlement ${reference}`,
                reference,
            });
            await pool.query(`UPDATE provider_settlements SET transfer_code = $2 WHERE batch_reference = $1`, [reference, result?.data?.transfer_code || null]);
            return { transferred: true, amount, reference, status: result?.data?.status };
        } catch (error: any) {
            const status = error?.response?.status;
            if (status && status >= 400 && status < 500) {
                // Paystack definitely refused it (e.g. low balance): nothing was sent
                await pool.query(`UPDATE provider_settlements SET status = 'owed', batch_reference = NULL WHERE batch_reference = $1`, [reference]);
                throw new AppError(`Paystack transfer failed: ${error?.response?.data?.message || error.message}`, 502);
            }
            // Timeout / network / 5xx: the transfer may have gone through. Ask, don't guess.
            const v = await getPaystack().verifyTransfer(reference).catch(() => null);
            if (v && !v.found) {
                await pool.query(`UPDATE provider_settlements SET status = 'owed', batch_reference = NULL WHERE batch_reference = $1`, [reference]);
                throw new AppError(`Paystack transfer was not created: ${error.message}`, 502);
            }
            logger.warn('Provider transfer outcome unknown — left as processing for reconciliation', { reference, status: v?.status });
            return { transferred: false, amount, reference, reason: 'Paystack did not confirm the transfer; it will be checked before any retry' };
        }
    }
}

export const billingService = new BillingService();
