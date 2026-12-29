// src/services/GivingService.ts
// Online giving through Paystack split payments.
//
// Money never sits in the platform's account: each church links its own bank
// account, which becomes a Paystack *subaccount*. For every gift Paystack
//   • sends the platform commission (transaction_charge) to YOUR Paystack balance
//   • deducts Paystack's own fee from the church's share (bearer = subaccount)
//   • settles the rest straight into the church's bank account (T+1)
// Holding church money yourself would need a CBN licence and creates
// reconciliation and trust problems; split payments avoid both.
//
// A successful gift is recorded as a finance transaction, posted to the
// church's books (income gross, fees as an expense, bank net), recorded in
// platform_revenue, and the giver gets an emailed receipt.
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getPaystack } from '@config/paystack';
import { AppError } from '@utils/AppError';
import { ledger } from '@services/LedgerService';
import { paystackLocalFee, platformFees } from '@services/PlatformFees';
import { sendEmailMessage, wrapEmailLayout } from '@services/EmailProvider';

const money = (n: number) => Math.round(n * 100) / 100;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const PURPOSE_RE = /^[a-z][a-z0-9_ -]{1,39}$/i;
/** Finance transaction types the rest of the app understands. */
const TX_TYPE: Record<string, string> = { tithe: 'tithe', offering: 'offering', donation: 'donation', seed: 'offering', thanksgiving: 'offering', building: 'donation', missions: 'donation', welfare: 'donation', event: 'other', pledge: 'other' };
const mapChannel = (c: string) => (c === 'card' ? 'card' : c === 'bank' || c === 'bank_transfer' ? 'bank_transfer' : c === 'mobile_money' ? 'mobile_money' : 'other');
const esc = (s: string) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));

let bankCache: { at: number; banks: any[] } | null = null;

export class GivingService {
    // ------------------------------------------------------------------
    // Church setup (admin)
    // ------------------------------------------------------------------
    async banks() {
        if (bankCache && Date.now() - bankCache.at < 24 * 3600_000) return bankCache.banks;
        let r: any;
        try {
            r = await getPaystack().getBanks({ country: 'nigeria', perPage: 100 });
        } catch (error: any) {
            throw new AppError(`Could not load the bank list from Paystack: ${error?.response?.data?.message || error.message}`, 502);
        }
        const banks = (r?.data || []).filter((b: any) => b.active !== false && !b.is_deleted).map((b: any) => ({ name: b.name, code: b.code, slug: b.slug }));
        bankCache = { at: Date.now(), banks };
        return banks;
    }

    async resolveAccount(bankCode: string, accountNumber: string) {
        if (!/^\d{10}$/.test(String(accountNumber || ''))) throw new AppError('Enter the 10-digit account number', 400);
        if (!/^[0-9A-Za-z]{2,10}$/.test(String(bankCode || ''))) throw new AppError('Choose the bank', 400);
        try {
            const r = await getPaystack().resolveAccountNumber(accountNumber, bankCode);
            if (!r?.status || !r?.data?.account_name) throw new Error('not found');
            return { accountName: r.data.account_name as string, accountNumber };
        } catch {
            throw new AppError('We could not verify that account number with the bank. Check the bank and number.', 400);
        }
    }

    async getSetup(churchId: string) {
        const { rows } = await pool.query(
            `SELECT p.bank_code, p.bank_name, p.account_number_last4, p.account_name, p.money_account_id, p.giving_enabled, p.donor_covers_fees_default,
                    p.purposes, p.thank_you_message, p.updated_at, c.slug
               FROM church_payout_accounts p JOIN churches c ON c.id = p.church_id WHERE p.church_id = $1`,
            [churchId]
        );
        const fees = await platformFees.get();
        const slug = rows[0]?.slug || (await pool.query(`SELECT slug FROM churches WHERE id = $1`, [churchId])).rows[0]?.slug;
        const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
        return {
            configured: !!rows[0],
            ...(rows[0] || {}),
            givingUrl: slug && frontend ? `${frontend}/give/${slug}` : null,
            platformFee: { percent: fees.giving.commissionPercent, flat: fees.giving.commissionFlat, cap: fees.giving.commissionCap },
            platformGivingEnabled: fees.giving.enabled,
        };
    }

    /**
     * Links (or changes) the bank account gifts settle into. Routed through
     * maker-checker because changing where money goes is a classic fraud path.
     */
    async saveSetup(churchId: string, input: {
        bankCode: string; accountNumber: string; moneyAccountId?: string | null; purposes?: string[]; thankYouMessage?: string;
        donorCoversFeesDefault?: boolean; givingEnabled?: boolean;
    }, user: { id: string; email?: string }) {
        const church = (await pool.query(`SELECT id, name, email, phone FROM churches WHERE id = $1`, [churchId])).rows[0];
        if (!church) throw new AppError('Church not found', 404);
        const fees = await platformFees.get();
        const resolved = await this.resolveAccount(input.bankCode, input.accountNumber);
        const bank = (await this.banks()).find((b: any) => b.code === input.bankCode);
        const purposes = (input.purposes?.length ? input.purposes : ['tithe', 'offering', 'donation'])
            .map((p) => String(p).trim().toLowerCase())
            .filter((p) => PURPOSE_RE.test(p))
            .slice(0, 15);

        const existing = (await pool.query(`SELECT subaccount_code FROM church_payout_accounts WHERE church_id = $1`, [churchId])).rows[0];
        const paystack = getPaystack();
        const payload = {
            business_name: String(church.name).slice(0, 100),
            settlement_bank: input.bankCode,
            account_number: input.accountNumber,
            // Fallback only: every gift sets an exact transaction_charge
            percentage_charge: fees.giving.commissionPercent,
            description: `Church giving: ${church.name}`.slice(0, 200),
            primary_contact_email: church.email || user.email || undefined,
        };
        let subaccountCode: string;
        try {
            if (existing?.subaccount_code) {
                const r = await paystack.updateSubaccount(existing.subaccount_code, payload);
                subaccountCode = r?.data?.subaccount_code || existing.subaccount_code;
            } else {
                const r = await paystack.createSubaccount({ ...payload, metadata: { church_id: churchId } });
                subaccountCode = r?.data?.subaccount_code;
            }
        } catch (error: any) {
            throw new AppError(`Paystack could not set up the payout account: ${error?.response?.data?.message || error.message}`, 502);
        }
        if (!subaccountCode) throw new AppError('Paystack did not return a subaccount', 502);

        // Bank account in the church's books that receives the settlements
        let moneyAccountId = input.moneyAccountId || null;
        if (moneyAccountId) {
            const ok = await pool.query(`SELECT 1 FROM accounts WHERE id = $1 AND church_id = $2`, [moneyAccountId, churchId]);
            if (!ok.rowCount) throw new AppError('That bank account does not belong to this church', 400);
        } else {
            const created = await pool.query(
                `INSERT INTO accounts (church_id, name, account_type, description, account_number, bank_name)
                 VALUES ($1, $2, 'bank', 'Receives online giving settlements from Paystack', $3, $4) RETURNING id`,
                [churchId, `${bank?.name || 'Bank'} ••${input.accountNumber.slice(-4)} (online giving)`.slice(0, 100), `••••••${input.accountNumber.slice(-4)}`, bank?.name || null]
            );
            moneyAccountId = created.rows[0].id;
        }

        await pool.query(
            `INSERT INTO church_payout_accounts (church_id, bank_code, bank_name, account_number_last4, account_name, subaccount_code, money_account_id,
                                                 giving_enabled, donor_covers_fees_default, purposes, thank_you_message, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,COALESCE($8,true),COALESCE($9,true),$10,$11,$12)
             ON CONFLICT (church_id) DO UPDATE SET bank_code = $2, bank_name = $3, account_number_last4 = $4, account_name = $5, subaccount_code = $6,
                    money_account_id = $7, giving_enabled = COALESCE($8, church_payout_accounts.giving_enabled),
                    donor_covers_fees_default = COALESCE($9, church_payout_accounts.donor_covers_fees_default),
                    purposes = $10, thank_you_message = $11, updated_at = NOW()`,
            [churchId, input.bankCode, bank?.name || null, input.accountNumber.slice(-4), resolved.accountName, subaccountCode, moneyAccountId,
                input.givingEnabled ?? null, input.donorCoversFeesDefault ?? null, JSON.stringify(purposes), input.thankYouMessage?.slice(0, 500) || null, user.id]
        );
        logger.info(`Giving payout account set for church ${churchId} (••${input.accountNumber.slice(-4)})`);
        return this.getSetup(churchId);
    }

    /** Small changes that don't move money (purposes, message, on/off). */
    async updatePreferences(churchId: string, input: { purposes?: string[]; thankYouMessage?: string; donorCoversFeesDefault?: boolean; givingEnabled?: boolean }) {
        const purposes = input.purposes ? input.purposes.map((p) => String(p).trim().toLowerCase()).filter((p) => PURPOSE_RE.test(p)).slice(0, 15) : null;
        const { rowCount } = await pool.query(
            `UPDATE church_payout_accounts SET purposes = COALESCE($2, purposes), thank_you_message = COALESCE($3, thank_you_message),
                    donor_covers_fees_default = COALESCE($4, donor_covers_fees_default), giving_enabled = COALESCE($5, giving_enabled), updated_at = NOW()
              WHERE church_id = $1`,
            [churchId, purposes ? JSON.stringify(purposes) : null, input.thankYouMessage ?? null, input.donorCoversFeesDefault ?? null, input.givingEnabled ?? null]
        );
        if (!rowCount) throw new AppError('Set up the payout bank account first', 400);
        return this.getSetup(churchId);
    }

    // ------------------------------------------------------------------
    // Quotes and the public giving page
    // ------------------------------------------------------------------
    async quote(gift: number, coverFees: boolean) {
        const fees = await platformFees.get();
        gift = money(Number(gift));
        if (!Number.isFinite(gift) || gift < fees.giving.minimumGift) throw new AppError(`The minimum gift is ₦${fees.giving.minimumGift.toLocaleString()}`, 400);
        if (gift > fees.giving.maximumGift) throw new AppError(`The maximum online gift is ₦${fees.giving.maximumGift.toLocaleString()}`, 400);
        const platformFee = platformFees.givingCommission(fees, gift);
        let amount = gift;
        if (coverFees) {
            // Gross up so the church still receives the full gift after both fees
            let a = gift + platformFee;
            for (let i = 0; i < 6; i++) a = gift + platformFee + paystackLocalFee(a);
            amount = Math.ceil(a);
        }
        const paystackFee = paystackLocalFee(amount);
        const churchNet = money(amount - platformFee - paystackFee);
        return { gift, coverFees, amount, platformFee, paystackFee, churchNet, totalFees: money(platformFee + paystackFee), currency: fees.currency };
    }

    async publicPage(slug: string) {
        const { rows } = await pool.query(
            `SELECT c.id, c.name, c.logo_url, c.primary_color, c.city, c.country, p.purposes, p.donor_covers_fees_default, p.thank_you_message, p.giving_enabled
               FROM churches c JOIN church_payout_accounts p ON p.church_id = c.id
              WHERE c.slug = $1 AND COALESCE(c.is_active, true) AND c.deleted_at IS NULL`,
            [slug]
        );
        const c = rows[0];
        const fees = await platformFees.get();
        if (!c || !c.giving_enabled || !fees.giving.enabled) throw new AppError('Online giving is not available for this church', 404);
        const funds = await pool.query(`SELECT id, name, description FROM ledger_funds WHERE church_id = $1 AND is_active ORDER BY is_default DESC, name`, [c.id]).catch(() => ({ rows: [] as any[] }));
        return {
            church: { name: c.name, logoUrl: c.logo_url, primaryColor: c.primary_color, location: [c.city, c.country].filter(Boolean).join(', ') },
            purposes: c.purposes || ['tithe', 'offering', 'donation'],
            funds: funds.rows,
            donorCoversFeesDefault: c.donor_covers_fees_default,
            thankYouMessage: c.thank_you_message,
            minimumGift: fees.giving.minimumGift,
            currency: fees.currency,
        };
    }

    async initialize(slug: string, input: {
        amount: number; coverFees?: boolean; purpose: string; fundId?: string; email: string; name?: string; phone?: string; note?: string; anonymous?: boolean;
        /** Only set by trusted server code (the church website route) after checking the origin. */
        callbackUrl?: string | null;
    }) {
        const { rows } = await pool.query(
            `SELECT c.id, c.name, p.subaccount_code, p.purposes, p.giving_enabled FROM churches c JOIN church_payout_accounts p ON p.church_id = c.id
              WHERE c.slug = $1 AND COALESCE(c.is_active, true) AND c.deleted_at IS NULL`,
            [slug]
        );
        const church = rows[0];
        if (!church || !church.giving_enabled) throw new AppError('Online giving is not available for this church', 404);
        const email = String(input.email || '').trim().toLowerCase();
        if (!EMAIL_RE.test(email)) throw new AppError('Enter a valid email address for your receipt', 400);
        const purpose = String(input.purpose || '').trim().toLowerCase();
        const allowed: string[] = church.purposes || [];
        if (!allowed.includes(purpose)) throw new AppError('Choose what this gift is for', 400);
        let fundId: string | null = null;
        if (input.fundId) {
            const f = await pool.query(`SELECT id FROM ledger_funds WHERE id = $1 AND church_id = $2 AND is_active`, [input.fundId, church.id]);
            if (!f.rowCount) throw new AppError('That fund is not available', 400);
            fundId = input.fundId;
        }
        const q = await this.quote(Number(input.amount), !!input.coverFees);
        const reference = `GIVE-${Date.now()}-${crypto.randomBytes(4).toString('hex').toUpperCase()}`;
        const name = String(input.name || '').trim().slice(0, 200) || null;
        const phone = String(input.phone || '').replace(/[^\d+]/g, '').slice(0, 20) || null;

        await pool.query(
            `INSERT INTO giving_payments (reference, church_id, purpose, fund_id, donor_name, donor_email, donor_phone, note, is_anonymous,
                                          gift_amount, amount, platform_fee, donor_covered_fees, currency, subaccount_code)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
            [reference, church.id, purpose, fundId, name, email, phone, String(input.note || '').slice(0, 300) || null, !!input.anonymous,
                q.gift, q.amount, q.platformFee, q.coverFees, q.currency, church.subaccount_code]
        );
        const frontend = (process.env.FRONTEND_URL || '').replace(/\/$/, '');
        try {
            const r = await getPaystack().initializeTransaction({
                email,
                amount: Math.round(q.amount * 100),
                reference,
                callback_url: input.callbackUrl ? input.callbackUrl.replace('{reference}', reference) : frontend ? `${frontend}/give/${encodeURIComponent(slug)}?reference=${reference}` : undefined,
                subaccount: church.subaccount_code,
                transaction_charge: Math.round(q.platformFee * 100),
                bearer: 'subaccount',
                channels: ['card', 'bank', 'ussd', 'bank_transfer'],
                metadata: { type: 'giving', churchId: church.id, purpose, reference, custom_fields: [{ display_name: 'Church', variable_name: 'church', value: church.name }, { display_name: 'Purpose', variable_name: 'purpose', value: purpose }] },
            });
            if (!r?.status) throw new Error(r?.message || 'Paystack did not accept the payment');
            return { reference, authorizationUrl: r.data.authorization_url, accessCode: r.data.access_code, quote: q };
        } catch (error: any) {
            await pool.query(`UPDATE giving_payments SET status = 'failed', updated_at = NOW() WHERE reference = $1`, [reference]).catch(() => undefined);
            throw new AppError(`Could not start the payment: ${error?.response?.data?.message || error.message}`, 502);
        }
    }

    // ------------------------------------------------------------------
    // Confirmation (webhook, redirect and reconciliation job)
    // ------------------------------------------------------------------
    async confirm(reference: string) {
        const { rows } = await pool.query(`SELECT * FROM giving_payments WHERE reference = $1`, [reference]);
        const gp = rows[0];
        if (!gp) throw new AppError('Unknown payment reference', 404);
        if (gp.status === 'success') return this.publicResult(gp);

        const v = await getPaystack().verifyTransaction(reference);
        const data = v?.data;
        if (!v?.status || !data) throw new AppError('Could not verify the payment', 502);
        if (data.status !== 'success') {
            if (['failed', 'abandoned', 'reversed'].includes(data.status)) {
                await pool.query(`UPDATE giving_payments SET status = $2, updated_at = NOW() WHERE reference = $1 AND status = 'initialized'`, [reference, data.status === 'reversed' ? 'failed' : data.status]);
            }
            return { status: data.status, reference };
        }
        const expectedKobo = Math.round(Number(gp.amount) * 100);
        if (Number(data.amount) < expectedKobo || (data.currency && data.currency !== gp.currency)) {
            logger.error(`Giving ${reference}: amount mismatch ${data.amount} ${data.currency} vs ${expectedKobo} ${gp.currency}`);
            throw new AppError('Payment amount does not match; contact the church office', 409);
        }
        const paystackFee = data.fees !== undefined && data.fees !== null ? Number(data.fees) / 100 : paystackLocalFee(Number(gp.amount));
        const amount = Number(data.amount) / 100;
        const platformFee = Number(gp.platform_fee);
        const churchNet = money(amount - platformFee - paystackFee);

        const client = await pool.connect();
        let receiptTo: any = null;
        try {
            await client.query('BEGIN');
            const locked = await client.query(`SELECT status FROM giving_payments WHERE reference = $1 FOR UPDATE`, [reference]);
            if (locked.rows[0]?.status === 'success') {
                await client.query('ROLLBACK');
                return this.publicResult({ ...gp, status: 'success' });
            }
            const payout = (await client.query(`SELECT money_account_id FROM church_payout_accounts WHERE church_id = $1`, [gp.church_id])).rows[0];
            const member = (await client.query(
                `SELECT id FROM members WHERE church_id = $1 AND LOWER(email) = $2 AND deleted_at IS NULL ORDER BY created_at LIMIT 1`,
                [gp.church_id, gp.donor_email]
            ).catch(() => ({ rows: [] as any[] }))).rows[0];
            const txType = TX_TYPE[gp.purpose] || 'donation';
            const purposeLabel = gp.purpose.charAt(0).toUpperCase() + gp.purpose.slice(1);
            const paidDate = (data.paid_at || data.transaction_date || new Date().toISOString()).slice(0, 10);
            const tx = (await client.query(
                `INSERT INTO transactions (church_id, account_id, transaction_type, amount, description, reference_number, member_id, donor_name,
                                           payment_method, transaction_date, approval_status)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'approved')
                 RETURNING *`,
                [gp.church_id, payout?.money_account_id || null, txType, amount, `Online ${purposeLabel.toLowerCase()} via Paystack`, reference,
                    member?.id || null, gp.is_anonymous ? 'Anonymous' : gp.donor_name, mapChannel(data.channel), paidDate]
            )).rows[0];
            await ledger.ensureSetup(gp.church_id);
            await ledger.postOnlineGift(client, {
                churchId: gp.church_id,
                transaction: tx,
                gross: amount,
                fees: money(platformFee + paystackFee),
                fundId: gp.fund_id,
                memo: `Online ${purposeLabel.toLowerCase()}${gp.is_anonymous || !gp.donor_name ? '' : ` from ${gp.donor_name}`}`,
                reference,
            });
            await client.query(
                `UPDATE giving_payments SET status = 'success', paystack_fee = $2, church_net = $3, transaction_id = $4, member_id = $5, channel = $6,
                        paid_at = COALESCE($7::timestamp, NOW()), updated_at = NOW() WHERE reference = $1`,
                [reference, paystackFee, churchNet, tx.id, member?.id || null, data.channel || null, data.paid_at || null]
            );
            await client.query(
                `INSERT INTO platform_revenue (stream, reference, church_id, gross_amount, revenue_amount, paystack_fee, currency, description, occurred_at)
                 VALUES ('giving_commission', $1, $2, $3, $4, 0, $5, $6, COALESCE($7::timestamp, NOW())) ON CONFLICT (stream, reference) DO NOTHING`,
                [reference, gp.church_id, amount, platformFee, gp.currency, `Commission on online ${gp.purpose}`, data.paid_at || null]
            );
            await client.query('COMMIT');
            receiptTo = gp;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }

        if (receiptTo) {
            void this.sendReceipt(reference).catch((e) => logger.warn(`Giving receipt ${reference} failed: ${e.message}`));
            void this.notifyChurch(gp.church_id, amount, gp.purpose).catch(() => undefined);
        }
        const fresh = (await pool.query(`SELECT * FROM giving_payments WHERE reference = $1`, [reference])).rows[0];
        return this.publicResult(fresh);
    }

    private publicResult(gp: any) {
        return { status: gp.status, reference: gp.reference, amount: Number(gp.amount), gift: Number(gp.gift_amount), purpose: gp.purpose, paidAt: gp.paid_at };
    }

    private async sendReceipt(reference: string) {
        const { rows } = await pool.query(
            `SELECT g.*, c.name AS church_name, c.email AS church_email, p.thank_you_message
               FROM giving_payments g JOIN churches c ON c.id = g.church_id LEFT JOIN church_payout_accounts p ON p.church_id = g.church_id
              WHERE g.reference = $1 AND g.status = 'success' AND g.receipt_sent_at IS NULL`,
            [reference]
        );
        const g = rows[0];
        if (!g) return;
        const fmt = (n: any) => `₦${Number(n).toLocaleString('en-NG', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
        const html = wrapEmailLayout(
            `<p>Dear ${esc(g.donor_name || 'friend')},</p>
             <p>${esc(g.thank_you_message || `Thank you for your ${g.purpose} to ${g.church_name}.`)}</p>
             <table style="width:100%;border-collapse:collapse;font-size:14px">
               <tr><td style="padding:6px 0;color:#6b7280">Amount</td><td style="padding:6px 0;text-align:right"><b>${fmt(g.amount)}</b></td></tr>
               <tr><td style="padding:6px 0;color:#6b7280">For</td><td style="padding:6px 0;text-align:right">${esc(g.purpose)}</td></tr>
               <tr><td style="padding:6px 0;color:#6b7280">Date</td><td style="padding:6px 0;text-align:right">${new Date(g.paid_at || Date.now()).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short' })}</td></tr>
               <tr><td style="padding:6px 0;color:#6b7280">Reference</td><td style="padding:6px 0;text-align:right">${esc(g.reference)}</td></tr>
             </table>
             <p style="color:#6b7280;font-size:13px">Keep this email as your receipt. Questions? Reply to this email or contact the church office.</p>`,
            { churchName: g.church_name, footer: 'You received this receipt because you gave online. We only use your details to record your gift and send this receipt.' }
        );
        const r = await sendEmailMessage({ to: g.donor_email, toName: g.donor_name || undefined, subject: `Receipt: your ${g.purpose} to ${g.church_name}`, html, replyTo: g.church_email || undefined, fromName: g.church_name });
        if (r.success) await pool.query(`UPDATE giving_payments SET receipt_sent_at = NOW() WHERE reference = $1`, [reference]);
    }

    private async notifyChurch(churchId: string, amount: number, purpose: string) {
        const { rows } = await pool.query(`SELECT id FROM users WHERE church_id = $1 AND role IN ('admin', 'finance', 'super_admin') AND COALESCE(is_active, true)`, [churchId]);
        for (const u of rows) {
            await pool.query(
                `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url) VALUES ($1,$2,'payment_received','Online gift received',$3,'navigate','/financials/giving')`,
                [churchId, u.id, `₦${amount.toLocaleString()} ${purpose} received online.`]
            ).catch(() => undefined);
        }
    }

    // ------------------------------------------------------------------
    // Church views
    // ------------------------------------------------------------------
    async list(churchId: string, q: { status?: string; from?: string; to?: string; page?: number; limit?: number }) {
        const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
        const page = Math.max(1, Number(q.page) || 1);
        const params = [churchId, q.status || null, q.from || '1900-01-01', q.to || '9999-12-31', limit, (page - 1) * limit];
        const where = `church_id = $1 AND ($2::text IS NULL OR status = $2) AND created_at::date BETWEEN $3::date AND $4::date`;
        const [items, total, summary] = await Promise.all([
            pool.query(
                `SELECT reference, purpose, CASE WHEN is_anonymous THEN 'Anonymous' ELSE donor_name END AS donor_name,
                        CASE WHEN is_anonymous THEN NULL ELSE donor_email END AS donor_email, gift_amount, amount, platform_fee, paystack_fee, church_net,
                        donor_covered_fees, status, channel, paid_at, created_at, member_id
                   FROM giving_payments WHERE ${where} ORDER BY created_at DESC LIMIT $5 OFFSET $6`,
                params
            ),
            pool.query(`SELECT COUNT(*)::int AS n FROM giving_payments WHERE ${where}`, params.slice(0, 4)),
            pool.query(
                `SELECT COUNT(*) FILTER (WHERE status = 'success')::int AS gifts, COALESCE(SUM(amount) FILTER (WHERE status = 'success'), 0) AS gross,
                        COALESCE(SUM(church_net) FILTER (WHERE status = 'success'), 0) AS net, COALESCE(SUM(platform_fee + COALESCE(paystack_fee, 0)) FILTER (WHERE status = 'success'), 0) AS fees
                   FROM giving_payments WHERE ${where}`,
                params.slice(0, 4)
            ),
        ]);
        const s = summary.rows[0];
        return {
            items: items.rows.map((r) => ({ ...r, gift_amount: Number(r.gift_amount), amount: Number(r.amount), platform_fee: Number(r.platform_fee), paystack_fee: r.paystack_fee === null ? null : Number(r.paystack_fee), church_net: r.church_net === null ? null : Number(r.church_net) })),
            total: total.rows[0].n, page, limit,
            summary: { gifts: s.gifts, gross: Number(s.gross), net: Number(s.net), fees: Number(s.fees) },
        };
    }

    /** Job: confirm payments whose webhook never arrived; expire old ones. */
    async reconcile(): Promise<void> {
        if (!process.env.PAYSTACK_SECRET_KEY) return;
        const { rows } = await pool.query(
            `SELECT reference FROM giving_payments WHERE status = 'initialized'
              AND created_at < NOW() - INTERVAL '10 minutes' AND created_at > NOW() - INTERVAL '3 days' LIMIT 50`
        );
        for (const { reference } of rows) await this.confirm(reference).catch((e) => logger.warn(`Giving reconcile ${reference}: ${e.message}`));
        await pool.query(`UPDATE giving_payments SET status = 'abandoned', updated_at = NOW() WHERE status = 'initialized' AND created_at < NOW() - INTERVAL '3 days'`);
    }
}

export const givingService = new GivingService();
