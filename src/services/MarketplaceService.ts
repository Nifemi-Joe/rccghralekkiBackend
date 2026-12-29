// src/services/MarketplaceService.ts
// Members' marketplace: members open a store (vendor), list products, and other
// members — or website visitors — buy them.
//
// Money:
//   • Vendor enrolment fees (monthly/annual, set by the church) settle to the
//     church's own Paystack subaccount; the platform keeps its share as the
//     transaction_charge.
//   • Online orders settle to the vendor's own Paystack subaccount; the platform
//     keeps its order commission. Paystack's fee is borne by the vendor.
//   • Vendors can also accept "pay the vendor directly" (transfer / on delivery);
//     the vendor marks those orders paid themselves.
//
// Privacy: vendors choose what the public sees. The store name is always shown;
// the owner's real name, phone, WhatsApp, email and address only if switched on.
// In-app messaging works either way, so private sellers stay reachable.
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { getPaystack } from '@config/paystack';
import { AppError } from '@utils/AppError';
import { Actor, appUrl, bool, money, requiredText, text, uniqueSlug, url, can } from '@utils/routeHelpers';
import { mediaService, mediaUrl } from '@services/MediaService';
import { platformFees, paystackLocalFee } from '@services/PlatformFees';
import { churchName, esc, notifyPermissionHolders, notifyUser } from '@services/Notify';
import { givingService } from '@services/GivingService';

type Viewer = 'public' | 'member' | 'owner' | 'admin';

const ORDER_FLOW: Record<string, string[]> = {
    pending_payment: ['cancelled'],
    awaiting_offline_payment: ['paid', 'cancelled'],
    paid: ['confirmed', 'processing', 'ready_for_pickup', 'out_for_delivery', 'cancelled', 'refunded'],
    confirmed: ['processing', 'ready_for_pickup', 'out_for_delivery', 'cancelled', 'refunded'],
    processing: ['ready_for_pickup', 'out_for_delivery', 'delivered', 'cancelled', 'refunded'],
    ready_for_pickup: ['delivered', 'completed', 'cancelled', 'refunded'],
    out_for_delivery: ['delivered', 'completed', 'refunded'],
    delivered: ['completed', 'refunded'],
    completed: ['refunded'],
    cancelled: [],
    refunded: [],
};

export const ORDER_STATUS_LABEL: Record<string, string> = {
    pending_payment: 'Waiting for payment',
    awaiting_offline_payment: 'Pay the seller directly',
    paid: 'Paid',
    confirmed: 'Confirmed by seller',
    processing: 'Being prepared',
    ready_for_pickup: 'Ready for pickup',
    out_for_delivery: 'Out for delivery',
    delivered: 'Delivered',
    completed: 'Completed',
    cancelled: 'Cancelled',
    refunded: 'Refunded',
};

const UNPAID_ONLINE_ORDER_HOURS = 3;
const UNPAID_OFFLINE_ORDER_DAYS = 7;

const orderNumber = () => {
    const d = new Date();
    return `MK${String(d.getFullYear()).slice(2)}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
};

const isEmail = (s: string) => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s);

class MarketplaceService {
    private async churchSlug(churchId: string): Promise<string> {
        const { rows } = await pool.query(`SELECT slug FROM churches WHERE id = $1`, [churchId]);
        return rows[0]?.slug || '';
    }

    // -----------------------------------------------------------------------
    // Settings
    // -----------------------------------------------------------------------
    async settings(churchId: string) {
        const { rows } = await pool.query(`SELECT * FROM marketplace_settings WHERE church_id = $1`, [churchId]);
        const s = rows[0] || {
            church_id: churchId, enabled: false, vendor_fee_monthly: 0, vendor_fee_annual: 0, free_trial_days: 0,
            require_vendor_approval: true, require_product_approval: false, allow_offline_payment: true, show_on_website: true,
            categories: ['Food & Drinks', 'Fashion', 'Beauty', 'Home & Living', 'Electronics', 'Books & Music', 'Services', 'Kids', 'Health & Fitness', 'Events', 'Other'],
            terms: null,
        };
        const payout = await pool.query(`SELECT subaccount_code FROM church_payout_accounts WHERE church_id = $1`, [churchId]).catch(() => ({ rows: [] as any[] }));
        return {
            ...s,
            vendor_fee_monthly: Number(s.vendor_fee_monthly),
            vendor_fee_annual: Number(s.vendor_fee_annual),
            church_payouts_ready: !!payout.rows[0]?.subaccount_code,
            online_payments_available: !!process.env.PAYSTACK_SECRET_KEY,
        };
    }

    async saveSettings(a: Actor, input: any) {
        const cur = await this.settings(a.churchId);
        const fee = (v: any, d: number) => (v === undefined ? d : Math.max(0, Math.min(10_000_000, Math.round(Number(v) * 100) / 100 || 0)));
        const monthly = fee(input.vendorFeeMonthly, cur.vendor_fee_monthly);
        const annual = fee(input.vendorFeeAnnual, cur.vendor_fee_annual);
        if ((monthly > 0 || annual > 0) && !cur.church_payouts_ready) {
            throw new AppError('To charge vendors a fee, first connect the church bank account under Financials → Online Giving (fees settle there).', 400);
        }
        if (monthly > 0 && monthly < 100) throw new AppError('The monthly fee must be at least ₦100 (or 0 for free)', 400);
        if (annual > 0 && annual < 100) throw new AppError('The annual fee must be at least ₦100 (or 0 for free)', 400);
        const categories = Array.isArray(input.categories)
            ? Array.from(new Set(input.categories.map((c: any) => String(c).trim().slice(0, 40)).filter(Boolean))).slice(0, 40)
            : cur.categories;
        const { rows } = await pool.query(
            `INSERT INTO marketplace_settings (church_id, enabled, vendor_fee_monthly, vendor_fee_annual, free_trial_days, require_vendor_approval,
                                               require_product_approval, allow_offline_payment, show_on_website, categories, terms, updated_by, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,NOW())
             ON CONFLICT (church_id) DO UPDATE SET enabled=$2, vendor_fee_monthly=$3, vendor_fee_annual=$4, free_trial_days=$5, require_vendor_approval=$6,
                  require_product_approval=$7, allow_offline_payment=$8, show_on_website=$9, categories=$10, terms=$11, updated_by=$12, updated_at=NOW()
             RETURNING *`,
            [a.churchId, bool(input.enabled, cur.enabled), monthly, annual, Math.min(365, Math.max(0, Math.floor(Number(input.freeTrialDays ?? cur.free_trial_days) || 0))),
                bool(input.requireVendorApproval, cur.require_vendor_approval), bool(input.requireProductApproval, cur.require_product_approval),
                bool(input.allowOfflinePayment, cur.allow_offline_payment), bool(input.showOnWebsite, cur.show_on_website), JSON.stringify(categories),
                input.terms !== undefined ? text(input.terms, 5000) : cur.terms, a.id]
        );
        return { ...rows[0], church_payouts_ready: cur.church_payouts_ready };
    }

    private async requireEnabled(churchId: string) {
        const s = await this.settings(churchId);
        if (!s.enabled) throw new AppError('The marketplace is not open yet', 403);
        return s;
    }

    // -----------------------------------------------------------------------
    // Vendors
    // -----------------------------------------------------------------------
    shapeVendor(v: any, viewer: Viewer) {
        if (!v) return null;
        const full = viewer === 'owner' || viewer === 'admin';
        const base: any = {
            id: v.id,
            slug: v.slug,
            business_name: v.business_name,
            tagline: v.tagline,
            description: v.description,
            category: v.category,
            logo_url: mediaUrl(v.logo_media_id),
            banner_url: mediaUrl(v.banner_media_id),
            social: v.social || {},
            delivery: v.delivery,
            accepts_online: !!v.accepts_online && !!v.paystack_subaccount_code,
            accepts_offline: !!v.accepts_offline,
            rating_avg: Number(v.rating_avg || 0),
            rating_count: v.rating_count || 0,
            sales_count: v.sales_count || 0,
            member_since: v.created_at,
            status: v.status,
            owner_name: full || v.show_owner_name ? v.owner_name : null,
            phone: full || v.show_phone ? v.phone : null,
            whatsapp: full || v.show_whatsapp ? v.whatsapp : null,
            email: full || v.show_email ? v.email : null,
            address: full || v.show_address ? v.address : null,
            city: full || v.show_address ? v.city : v.city,
            state: v.state,
        };
        if (full) {
            Object.assign(base, {
                user_id: v.user_id,
                member_id: v.member_id,
                logo_media_id: v.logo_media_id,
                banner_media_id: v.banner_media_id,
                show_owner_name: v.show_owner_name,
                show_phone: v.show_phone,
                show_whatsapp: v.show_whatsapp,
                show_email: v.show_email,
                show_address: v.show_address,
                offline_instructions: v.offline_instructions,
                payout_bank_name: v.payout_bank_name,
                payout_account_last4: v.payout_account_last4,
                payout_account_name: v.payout_account_name,
                payout_ready: !!v.paystack_subaccount_code,
                plan: v.plan,
                subscription_expires_at: v.subscription_expires_at,
                status_reason: v.status_reason,
                view_count: v.view_count,
                accepts_online_requested: v.accepts_online,
            });
        } else if (v.accepts_offline) {
            base.offline_instructions = v.offline_instructions;
        }
        return base;
    }

    private async vendorRow(churchId: string, where: string, params: any[]) {
        const { rows } = await pool.query(`SELECT * FROM marketplace_vendors WHERE church_id = $1 AND ${where} LIMIT 1`, [churchId, ...params]);
        return rows[0] || null;
    }

    async myVendor(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        const settings = await this.settings(a.churchId);
        if (!v) return { vendor: null, settings: this.publicSettings(settings) };
        const payments = await pool.query(
            `SELECT reference, plan, amount, status, period_start, period_end, paid_at, created_at FROM marketplace_vendor_payments
              WHERE vendor_id = $1 ORDER BY created_at DESC LIMIT 24`,
            [v.id]
        );
        return { vendor: this.shapeVendor(v, 'owner'), payments: payments.rows, settings: this.publicSettings(settings) };
    }

    publicSettings(s: any) {
        return {
            enabled: s.enabled,
            vendor_fee_monthly: s.vendor_fee_monthly,
            vendor_fee_annual: s.vendor_fee_annual,
            free_trial_days: s.free_trial_days,
            require_vendor_approval: s.require_vendor_approval,
            allow_offline_payment: s.allow_offline_payment,
            categories: s.categories,
            terms: s.terms,
            online_payments_available: s.online_payments_available,
        };
    }

    private cleanVendorInput(input: any, existing?: any) {
        const pick = <T>(key: string, fn: (v: any) => T, d: T): T => (input[key] !== undefined ? fn(input[key]) : d);
        const delivery = input.delivery !== undefined ? this.cleanDelivery(input.delivery) : existing?.delivery;
        const social: any = {};
        const srcSocial = input.social !== undefined ? input.social || {} : existing?.social || {};
        for (const k of ['instagram', 'facebook', 'tiktok', 'x', 'website', 'youtube']) {
            const val = text(srcSocial[k], 200);
            if (val) social[k] = /^https?:\/\//i.test(val) ? url(val, 200) : val.replace(/^@/, '');
        }
        return {
            business_name: pick('businessName', (v) => requiredText(v, 120, 'Store name'), existing?.business_name),
            tagline: pick('tagline', (v) => text(v, 160), existing?.tagline ?? null),
            description: pick('description', (v) => text(v, 4000), existing?.description ?? null),
            category: pick('category', (v) => text(v, 60), existing?.category ?? null),
            owner_name: pick('ownerName', (v) => text(v, 120), existing?.owner_name ?? null),
            show_owner_name: pick('showOwnerName', (v) => bool(v), existing?.show_owner_name ?? false),
            phone: pick('phone', (v) => text(v, 30), existing?.phone ?? null),
            show_phone: pick('showPhone', (v) => bool(v), existing?.show_phone ?? false),
            whatsapp: pick('whatsapp', (v) => text(v, 30), existing?.whatsapp ?? null),
            show_whatsapp: pick('showWhatsapp', (v) => bool(v), existing?.show_whatsapp ?? false),
            email: pick('email', (v) => {
                const e = text(v, 160);
                if (e && !isEmail(e)) throw new AppError('Store email is not valid', 400);
                return e;
            }, existing?.email ?? null),
            show_email: pick('showEmail', (v) => bool(v), existing?.show_email ?? false),
            address: pick('address', (v) => text(v, 255), existing?.address ?? null),
            city: pick('city', (v) => text(v, 80), existing?.city ?? null),
            state: pick('state', (v) => text(v, 80), existing?.state ?? null),
            show_address: pick('showAddress', (v) => bool(v), existing?.show_address ?? false),
            accepts_online: pick('acceptsOnline', (v) => bool(v), existing?.accepts_online ?? false),
            accepts_offline: pick('acceptsOffline', (v) => bool(v), existing?.accepts_offline ?? true),
            offline_instructions: pick('offlineInstructions', (v) => text(v, 1000), existing?.offline_instructions ?? null),
            social,
            delivery: delivery || { pickup: { enabled: true, note: '' }, local: { enabled: false, fee: 0, eta: '1-2 days', areas: '' }, nationwide: { enabled: false, fee: 0, eta: '3-7 days' }, freeOver: 0 },
        };
    }

    private cleanDelivery(d: any) {
        const fee = (v: any) => Math.max(0, Math.min(1_000_000, Math.round(Number(v) * 100) / 100 || 0));
        return {
            pickup: { enabled: bool(d?.pickup?.enabled, true), note: text(d?.pickup?.note, 300) || '' },
            local: { enabled: bool(d?.local?.enabled), fee: fee(d?.local?.fee), eta: text(d?.local?.eta, 40) || '1-2 days', areas: text(d?.local?.areas, 300) || '' },
            nationwide: { enabled: bool(d?.nationwide?.enabled), fee: fee(d?.nationwide?.fee), eta: text(d?.nationwide?.eta, 40) || '3-7 days' },
            freeOver: fee(d?.freeOver),
        };
    }

    async apply(a: Actor, input: any) {
        const s = await this.requireEnabled(a.churchId);
        if (await this.vendorRow(a.churchId, 'user_id = $2', [a.id])) throw new AppError('You already have a store', 409);
        const c = this.cleanVendorInput(input);
        if (!c.accepts_online && !c.accepts_offline) c.accepts_offline = true;
        if (!s.allow_offline_payment) c.accepts_offline = false;
        await this.assertMediaInput(a.churchId, input);
        const { rows: me } = await pool.query(
            `SELECT u.first_name, u.last_name, u.email, u.phone, COALESCE(u.member_id, (SELECT id FROM members WHERE user_id = u.id LIMIT 1)) AS member_id FROM users u WHERE u.id = $1`,
            [a.id]
        );
        const free = s.vendor_fee_monthly <= 0 && s.vendor_fee_annual <= 0;
        const plan = free ? 'free' : input.plan === 'annual' && s.vendor_fee_annual > 0 ? 'annual' : s.vendor_fee_monthly > 0 ? 'monthly' : 'annual';
        const trial = !free && s.free_trial_days > 0;
        const status = free || trial ? (s.require_vendor_approval ? 'pending' : 'active') : 'awaiting_payment';
        const slug = await uniqueSlug('marketplace_vendors', c.business_name, a.churchId);
        const { rows } = await pool.query(
            `INSERT INTO marketplace_vendors (church_id, user_id, member_id, slug, business_name, tagline, description, category, logo_media_id, banner_media_id,
                     owner_name, show_owner_name, phone, show_phone, whatsapp, show_whatsapp, email, show_email, address, city, state, show_address,
                     social, delivery, accepts_online, accepts_offline, offline_instructions, plan, status, subscription_expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,false,$25,$26,$27,$28,
                     CASE WHEN $29::int > 0 THEN NOW() + ($29::int || ' days')::interval ELSE NULL END)
             RETURNING *`,
            [a.churchId, a.id, me[0]?.member_id || null, slug, c.business_name, c.tagline, c.description, c.category, input.logoMediaId || null, input.bannerMediaId || null,
                c.owner_name || `${me[0]?.first_name || ''} ${me[0]?.last_name || ''}`.trim(), c.show_owner_name, c.phone || me[0]?.phone || null, c.show_phone,
                c.whatsapp, c.show_whatsapp, c.email || me[0]?.email || null, c.show_email, c.address, c.city, c.state, c.show_address,
                JSON.stringify(c.social), JSON.stringify(c.delivery), c.accepts_offline, c.offline_instructions, plan, status, trial ? s.free_trial_days : 0]
        );
        const v = rows[0];
        if (status === 'pending') {
            await notifyPermissionHolders(a.churchId, ['admin', 'super_admin', 'pastor'], 'New marketplace store to approve', `${v.business_name} wants to open a store.`, '/marketplace/admin?tab=vendors');
        }
        return this.shapeVendor(v, 'owner');
    }

    private async assertMediaInput(churchId: string, input: any) {
        if (input.logoMediaId) await mediaService.assertOwned([input.logoMediaId], churchId, 1, ['image']);
        if (input.bannerMediaId) await mediaService.assertOwned([input.bannerMediaId], churchId, 1, ['image']);
    }

    async updateVendor(a: Actor, input: any) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('You do not have a store yet', 404);
        const s = await this.settings(a.churchId);
        const c = this.cleanVendorInput(input, v);
        if (c.accepts_online && !v.paystack_subaccount_code) throw new AppError('Add your bank account first to accept online payments', 400);
        if (!s.allow_offline_payment) c.accepts_offline = false;
        if (!c.accepts_online && !c.accepts_offline) throw new AppError('Choose at least one way buyers can pay you', 400);
        await this.assertMediaInput(a.churchId, input);
        const { rows } = await pool.query(
            `UPDATE marketplace_vendors SET business_name=$2, tagline=$3, description=$4, category=$5,
                    logo_media_id = COALESCE($6, logo_media_id), banner_media_id = COALESCE($7, banner_media_id),
                    owner_name=$8, show_owner_name=$9, phone=$10, show_phone=$11, whatsapp=$12, show_whatsapp=$13, email=$14, show_email=$15,
                    address=$16, city=$17, state=$18, show_address=$19, social=$20, delivery=$21, accepts_online=$22, accepts_offline=$23,
                    offline_instructions=$24, updated_at=NOW()
              WHERE id=$1 RETURNING *`,
            [v.id, c.business_name, c.tagline, c.description, c.category, input.logoMediaId || null, input.bannerMediaId || null,
                c.owner_name, c.show_owner_name, c.phone, c.show_phone, c.whatsapp, c.show_whatsapp, c.email, c.show_email,
                c.address, c.city, c.state, c.show_address, JSON.stringify(c.social), JSON.stringify(c.delivery), c.accepts_online, c.accepts_offline, c.offline_instructions]
        );
        if (input.removeLogo) await pool.query(`UPDATE marketplace_vendors SET logo_media_id = NULL WHERE id = $1`, [v.id]);
        if (input.removeBanner) await pool.query(`UPDATE marketplace_vendors SET banner_media_id = NULL WHERE id = $1`, [v.id]);
        return this.shapeVendor(rows[0], 'owner');
    }

    async closeStore(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('You do not have a store', 404);
        const open = await pool.query(
            `SELECT COUNT(*)::int AS n FROM marketplace_orders WHERE vendor_id = $1 AND status IN ('paid','confirmed','processing','ready_for_pickup','out_for_delivery')`,
            [v.id]
        );
        if (open.rows[0].n > 0) throw new AppError(`Finish your ${open.rows[0].n} open order(s) before closing the store`, 400);
        await pool.query(`UPDATE marketplace_vendors SET status = 'closed', updated_at = NOW() WHERE id = $1`, [v.id]);
        await pool.query(`UPDATE marketplace_products SET status = 'archived', updated_at = NOW() WHERE vendor_id = $1 AND status = 'active'`, [v.id]);
        return { closed: true };
    }

    async banks() {
        return givingService.banks();
    }

    async setPayout(a: Actor, input: { bankCode?: string; accountNumber?: string }) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('You do not have a store yet', 404);
        const bankCode = String(input.bankCode || '');
        const accountNumber = String(input.accountNumber || '').replace(/\D/g, '');
        const resolved = await givingService.resolveAccount(bankCode, accountNumber);
        const banks = await this.banks().catch(() => [] as any[]);
        const bank = banks.find((b: any) => b.code === bankCode);
        let code: string;
        try {
            const payload = {
                business_name: `${v.business_name}`.slice(0, 100),
                settlement_bank: bankCode,
                account_number: accountNumber,
                percentage_charge: 0,
                description: `Marketplace vendor ${v.id}`,
                primary_contact_email: v.email || undefined,
                metadata: { vendor_id: v.id, church_id: a.churchId },
            };
            const r = v.paystack_subaccount_code
                ? await getPaystack().updateSubaccount(v.paystack_subaccount_code, payload)
                : await getPaystack().createSubaccount(payload);
            code = r?.data?.subaccount_code || v.paystack_subaccount_code;
        } catch (e: any) {
            throw new AppError(`Paystack could not save this account: ${e?.response?.data?.message || e.message}`, 502);
        }
        if (!code) throw new AppError('Paystack did not return a subaccount', 502);
        const { rows } = await pool.query(
            `UPDATE marketplace_vendors SET payout_bank_code=$2, payout_bank_name=$3, payout_account_last4=$4, payout_account_name=$5,
                    paystack_subaccount_code=$6, accepts_online=true, updated_at=NOW() WHERE id=$1 RETURNING *`,
            [v.id, bankCode, bank?.name || null, accountNumber.slice(-4), resolved.accountName, code]
        );
        return this.shapeVendor(rows[0], 'owner');
    }

    /** Start (or renew) the vendor's paid plan. Returns a Paystack link or activates directly. */
    async subscribe(a: Actor, planIn: string, returnUrl?: string) {
        const s = await this.requireEnabled(a.churchId);
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('Open your store first', 404);
        if (['rejected', 'suspended', 'closed'].includes(v.status)) throw new AppError(`Your store is ${v.status}; contact the church office`, 403);
        const plan = planIn === 'annual' ? 'annual' : 'monthly';
        const amount = plan === 'annual' ? s.vendor_fee_annual : s.vendor_fee_monthly;
        if (!(amount > 0)) throw new AppError(`There is no ${plan} fee — your store is free`, 400);
        const payout = await pool.query(`SELECT subaccount_code FROM church_payout_accounts WHERE church_id = $1`, [a.churchId]);
        const sub = payout.rows[0]?.subaccount_code;
        if (!sub) throw new AppError('The church has not set up online payments yet', 400);
        const { rows: me } = await pool.query(`SELECT email FROM users WHERE id = $1`, [a.id]);
        const fees = await platformFees.get();
        const platformFee = platformFees.vendorFeeCommission(fees, amount);
        const reference = `VND-${crypto.randomBytes(8).toString('hex')}`;
        await pool.query(
            `INSERT INTO marketplace_vendor_payments (church_id, vendor_id, reference, plan, amount, platform_fee) VALUES ($1,$2,$3,$4,$5,$6)`,
            [a.churchId, v.id, reference, plan, amount, platformFee]
        );
        const callback = returnUrl && returnUrl.startsWith(appUrl('')) ? returnUrl : appUrl(`/marketplace/sell?payment=${reference}`);
        let r: any;
        try {
            r = await getPaystack().initializeTransaction({
                email: me[0]?.email || v.email,
                amount: Math.round(amount * 100),
                reference,
                callback_url: callback,
                subaccount: sub,
                transaction_charge: Math.round(platformFee * 100),
                bearer: 'subaccount',
                metadata: { kind: 'marketplace_vendor_fee', vendor_id: v.id, church_id: a.churchId, plan },
            });
        } catch (e: any) {
            throw new AppError(`Could not start the payment: ${e?.response?.data?.message || e.message}`, 502);
        }
        return { reference, authorizationUrl: r?.data?.authorization_url, amount, plan };
    }

    async confirmVendorPayment(reference: string) {
        const { rows } = await pool.query(`SELECT * FROM marketplace_vendor_payments WHERE reference = $1`, [reference]);
        const p = rows[0];
        if (!p) throw new AppError('Unknown payment', 404);
        if (p.status === 'success') return { status: 'success', reference };
        const vr = await getPaystack().verifyTransaction(reference);
        const data = vr?.data;
        if (!vr?.status || !data) throw new AppError('Could not verify the payment', 502);
        if (data.status !== 'success') {
            if (['failed', 'abandoned'].includes(data.status)) await pool.query(`UPDATE marketplace_vendor_payments SET status = $2 WHERE reference = $1 AND status = 'initialized'`, [reference, data.status]);
            return { status: data.status, reference };
        }
        if (Number(data.amount) < Math.round(Number(p.amount) * 100)) throw new AppError('Payment amount does not match', 409);
        const client = await pool.connect();
        let vendor: any;
        try {
            await client.query('BEGIN');
            const locked = await client.query(`SELECT status FROM marketplace_vendor_payments WHERE reference = $1 FOR UPDATE`, [reference]);
            if (locked.rows[0].status === 'success') {
                await client.query('ROLLBACK');
                return { status: 'success', reference };
            }
            const s = await this.settings(p.church_id);
            const v = (await client.query(`SELECT * FROM marketplace_vendors WHERE id = $1 FOR UPDATE`, [p.vendor_id])).rows[0];
            const startFrom = v.subscription_expires_at && new Date(v.subscription_expires_at) > new Date() ? new Date(v.subscription_expires_at) : new Date();
            const end = new Date(startFrom);
            if (p.plan === 'annual') end.setFullYear(end.getFullYear() + 1);
            else end.setMonth(end.getMonth() + 1);
            const nextStatus = ['awaiting_payment', 'expired'].includes(v.status)
                ? (s.require_vendor_approval && !v.approved_at ? 'pending' : 'active')
                : v.status;
            await client.query(
                `UPDATE marketplace_vendor_payments SET status='success', paid_at=NOW(), period_start=$2, period_end=$3 WHERE reference=$1`,
                [reference, startFrom, end]
            );
            vendor = (await client.query(
                `UPDATE marketplace_vendors SET subscription_expires_at=$2, plan=$3, status=$4, expiry_reminded_at=NULL, updated_at=NOW() WHERE id=$1 RETURNING *`,
                [v.id, end, p.plan, nextStatus]
            )).rows[0];
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }
        await notifyUser(p.church_id, vendor.user_id, 'Store payment received', `Your ${p.plan} store fee was received. Your store is ${vendor.status === 'active' ? 'live' : 'waiting for approval'}.`, { actionUrl: '/marketplace/sell' });
        if (vendor.status === 'pending') {
            await notifyPermissionHolders(p.church_id, ['admin', 'super_admin', 'pastor'], 'New marketplace store to approve', `${vendor.business_name} has paid and wants to open a store.`, '/marketplace/admin?tab=vendors');
        }
        return { status: 'success', reference, vendorStatus: vendor.status };
    }

    async vendorStats(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('You do not have a store', 404);
        const { rows } = await pool.query(
            `SELECT
                (SELECT COUNT(*)::int FROM marketplace_products WHERE vendor_id = $1 AND deleted_at IS NULL AND status = 'active') AS active_products,
                (SELECT COUNT(*)::int FROM marketplace_products WHERE vendor_id = $1 AND deleted_at IS NULL AND stock IS NOT NULL AND stock <= 3 AND status = 'active') AS low_stock,
                (SELECT COUNT(*)::int FROM marketplace_orders WHERE vendor_id = $1 AND status IN ('paid','confirmed','processing','awaiting_offline_payment')) AS orders_to_handle,
                (SELECT COUNT(*)::int FROM marketplace_orders WHERE vendor_id = $1 AND payment_status = 'paid') AS paid_orders,
                (SELECT COALESCE(SUM(total - platform_fee),0) FROM marketplace_orders WHERE vendor_id = $1 AND payment_status = 'paid' AND status <> 'refunded') AS revenue,
                (SELECT COALESCE(SUM(total - platform_fee),0) FROM marketplace_orders WHERE vendor_id = $1 AND payment_status = 'paid' AND status <> 'refunded' AND paid_at >= date_trunc('month', NOW())) AS revenue_this_month,
                (SELECT COALESCE(SUM(view_count),0)::int FROM marketplace_products WHERE vendor_id = $1 AND deleted_at IS NULL) AS product_views,
                (SELECT COALESCE(SUM(vendor_unread),0)::int FROM marketplace_conversations WHERE vendor_id = $1) AS unread_messages`,
            [v.id]
        );
        const daily = await pool.query(
            `SELECT to_char(date_trunc('day', paid_at), 'YYYY-MM-DD') AS day, COUNT(*)::int AS orders, COALESCE(SUM(total),0) AS sales
               FROM marketplace_orders WHERE vendor_id = $1 AND payment_status = 'paid' AND paid_at >= NOW() - INTERVAL '30 days'
              GROUP BY 1 ORDER BY 1`,
            [v.id]
        );
        const top = await pool.query(
            `SELECT id, title, sales_count, view_count, price FROM marketplace_products WHERE vendor_id = $1 AND deleted_at IS NULL
              ORDER BY sales_count DESC, view_count DESC LIMIT 5`,
            [v.id]
        );
        return { ...rows[0], revenue: Number(rows[0].revenue), revenue_this_month: Number(rows[0].revenue_this_month), daily: daily.rows, top: top.rows };
    }

    async publicVendor(churchId: string, slugOrId: string, viewer: Viewer = 'member') {
        const isId = /^[0-9a-f-]{36}$/i.test(slugOrId);
        const v = await this.vendorRow(churchId, isId ? 'id = $2' : 'slug = $2', [slugOrId]);
        if (!v || v.status !== 'active') throw new AppError('Store not found', 404);
        await pool.query(`UPDATE marketplace_vendors SET view_count = view_count + 1 WHERE id = $1`, [v.id]);
        const products = await this.listProducts(churchId, { vendorId: v.id, pageSize: 60 }, null);
        const reviews = await pool.query(
            `SELECT r.rating, r.comment, r.vendor_reply, r.created_at, p.title AS product_title, u.first_name || ' ' || LEFT(u.last_name, 1) || '.' AS reviewer
               FROM marketplace_reviews r JOIN marketplace_products p ON p.id = r.product_id LEFT JOIN users u ON u.id = r.user_id
              WHERE r.vendor_id = $1 AND r.is_hidden = false ORDER BY r.created_at DESC LIMIT 20`,
            [v.id]
        );
        return { vendor: this.shapeVendor(v, viewer), products: products.products, reviews: reviews.rows };
    }

    // -----------------------------------------------------------------------
    // Products
    // -----------------------------------------------------------------------
    private async shapeProducts(rows: any[], viewerUserId: string | null) {
        const favs = new Set<string>();
        if (viewerUserId && rows.length) {
            const f = await pool.query(`SELECT product_id FROM marketplace_favorites WHERE user_id = $1 AND product_id = ANY($2::uuid[])`, [viewerUserId, rows.map((r) => r.id)]);
            f.rows.forEach((r) => favs.add(r.product_id));
        }
        return rows.map((r) => ({
            id: r.id,
            slug: r.slug,
            title: r.title,
            description: r.description,
            category: r.category,
            tags: r.tags,
            price: Number(r.price),
            compare_at_price: r.compare_at_price !== null && r.compare_at_price !== undefined ? Number(r.compare_at_price) : null,
            currency: r.currency,
            stock: r.stock,
            in_stock: r.stock === null || r.stock > 0,
            images: (r.images || []).map((id: string) => mediaUrl(id)),
            image_ids: r.images || [],
            pickup_available: r.pickup_available,
            delivery_available: r.delivery_available,
            is_service: r.is_service,
            status: r.status,
            status_reason: r.status_reason,
            is_featured: r.is_featured,
            rating_avg: Number(r.rating_avg || 0),
            rating_count: r.rating_count || 0,
            sales_count: r.sales_count || 0,
            view_count: r.view_count || 0,
            created_at: r.created_at,
            is_favorite: favs.has(r.id),
            vendor: r.vendor_slug ? { id: r.vendor_id, slug: r.vendor_slug, business_name: r.vendor_name, logo_url: mediaUrl(r.vendor_logo), rating_avg: Number(r.vendor_rating || 0) } : undefined,
        }));
    }

    async listProducts(
        churchId: string,
        f: { q?: string; category?: string; vendorId?: string; sort?: string; page?: number; pageSize?: number; featured?: boolean; minPrice?: number; maxPrice?: number; ids?: string[] },
        viewerUserId: string | null
    ) {
        const params: any[] = [churchId];
        const where = [`p.church_id = $1`, `p.deleted_at IS NULL`, `p.status = 'active'`, `v.status = 'active'`,
            `(v.plan = 'free' OR v.subscription_expires_at IS NULL OR v.subscription_expires_at > NOW())`];
        if (f.q) {
            params.push(`%${f.q.toLowerCase()}%`);
            where.push(`(LOWER(p.title) LIKE $${params.length} OR LOWER(COALESCE(p.description,'')) LIKE $${params.length} OR LOWER(v.business_name) LIKE $${params.length} OR LOWER(array_to_string(p.tags,' ')) LIKE $${params.length})`);
        }
        if (f.category) {
            params.push(f.category);
            where.push(`p.category = $${params.length}`);
        }
        if (f.vendorId) {
            params.push(f.vendorId);
            where.push(`p.vendor_id = $${params.length}`);
        }
        if (f.featured) where.push(`p.is_featured = true`);
        if (f.minPrice !== undefined && Number.isFinite(f.minPrice)) {
            params.push(f.minPrice);
            where.push(`p.price >= $${params.length}`);
        }
        if (f.maxPrice !== undefined && Number.isFinite(f.maxPrice)) {
            params.push(f.maxPrice);
            where.push(`p.price <= $${params.length}`);
        }
        if (f.ids?.length) {
            params.push(f.ids);
            where.push(`p.id = ANY($${params.length}::uuid[])`);
        }
        const order = {
            newest: 'p.created_at DESC',
            price_low: 'p.price ASC',
            price_high: 'p.price DESC',
            popular: 'p.sales_count DESC, p.view_count DESC',
            rating: 'p.rating_avg DESC, p.rating_count DESC',
        }[f.sort || 'newest'] || 'p.is_featured DESC, p.created_at DESC';
        const pageSize = Math.min(60, Math.max(1, f.pageSize || 24));
        const pg = Math.max(1, f.page || 1);
        const base = `FROM marketplace_products p JOIN marketplace_vendors v ON v.id = p.vendor_id WHERE ${where.join(' AND ')}`;
        const total = (await pool.query(`SELECT COUNT(*)::int AS n ${base}`, params)).rows[0].n;
        params.push(pageSize, (pg - 1) * pageSize);
        const { rows } = await pool.query(
            `SELECT p.*, v.slug AS vendor_slug, v.business_name AS vendor_name, v.logo_media_id AS vendor_logo, v.rating_avg AS vendor_rating
               ${base} ORDER BY ${order} LIMIT $${params.length - 1} OFFSET $${params.length}`,
            params
        );
        return { products: await this.shapeProducts(rows, viewerUserId), total, page: pg, pageSize };
    }

    async getProduct(churchId: string, idOrSlug: string, viewerUserId: string | null, viewer: Viewer = 'member') {
        const isId = /^[0-9a-f-]{36}$/i.test(idOrSlug);
        const { rows } = await pool.query(
            `SELECT p.*, v.slug AS vendor_slug, v.business_name AS vendor_name, v.logo_media_id AS vendor_logo, v.rating_avg AS vendor_rating, v.user_id AS vendor_user_id
               FROM marketplace_products p JOIN marketplace_vendors v ON v.id = p.vendor_id
              WHERE p.church_id = $1 AND ${isId ? 'p.id' : 'p.slug'} = $2 AND p.deleted_at IS NULL`,
            [churchId, idOrSlug]
        );
        const p = rows[0];
        if (!p) throw new AppError('Product not found', 404);
        const isOwner = viewerUserId && p.vendor_user_id === viewerUserId;
        const vendorRow = await this.vendorRow(churchId, 'id = $2', [p.vendor_id]);
        const vendorLive = vendorRow.status === 'active' && (vendorRow.plan === 'free' || !vendorRow.subscription_expires_at || new Date(vendorRow.subscription_expires_at) > new Date());
        if (!isOwner && viewer !== 'admin' && (p.status !== 'active' || !vendorLive)) throw new AppError('Product not found', 404);
        if (!isOwner) await pool.query(`UPDATE marketplace_products SET view_count = view_count + 1 WHERE id = $1`, [p.id]);
        const [shaped] = await this.shapeProducts([p], viewerUserId);
        const reviews = await pool.query(
            `SELECT r.id, r.rating, r.comment, r.vendor_reply, r.created_at, u.first_name || ' ' || LEFT(COALESCE(u.last_name,''), 1) || '.' AS reviewer
               FROM marketplace_reviews r LEFT JOIN users u ON u.id = r.user_id WHERE r.product_id = $1 AND r.is_hidden = false ORDER BY r.created_at DESC LIMIT 30`,
            [p.id]
        );
        const related = await this.listProducts(churchId, { vendorId: p.vendor_id, pageSize: 7 }, viewerUserId);
        const share = await this.shareLinks(churchId, p.slug);
        return {
            product: shaped,
            vendor: this.shapeVendor(vendorRow, isOwner ? 'owner' : viewer === 'admin' ? 'admin' : viewer),
            reviews: reviews.rows,
            related: related.products.filter((r: any) => r.id !== p.id).slice(0, 6),
            share,
            can_review: viewerUserId ? await this.canReview(p.id, viewerUserId) : false,
        };
    }

    async shareLinks(churchId: string, productSlug: string) {
        const ws = await pool.query(`SELECT website_url FROM website_settings WHERE church_id = $1`, [churchId]).catch(() => ({ rows: [] as any[] }));
        const ms = await this.settings(churchId);
        const { rows } = await pool.query(`SELECT slug FROM churches WHERE id = $1`, [churchId]);
        const site = ws.rows[0]?.website_url && ms.show_on_website ? String(ws.rows[0].website_url).replace(/\/$/, '') : null;
        const link = site ? `${site}/shop/p/${productSlug}` : appUrl(`/shop/${rows[0]?.slug}/p/${productSlug}`);
        return { url: link };
    }

    private async canReview(productId: string, userId: string): Promise<boolean> {
        const { rows } = await pool.query(
            `SELECT 1 FROM marketplace_orders o JOIN marketplace_order_items i ON i.order_id = o.id
              WHERE o.buyer_user_id = $2 AND i.product_id = $1 AND o.status IN ('delivered','completed')
                AND NOT EXISTS (SELECT 1 FROM marketplace_reviews r WHERE r.product_id = $1 AND r.user_id = $2) LIMIT 1`,
            [productId, userId]
        );
        return rows.length > 0;
    }

    private async myLiveVendor(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('Open your store first', 404);
        if (['rejected', 'suspended', 'closed'].includes(v.status)) throw new AppError(`Your store is ${v.status}`, 403);
        return v;
    }

    private async cleanProduct(a: Actor, input: any, existing?: any) {
        const s = await this.settings(a.churchId);
        const title = input.title !== undefined ? requiredText(input.title, 150, 'Title') : existing.title;
        const price = input.price !== undefined ? Number(input.price) : Number(existing.price);
        if (!Number.isFinite(price) || price < 0 || price > 100_000_000) throw new AppError('Enter a valid price', 400);
        const compare = input.compareAtPrice !== undefined ? (input.compareAtPrice === null || input.compareAtPrice === '' ? null : Number(input.compareAtPrice)) : existing?.compare_at_price ?? null;
        if (compare !== null && (!Number.isFinite(compare) || compare <= price)) throw new AppError('The "was" price must be higher than the price', 400);
        const stock = input.stock !== undefined ? (input.stock === null || input.stock === '' ? null : Math.floor(Number(input.stock))) : existing?.stock ?? null;
        if (stock !== null && (!Number.isFinite(stock) || stock < 0 || stock > 1_000_000)) throw new AppError('Stock must be 0 or more (leave blank for unlimited)', 400);
        const images = input.imageIds !== undefined ? await mediaService.assertOwned(input.imageIds, a.churchId, 8, ['image']) : existing?.images || [];
        const category = input.category !== undefined ? text(input.category, 60) : existing?.category ?? null;
        if (category && Array.isArray(s.categories) && s.categories.length && !s.categories.includes(category)) throw new AppError('Choose one of the categories', 400);
        const tags = input.tags !== undefined
            ? (Array.isArray(input.tags) ? input.tags : String(input.tags).split(',')).map((t: any) => String(t).trim().toLowerCase().slice(0, 30)).filter(Boolean).slice(0, 10)
            : existing?.tags || [];
        return {
            title, price: money(price), compare: compare === null ? null : money(compare), stock, images, category, tags,
            description: input.description !== undefined ? text(input.description, 5000) : existing?.description ?? null,
            pickup: input.pickupAvailable !== undefined ? bool(input.pickupAvailable) : existing?.pickup_available ?? true,
            delivery: input.deliveryAvailable !== undefined ? bool(input.deliveryAvailable) : existing?.delivery_available ?? true,
            isService: input.isService !== undefined ? bool(input.isService) : existing?.is_service ?? false,
            requireApproval: s.require_product_approval,
        };
    }

    async vendorProducts(a: Actor) {
        const v = await this.myLiveVendor(a);
        const { rows } = await pool.query(`SELECT * FROM marketplace_products WHERE vendor_id = $1 AND deleted_at IS NULL ORDER BY created_at DESC LIMIT 500`, [v.id]);
        return this.shapeProducts(rows, a.id);
    }

    async createProduct(a: Actor, input: any) {
        const v = await this.myLiveVendor(a);
        const c = await this.cleanProduct(a, input);
        const status = input.status === 'draft' ? 'draft' : c.requireApproval ? 'pending' : 'active';
        const slug = await uniqueSlug('marketplace_products', `${c.title}`, a.churchId);
        const { rows } = await pool.query(
            `INSERT INTO marketplace_products (church_id, vendor_id, slug, title, description, category, tags, price, compare_at_price, stock, images,
                                               pickup_available, delivery_available, is_service, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
            [a.churchId, v.id, slug, c.title, c.description, c.category, c.tags, c.price, c.compare, c.stock, JSON.stringify(c.images), c.pickup, c.delivery, c.isService, status]
        );
        if (status === 'pending') await notifyPermissionHolders(a.churchId, ['admin', 'super_admin'], 'Product to approve', `${v.business_name} added "${c.title}".`, '/marketplace/admin?tab=products');
        return (await this.shapeProducts(rows, a.id))[0];
    }

    async updateProduct(a: Actor, id: string, input: any) {
        const v = await this.myLiveVendor(a);
        const { rows: ex } = await pool.query(`SELECT * FROM marketplace_products WHERE id = $1 AND vendor_id = $2 AND deleted_at IS NULL`, [id, v.id]);
        if (!ex[0]) throw new AppError('Product not found', 404);
        const c = await this.cleanProduct(a, input, ex[0]);
        let status = ex[0].status;
        if (input.status === 'draft' || input.status === 'archived') status = input.status;
        else if (input.status === 'active' || ex[0].status === 'rejected') status = c.requireApproval ? 'pending' : 'active';
        else if (c.requireApproval && status === 'active' && (input.title !== undefined || input.description !== undefined || input.imageIds !== undefined)) status = 'pending';
        const { rows } = await pool.query(
            `UPDATE marketplace_products SET title=$2, description=$3, category=$4, tags=$5, price=$6, compare_at_price=$7, stock=$8, images=$9,
                    pickup_available=$10, delivery_available=$11, is_service=$12, status=$13::varchar, status_reason = CASE WHEN $13::varchar = 'rejected' THEN status_reason ELSE NULL END, updated_at=NOW()
              WHERE id=$1 RETURNING *`,
            [id, c.title, c.description, c.category, c.tags, c.price, c.compare, c.stock, JSON.stringify(c.images), c.pickup, c.delivery, c.isService, status]
        );
        return (await this.shapeProducts(rows, a.id))[0];
    }

    async deleteProduct(a: Actor, id: string) {
        const v = await this.myLiveVendor(a);
        const r = await pool.query(`UPDATE marketplace_products SET deleted_at = NOW(), status = 'archived' WHERE id = $1 AND vendor_id = $2 AND deleted_at IS NULL`, [id, v.id]);
        if (!r.rowCount) throw new AppError('Product not found', 404);
        return { deleted: true };
    }

    async toggleFavorite(a: Actor, productId: string) {
        const exists = await pool.query(`DELETE FROM marketplace_favorites WHERE user_id = $1 AND product_id = $2`, [a.id, productId]);
        if (exists.rowCount) return { favorite: false };
        const p = await pool.query(`SELECT 1 FROM marketplace_products WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [productId, a.churchId]);
        if (!p.rowCount) throw new AppError('Product not found', 404);
        await pool.query(`INSERT INTO marketplace_favorites (user_id, product_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [a.id, productId]);
        return { favorite: true };
    }

    async favorites(a: Actor) {
        const { rows } = await pool.query(`SELECT product_id FROM marketplace_favorites WHERE user_id = $1 ORDER BY created_at DESC LIMIT 200`, [a.id]);
        if (!rows.length) return [];
        return (await this.listProducts(a.churchId, { ids: rows.map((r) => r.product_id), pageSize: 60 }, a.id)).products;
    }

    async recordShare(churchId: string, productId: string) {
        await pool.query(`UPDATE marketplace_products SET share_count = share_count + 1 WHERE id = $1 AND church_id = $2`, [productId, churchId]);
        return { shared: true };
    }

    // -----------------------------------------------------------------------
    // Checkout and orders
    // -----------------------------------------------------------------------
    async quote(churchId: string, input: any) {
        const items = Array.isArray(input?.items) ? input.items : [];
        if (!items.length) throw new AppError('Your cart is empty', 400);
        if (items.length > 30) throw new AppError('At most 30 different items per order', 400);
        const ids = items.map((i: any) => String(i.productId));
        if (ids.some((i: string) => !/^[0-9a-f-]{36}$/i.test(i))) throw new AppError('Invalid product in cart', 400);
        const { rows } = await pool.query(
            `SELECT p.*, v.status AS vendor_status, v.plan AS vendor_plan, v.subscription_expires_at, v.delivery AS vendor_delivery,
                    v.accepts_online, v.accepts_offline, v.paystack_subaccount_code, v.business_name, v.offline_instructions
               FROM marketplace_products p JOIN marketplace_vendors v ON v.id = p.vendor_id
              WHERE p.church_id = $1 AND p.id = ANY($2::uuid[]) AND p.deleted_at IS NULL`,
            [churchId, ids]
        );
        const byId = new Map(rows.map((r) => [r.id, r]));
        const vendorIds = new Set(rows.map((r) => r.vendor_id));
        if (vendorIds.size > 1) throw new AppError('Please check out one store at a time', 400);
        const lines = items.map((i: any) => {
            const p = byId.get(String(i.productId));
            if (!p || p.status !== 'active') throw new AppError('An item in your cart is no longer available', 409);
            const vendorLive = p.vendor_status === 'active' && (p.vendor_plan === 'free' || !p.subscription_expires_at || new Date(p.subscription_expires_at) > new Date());
            if (!vendorLive) throw new AppError(`${p.business_name} is not taking orders right now`, 409);
            const qty = Math.floor(Number(i.quantity) || 1);
            if (qty < 1 || qty > 999) throw new AppError('Quantity must be between 1 and 999', 400);
            if (p.stock !== null && p.stock < qty) throw new AppError(`Only ${p.stock} of "${p.title}" left`, 409);
            return { product: p, qty, unit: Number(p.price), line: money(Number(p.price) * qty) };
        });
        const v = lines[0].product;
        const subtotal = money(lines.reduce((s: number, l: any) => s + l.line, 0));
        const method = ['pickup', 'local', 'nationwide'].includes(input.deliveryMethod) ? input.deliveryMethod : 'pickup';
        const d = v.vendor_delivery || {};
        if (method === 'pickup' && (!d.pickup?.enabled || lines.some((l: any) => !l.product.pickup_available))) throw new AppError('Pickup is not available for this order', 400);
        if (method !== 'pickup' && lines.some((l: any) => !l.product.delivery_available && !l.product.is_service)) throw new AppError('Delivery is not available for one of the items', 400);
        if (method === 'local' && !d.local?.enabled) throw new AppError('This store does not deliver locally', 400);
        if (method === 'nationwide' && !d.nationwide?.enabled) throw new AppError('This store does not deliver nationwide', 400);
        let deliveryFee = method === 'local' ? Number(d.local.fee || 0) : method === 'nationwide' ? Number(d.nationwide.fee || 0) : 0;
        if (deliveryFee > 0 && Number(d.freeOver || 0) > 0 && subtotal >= Number(d.freeOver)) deliveryFee = 0;
        const total = money(subtotal + deliveryFee);
        const fees = await platformFees.get();
        const onlineAvailable = !!v.accepts_online && !!v.paystack_subaccount_code && !!process.env.PAYSTACK_SECRET_KEY;
        const s = await this.settings(churchId);
        return {
            vendorId: v.vendor_id,
            vendorName: v.business_name,
            lines,
            subtotal,
            deliveryFee: money(deliveryFee),
            deliveryMethod: method,
            total,
            platformFee: onlineAvailable ? platformFees.orderCommission(fees, total) : 0,
            paymentOptions: { online: onlineAvailable, offline: !!v.accepts_offline && s.allow_offline_payment },
            offlineInstructions: v.offline_instructions,
            eta: method === 'local' ? d.local?.eta : method === 'nationwide' ? d.nationwide?.eta : null,
            pickupNote: method === 'pickup' ? d.pickup?.note : null,
        };
    }

    async checkout(
        churchId: string,
        buyer: { userId: string | null; name?: string; email?: string; phone?: string },
        input: any,
        source: 'app' | 'website',
        returnUrl?: string | null
    ) {
        await this.requireEnabled(churchId);
        const q = await this.quote(churchId, input);
        let name = text(buyer.name ?? input.name, 120);
        let email = text(buyer.email ?? input.email, 160)?.toLowerCase() || null;
        let phone = text(buyer.phone ?? input.phone, 30);
        if (buyer.userId) {
            const { rows } = await pool.query(
                `SELECT u.first_name, u.last_name, u.email, COALESCE(u.phone, u.phone_number, m.phone) AS phone
                   FROM users u LEFT JOIN members m ON m.id = u.member_id OR m.user_id = u.id WHERE u.id = $1 LIMIT 1`,
                [buyer.userId]
            );
            name = name || `${rows[0]?.first_name || ''} ${rows[0]?.last_name || ''}`.trim();
            email = email || rows[0]?.email;
            phone = phone || rows[0]?.phone;
            const vu = await pool.query(`SELECT user_id FROM marketplace_vendors WHERE id = $1`, [q.vendorId]);
            if (vu.rows[0]?.user_id === buyer.userId) throw new AppError('You cannot buy from your own store', 400);
        }
        if (!name) throw new AppError('Enter your name', 400);
        if (!email || !isEmail(email)) throw new AppError('Enter a valid email for your receipt', 400);
        if (q.deliveryMethod !== 'pickup' && !phone) throw new AppError('Enter a phone number for delivery', 400);
        const method = input.paymentMethod === 'offline' ? 'offline' : 'online';
        if (method === 'online' && !q.paymentOptions.online) throw new AppError('This store does not take online payments — choose "Pay the seller directly"', 400);
        if (method === 'offline' && !q.paymentOptions.offline) throw new AppError('This store only takes online payments', 400);
        let address: any = null;
        if (q.deliveryMethod !== 'pickup') {
            const a = input.address || {};
            address = { line1: requiredText(a.line1, 200, 'Delivery address'), city: requiredText(a.city, 80, 'City'), state: text(a.state, 80), landmark: text(a.landmark, 160) };
        }
        const platformFee = method === 'online' ? q.platformFee : 0;
        const client = await pool.connect();
        let order: any;
        try {
            await client.query('BEGIN');
            // Reserve stock atomically
            for (const l of q.lines) {
                if (l.product.stock !== null) {
                    const r = await client.query(`UPDATE marketplace_products SET stock = stock - $2, updated_at = NOW() WHERE id = $1 AND stock >= $2 RETURNING stock`, [l.product.id, l.qty]);
                    if (!r.rowCount) throw new AppError(`"${l.product.title}" just sold out`, 409);
                }
            }
            const reference = method === 'online' ? `MKT-${crypto.randomBytes(8).toString('hex')}` : null;
            const status = method === 'online' ? 'pending_payment' : 'awaiting_offline_payment';
            order = (await client.query(
                `INSERT INTO marketplace_orders (church_id, vendor_id, order_number, buyer_user_id, buyer_name, buyer_email, buyer_phone, status, payment_method,
                                                 subtotal, delivery_fee, total, platform_fee, delivery_method, delivery_address, notes, reference, public_token)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
                [churchId, q.vendorId, orderNumber(), buyer.userId, name, email, phone, status, method, q.subtotal, q.deliveryFee, q.total, platformFee,
                    q.deliveryMethod, address ? JSON.stringify(address) : null, text(input.notes, 500), reference, crypto.randomBytes(16).toString('hex')]
            )).rows[0];
            for (const l of q.lines) {
                await client.query(
                    `INSERT INTO marketplace_order_items (order_id, product_id, title, image_media_id, unit_price, quantity, line_total) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
                    [order.id, l.product.id, l.product.title, (l.product.images || [])[0] || null, l.unit, l.qty, l.line]
                );
            }
            await client.query(`INSERT INTO marketplace_order_events (order_id, status, note, actor_user_id) VALUES ($1,$2,$3,$4)`,
                [order.id, status, `Order placed from the ${source === 'website' ? 'website' : 'app'}`, buyer.userId]);
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }

        let authorizationUrl: string | null = null;
        if (method === 'online') {
            const sub = q.lines[0].product.paystack_subaccount_code;
            const callback = returnUrl ? returnUrl.replace('{token}', order.public_token) : (buyer.userId ? appUrl(`/marketplace/orders/${order.id}?ref=${order.reference}`) : appUrl(`/shop/${await this.churchSlug(churchId)}/order/${order.public_token}`));
            try {
                const r = await getPaystack().initializeTransaction({
                    email: email!,
                    amount: Math.round(q.total * 100),
                    reference: order.reference,
                    callback_url: callback,
                    subaccount: sub,
                    transaction_charge: Math.round(platformFee * 100),
                    bearer: 'subaccount',
                    metadata: { kind: 'marketplace_order', order_id: order.id, church_id: churchId, order_number: order.order_number },
                });
                authorizationUrl = r?.data?.authorization_url || null;
            } catch (e: any) {
                await this.cancelOrder(order.id, 'Payment could not be started', null);
                throw new AppError(`Could not start the payment: ${e?.response?.data?.message || e.message}`, 502);
            }
        } else {
            await this.notifyVendorOfOrder(order);
        }
        return { order: await this.orderDetail(order.id), authorizationUrl, offlineInstructions: method === 'offline' ? q.offlineInstructions : null };
    }

    async confirmOrderPayment(reference: string) {
        const { rows } = await pool.query(`SELECT * FROM marketplace_orders WHERE reference = $1`, [reference]);
        const o = rows[0];
        if (!o) throw new AppError('Unknown order payment', 404);
        if (o.payment_status === 'paid') return { status: 'success', orderId: o.id, token: o.public_token };
        const vr = await getPaystack().verifyTransaction(reference);
        const data = vr?.data;
        if (!vr?.status || !data) throw new AppError('Could not verify the payment', 502);
        if (data.status !== 'success') {
            if (['failed', 'abandoned'].includes(data.status) && o.status === 'pending_payment') await this.cancelOrder(o.id, `Payment ${data.status}`, null);
            return { status: data.status, orderId: o.id, token: o.public_token };
        }
        if (Number(data.amount) < Math.round(Number(o.total) * 100)) {
            logger.error(`Marketplace ${reference}: amount mismatch ${data.amount} vs ${o.total}`);
            throw new AppError('Payment amount does not match; contact the seller', 409);
        }
        const client = await pool.connect();
        let changed = false;
        try {
            await client.query('BEGIN');
            const lock = await client.query(`SELECT payment_status, status, stock_released FROM marketplace_orders WHERE id = $1 FOR UPDATE`, [o.id]);
            if (lock.rows[0].payment_status !== 'paid') {
                // If the order was auto-cancelled (stock released) and then paid, take the stock again where possible
                if (lock.rows[0].stock_released) {
                    const items = await client.query(`SELECT product_id, quantity FROM marketplace_order_items WHERE order_id = $1`, [o.id]);
                    for (const it of items.rows) {
                        await client.query(`UPDATE marketplace_products SET stock = GREATEST(stock - $2, 0) WHERE id = $1 AND stock IS NOT NULL`, [it.product_id, it.quantity]);
                    }
                }
                await client.query(
                    `UPDATE marketplace_orders SET payment_status='paid', status='paid', paid_at=NOW(), stock_released=false, cancelled_reason=NULL, updated_at=NOW() WHERE id=$1`,
                    [o.id]
                );
                await client.query(`INSERT INTO marketplace_order_events (order_id, status, note) VALUES ($1,'paid','Payment received online')`, [o.id]);
                await client.query(`UPDATE marketplace_products p SET sales_count = sales_count + i.quantity FROM marketplace_order_items i WHERE i.order_id = $1 AND p.id = i.product_id`, [o.id]);
                await client.query(`UPDATE marketplace_vendors SET sales_count = sales_count + 1 WHERE id = $1`, [o.vendor_id]);
                changed = true;
            }
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }
        if (changed) {
            await this.notifyVendorOfOrder({ ...o, status: 'paid' });
            await this.emailBuyer(o.id, 'Payment received — your order is confirmed');
        }
        return { status: 'success', orderId: o.id, token: o.public_token };
    }

    private async notifyVendorOfOrder(o: any) {
        const v = (await pool.query(`SELECT user_id, business_name, email FROM marketplace_vendors WHERE id = $1`, [o.vendor_id])).rows[0];
        if (!v) return;
        const paid = o.status === 'paid';
        await notifyUser(o.church_id, v.user_id, paid ? `New paid order ${o.order_number}` : `New order ${o.order_number}`,
            `${o.buyer_name} ordered ₦${Number(o.total).toLocaleString()} from ${v.business_name}.${paid ? ' It is paid — please prepare it.' : ' They will pay you directly; mark it paid when you receive the money.'}`,
            {
                actionUrl: `/marketplace/sell?tab=orders&order=${o.id}`, type: 'marketplace_order',
                email: { to: v.email, subject: `New order ${o.order_number}`, html: `<p>You have a new order <strong>${esc(o.order_number)}</strong> from ${esc(o.buyer_name)} for <strong>₦${Number(o.total).toLocaleString()}</strong>.</p><p><a href="${appUrl(`/marketplace/sell?tab=orders&order=${o.id}`)}">Open the order</a></p>` },
            });
    }

    private async emailBuyer(orderId: string, headline: string) {
        const o = await this.orderDetail(orderId);
        const items = o.items.map((i: any) => `<tr><td style="padding:6px 0">${esc(i.title)} × ${i.quantity}</td><td style="text-align:right">₦${Number(i.line_total).toLocaleString()}</td></tr>`).join('');
        const track = o.buyer_user_id ? appUrl(`/marketplace/orders/${o.id}`) : appUrl(`/shop/${await this.churchSlug(o.church_id)}/order/${o.public_token}`);
        const html = `<p>Hello ${esc(o.buyer_name)},</p><p>${esc(headline)}.</p>
            <p><strong>Order ${esc(o.order_number)}</strong> from ${esc(o.vendor.business_name)}</p>
            <table style="width:100%;border-collapse:collapse;font-size:14px">${items}
              <tr><td style="padding:6px 0">Delivery</td><td style="text-align:right">₦${Number(o.delivery_fee).toLocaleString()}</td></tr>
              <tr><td style="padding:6px 0"><strong>Total</strong></td><td style="text-align:right"><strong>₦${Number(o.total).toLocaleString()}</strong></td></tr></table>
            <p>Status: <strong>${esc(ORDER_STATUS_LABEL[o.status] || o.status)}</strong></p>
            <p><a href="${track}">Track your order</a></p>`;
        await notifyUser(o.church_id, o.buyer_user_id, `Order ${o.order_number}: ${ORDER_STATUS_LABEL[o.status] || o.status}`, headline,
            { actionUrl: `/marketplace/orders/${o.id}`, type: 'marketplace_order', email: { to: o.buyer_email, subject: `${headline} (${o.order_number})`, html } });
    }

    async orderDetail(orderId: string) {
        const { rows } = await pool.query(
            `SELECT o.*, v.business_name, v.slug AS vendor_slug, v.user_id AS vendor_user_id, v.logo_media_id, v.offline_instructions,
                    v.phone AS vendor_phone, v.whatsapp AS vendor_whatsapp, v.email AS vendor_email, v.show_phone, v.show_whatsapp, v.show_email,
                    v.delivery AS vendor_delivery
               FROM marketplace_orders o JOIN marketplace_vendors v ON v.id = o.vendor_id WHERE o.id = $1`,
            [orderId]
        );
        const o = rows[0];
        if (!o) throw new AppError('Order not found', 404);
        const items = await pool.query(`SELECT id, product_id, title, image_media_id, unit_price, quantity, line_total FROM marketplace_order_items WHERE order_id = $1`, [orderId]);
        const events = await pool.query(`SELECT status, note, created_at FROM marketplace_order_events WHERE order_id = $1 ORDER BY created_at`, [orderId]);
        return {
            id: o.id, church_id: o.church_id, order_number: o.order_number, status: o.status, status_label: ORDER_STATUS_LABEL[o.status] || o.status,
            payment_method: o.payment_method, payment_status: o.payment_status, subtotal: Number(o.subtotal), delivery_fee: Number(o.delivery_fee),
            total: Number(o.total), platform_fee: Number(o.platform_fee), vendor_receives: money(Number(o.total) - Number(o.platform_fee) - (o.payment_method === 'online' ? paystackLocalFee(Number(o.total)) : 0)),
            currency: o.currency, delivery_method: o.delivery_method, delivery_address: o.delivery_address, notes: o.notes,
            buyer_user_id: o.buyer_user_id, buyer_name: o.buyer_name, buyer_email: o.buyer_email, buyer_phone: o.buyer_phone,
            reference: o.reference, public_token: o.public_token, paid_at: o.paid_at, cancelled_reason: o.cancelled_reason, created_at: o.created_at,
            next_statuses: ORDER_FLOW[o.status] || [],
            vendor: {
                id: o.vendor_id, slug: o.vendor_slug, business_name: o.business_name, user_id: o.vendor_user_id, logo_url: mediaUrl(o.logo_media_id),
                offline_instructions: o.payment_method === 'offline' ? o.offline_instructions : null,
                phone: o.show_phone ? o.vendor_phone : null, whatsapp: o.show_whatsapp ? o.vendor_whatsapp : null, email: o.show_email ? o.vendor_email : null,
                pickup_note: o.delivery_method === 'pickup' ? o.vendor_delivery?.pickup?.note || null : null,
            },
            items: items.rows.map((i) => ({ ...i, unit_price: Number(i.unit_price), line_total: Number(i.line_total), image_url: mediaUrl(i.image_media_id) })),
            events: events.rows.map((e) => ({ ...e, label: ORDER_STATUS_LABEL[e.status] || e.status })),
        };
    }

    async orderFor(a: Actor, orderId: string) {
        const o = await this.orderDetail(orderId);
        if (o.church_id !== a.churchId) throw new AppError('Order not found', 404);
        const isBuyer = o.buyer_user_id === a.id;
        const isVendor = o.vendor.user_id === a.id;
        if (!isBuyer && !isVendor && !(await can(a, 'marketplace', 'view'))) throw new AppError('Order not found', 404);
        let review: any = null;
        if (isBuyer && ['delivered', 'completed'].includes(o.status)) {
            const r = await pool.query(`SELECT product_id FROM marketplace_reviews WHERE user_id = $1 AND order_id = $2`, [a.id, o.id]);
            review = { reviewed: r.rows.map((x) => x.product_id) };
        }
        return { ...o, viewer: isVendor ? 'vendor' : isBuyer ? 'buyer' : 'admin', review };
    }

    async orderByToken(churchId: string, token: string) {
        if (!/^[0-9a-f]{32}$/.test(token)) throw new AppError('Order not found', 404);
        const { rows } = await pool.query(`SELECT id FROM marketplace_orders WHERE public_token = $1 AND church_id = $2`, [token, churchId]);
        if (!rows[0]) throw new AppError('Order not found', 404);
        const o = await this.orderDetail(rows[0].id);
        // Guests see their own order without the vendor's private fields or platform figures
        const { platform_fee, vendor_receives, buyer_user_id, church_id, reference, ...rest } = o as any;
        return rest;
    }

    async myOrders(a: Actor) {
        const { rows } = await pool.query(
            `SELECT o.id, o.order_number, o.status, o.payment_status, o.payment_method, o.total, o.created_at, v.business_name, v.slug AS vendor_slug,
                    (SELECT COUNT(*)::int FROM marketplace_order_items i WHERE i.order_id = o.id) AS item_count,
                    (SELECT i.image_media_id FROM marketplace_order_items i WHERE i.order_id = o.id LIMIT 1) AS image_id
               FROM marketplace_orders o JOIN marketplace_vendors v ON v.id = o.vendor_id
              WHERE o.buyer_user_id = $1 ORDER BY o.created_at DESC LIMIT 200`,
            [a.id]
        );
        return rows.map((r) => ({ ...r, total: Number(r.total), status_label: ORDER_STATUS_LABEL[r.status], image_url: mediaUrl(r.image_id) }));
    }

    async vendorOrders(a: Actor, status?: string) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        if (!v) throw new AppError('You do not have a store', 404);
        const params: any[] = [v.id];
        let filter = '';
        if (status === 'open') filter = `AND o.status IN ('awaiting_offline_payment','paid','confirmed','processing','ready_for_pickup','out_for_delivery')`;
        else if (status && ORDER_FLOW[status]) {
            params.push(status);
            filter = `AND o.status = $2`;
        } else filter = `AND o.status <> 'pending_payment'`;
        const { rows } = await pool.query(
            `SELECT o.id, o.order_number, o.status, o.payment_status, o.payment_method, o.total, o.platform_fee, o.delivery_method, o.buyer_name, o.buyer_phone, o.created_at,
                    (SELECT COUNT(*)::int FROM marketplace_order_items i WHERE i.order_id = o.id) AS item_count
               FROM marketplace_orders o WHERE o.vendor_id = $1 ${filter} ORDER BY o.created_at DESC LIMIT 300`,
            params
        );
        return rows.map((r) => ({ ...r, total: Number(r.total), platform_fee: Number(r.platform_fee), status_label: ORDER_STATUS_LABEL[r.status] }));
    }

    async vendorUpdateOrder(a: Actor, orderId: string, status: string, note?: string) {
        const o = await this.orderFor(a, orderId);
        const isAdmin = o.viewer === 'admin' && (await can(a, 'marketplace', 'edit'));
        if (o.viewer !== 'vendor' && !isAdmin) throw new AppError('Only the seller can update this order', 403);
        if (!(ORDER_FLOW[o.status] || []).includes(status)) throw new AppError(`An order that is "${o.status_label}" cannot move to "${ORDER_STATUS_LABEL[status] || status}"`, 400);
        if (status === 'paid' && o.payment_method !== 'offline') throw new AppError('Online orders are marked paid automatically', 400);
        if (status === 'cancelled') {
            await this.cancelOrder(o.id, text(note, 300) || 'Cancelled by the seller', a.id);
        } else {
            const paidNow = status === 'paid';
            await pool.query(
                `UPDATE marketplace_orders SET status = $2::varchar, payment_status = CASE WHEN $3::boolean THEN 'paid' WHEN $2::varchar = 'refunded' THEN 'refunded' ELSE payment_status END,
                        paid_at = CASE WHEN $3::boolean THEN NOW() ELSE paid_at END, updated_at = NOW() WHERE id = $1`,
                [o.id, status, paidNow]
            );
            await pool.query(`INSERT INTO marketplace_order_events (order_id, status, note, actor_user_id) VALUES ($1,$2,$3,$4)`, [o.id, status, text(note, 500), a.id]);
            if (paidNow) {
                await pool.query(`UPDATE marketplace_products p SET sales_count = sales_count + i.quantity FROM marketplace_order_items i WHERE i.order_id = $1 AND p.id = i.product_id`, [o.id]);
                await pool.query(`UPDATE marketplace_vendors SET sales_count = sales_count + 1 WHERE id = $1`, [o.vendor.id]);
            }
            if (status === 'refunded') await this.releaseStock(o.id);
        }
        await this.emailBuyer(o.id, `Your order is now: ${ORDER_STATUS_LABEL[status] || status}${note ? ` — ${note}` : ''}`);
        return this.orderFor(a, o.id);
    }

    async buyerCancel(a: Actor, orderId: string) {
        const o = await this.orderFor(a, orderId);
        if (o.viewer !== 'buyer') throw new AppError('Only the buyer can cancel here', 403);
        if (!['pending_payment', 'awaiting_offline_payment'].includes(o.status)) throw new AppError('This order is already paid — message the seller to cancel', 400);
        await this.cancelOrder(o.id, 'Cancelled by the buyer', a.id);
        const v = await pool.query(`SELECT user_id FROM marketplace_vendors WHERE id = $1`, [o.vendor.id]);
        await notifyUser(a.churchId, v.rows[0]?.user_id, `Order ${o.order_number} cancelled`, `${o.buyer_name} cancelled the order.`, { actionUrl: `/marketplace/sell?tab=orders&order=${o.id}` });
        return this.orderFor(a, o.id);
    }

    async buyerConfirmReceived(a: Actor, orderId: string) {
        const o = await this.orderFor(a, orderId);
        if (o.viewer !== 'buyer') throw new AppError('Only the buyer can confirm', 403);
        if (!['paid', 'confirmed', 'processing', 'ready_for_pickup', 'out_for_delivery', 'delivered'].includes(o.status)) throw new AppError('This order cannot be completed yet', 400);
        if (o.payment_status !== 'paid') throw new AppError('This order has not been paid yet', 400);
        await pool.query(`UPDATE marketplace_orders SET status = 'completed', updated_at = NOW() WHERE id = $1`, [o.id]);
        await pool.query(`INSERT INTO marketplace_order_events (order_id, status, note, actor_user_id) VALUES ($1,'completed','Buyer confirmed they received it',$2)`, [o.id, a.id]);
        const v = await pool.query(`SELECT user_id FROM marketplace_vendors WHERE id = $1`, [o.vendor.id]);
        await notifyUser(a.churchId, v.rows[0]?.user_id, `Order ${o.order_number} received`, `${o.buyer_name} confirmed they received the order.`, { actionUrl: `/marketplace/sell?tab=orders&order=${o.id}` });
        return this.orderFor(a, o.id);
    }

    private async releaseStock(orderId: string) {
        const r = await pool.query(`UPDATE marketplace_orders SET stock_released = true WHERE id = $1 AND stock_released = false RETURNING id`, [orderId]);
        if (!r.rowCount) return;
        await pool.query(
            `UPDATE marketplace_products p SET stock = p.stock + i.quantity FROM marketplace_order_items i WHERE i.order_id = $1 AND p.id = i.product_id AND p.stock IS NOT NULL`,
            [orderId]
        );
    }

    private async cancelOrder(orderId: string, reason: string, actorUserId: string | null) {
        await pool.query(`UPDATE marketplace_orders SET status = 'cancelled', cancelled_reason = $2, updated_at = NOW() WHERE id = $1 AND status <> 'cancelled'`, [orderId, reason]);
        await pool.query(`INSERT INTO marketplace_order_events (order_id, status, note, actor_user_id) VALUES ($1,'cancelled',$2,$3)`, [orderId, reason, actorUserId]);
        await this.releaseStock(orderId);
    }

    // -----------------------------------------------------------------------
    // Reviews
    // -----------------------------------------------------------------------
    async review(a: Actor, orderId: string, input: { productId: string; rating: number; comment?: string }) {
        const o = await this.orderFor(a, orderId);
        if (o.viewer !== 'buyer') throw new AppError('Only the buyer can review', 403);
        if (!['delivered', 'completed'].includes(o.status)) throw new AppError('You can review once the order is delivered', 400);
        if (!o.items.some((i: any) => i.product_id === input.productId)) throw new AppError('That item is not in this order', 400);
        const rating = Math.floor(Number(input.rating));
        if (!(rating >= 1 && rating <= 5)) throw new AppError('Choose 1 to 5 stars', 400);
        await pool.query(
            `INSERT INTO marketplace_reviews (church_id, product_id, vendor_id, order_id, user_id, rating, comment) VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (product_id, user_id) DO UPDATE SET rating = $6, comment = $7, created_at = NOW()`,
            [a.churchId, input.productId, o.vendor.id, o.id, a.id, rating, text(input.comment, 1000)]
        );
        await this.refreshRatings(input.productId, o.vendor.id);
        return { reviewed: true };
    }

    private async refreshRatings(productId: string, vendorId: string) {
        await pool.query(
            `UPDATE marketplace_products SET rating_avg = COALESCE((SELECT AVG(rating) FROM marketplace_reviews WHERE product_id = $1 AND is_hidden = false), 0),
                    rating_count = (SELECT COUNT(*) FROM marketplace_reviews WHERE product_id = $1 AND is_hidden = false) WHERE id = $1`,
            [productId]
        );
        await pool.query(
            `UPDATE marketplace_vendors SET rating_avg = COALESCE((SELECT AVG(rating) FROM marketplace_reviews WHERE vendor_id = $1 AND is_hidden = false), 0),
                    rating_count = (SELECT COUNT(*) FROM marketplace_reviews WHERE vendor_id = $1 AND is_hidden = false) WHERE id = $1`,
            [vendorId]
        );
    }

    async replyToReview(a: Actor, reviewId: string, reply: string) {
        const v = await this.myLiveVendor(a);
        const r = await pool.query(`UPDATE marketplace_reviews SET vendor_reply = $3 WHERE id = $1 AND vendor_id = $2 RETURNING id`, [reviewId, v.id, text(reply, 1000)]);
        if (!r.rowCount) throw new AppError('Review not found', 404);
        return { replied: true };
    }

    // -----------------------------------------------------------------------
    // Messages between buyers and sellers (and church admins)
    // -----------------------------------------------------------------------
    async conversations(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        const { rows } = await pool.query(
            `SELECT c.*, v.business_name, v.logo_media_id, v.user_id AS vendor_user_id,
                    u.first_name || ' ' || u.last_name AS buyer_name, p.title AS product_title, p.images AS product_images
               FROM marketplace_conversations c
               JOIN marketplace_vendors v ON v.id = c.vendor_id
               LEFT JOIN users u ON u.id = c.buyer_user_id
               LEFT JOIN marketplace_products p ON p.id = c.product_id
              WHERE c.church_id = $1 AND (c.buyer_user_id = $2 OR c.vendor_id = $3)
              ORDER BY c.last_message_at DESC LIMIT 200`,
            [a.churchId, a.id, v?.id || null]
        );
        return rows.map((c) => {
            const asVendor = v && c.vendor_id === v.id && c.buyer_user_id !== a.id;
            return {
                id: c.id,
                role: asVendor ? 'vendor' : 'buyer',
                title: asVendor ? c.buyer_name : c.business_name,
                avatar_url: asVendor ? null : mediaUrl(c.logo_media_id),
                product: c.product_id ? { id: c.product_id, title: c.product_title, image_url: mediaUrl((c.product_images || [])[0]) } : null,
                last_message_at: c.last_message_at,
                preview: c.last_message_preview,
                unread: asVendor ? c.vendor_unread : c.buyer_unread,
            };
        });
    }

    async unreadCount(a: Actor) {
        const v = await this.vendorRow(a.churchId, 'user_id = $2', [a.id]);
        const { rows } = await pool.query(
            `SELECT COALESCE(SUM(CASE WHEN buyer_user_id = $1 THEN buyer_unread ELSE 0 END),0)::int +
                    COALESCE(SUM(CASE WHEN vendor_id = $2 AND buyer_user_id <> $1 THEN vendor_unread ELSE 0 END),0)::int AS n
               FROM marketplace_conversations WHERE buyer_user_id = $1 OR vendor_id = $2`,
            [a.id, v?.id || null]
        );
        return { unread: rows[0].n };
    }

    private async conversationFor(a: Actor, id: string) {
        const { rows } = await pool.query(
            `SELECT c.*, v.user_id AS vendor_user_id, v.business_name FROM marketplace_conversations c JOIN marketplace_vendors v ON v.id = c.vendor_id
              WHERE c.id = $1 AND c.church_id = $2`,
            [id, a.churchId]
        );
        const c = rows[0];
        if (!c) throw new AppError('Conversation not found', 404);
        const role = c.vendor_user_id === a.id ? 'vendor' : c.buyer_user_id === a.id ? 'buyer' : (await can(a, 'marketplace', 'edit')) ? 'admin' : null;
        if (!role) throw new AppError('Conversation not found', 404);
        return { c, role: role as 'vendor' | 'buyer' | 'admin' };
    }

    /** A buyer starts (or continues) a chat with a store. */
    async startConversation(a: Actor, input: { vendorId: string; productId?: string; orderId?: string; body: string }) {
        const v = await this.vendorRow(a.churchId, 'id = $2', [input.vendorId]);
        if (!v || !['active', 'pending'].includes(v.status)) throw new AppError('Store not found', 404);
        if (v.user_id === a.id) throw new AppError('This is your own store', 400);
        const body = requiredText(input.body, 2000, 'Message');
        const { rows } = await pool.query(
            `INSERT INTO marketplace_conversations (church_id, vendor_id, buyer_user_id, product_id, last_order_id)
             VALUES ($1,$2,$3,$4,$5)
             ON CONFLICT (vendor_id, buyer_user_id) DO UPDATE SET product_id = COALESCE($4, marketplace_conversations.product_id),
                    last_order_id = COALESCE($5, marketplace_conversations.last_order_id)
             RETURNING id`,
            [a.churchId, v.id, a.id, input.productId || null, input.orderId || null]
        );
        await this.send(a, rows[0].id, body, { productId: input.productId, orderId: input.orderId });
        return { conversationId: rows[0].id };
    }

    /** A seller (or admin) messages a buyer about an order. */
    async messageBuyer(a: Actor, orderId: string, body: string) {
        const o = await this.orderFor(a, orderId);
        if (o.viewer === 'buyer') throw new AppError('Use the conversation with the seller', 400);
        if (!o.buyer_user_id) {
            // Guest buyer: email them (reply goes to the store's email if public)
            await notifyUser(o.church_id, null, 'Message about your order', body, {
                email: { to: o.buyer_email, subject: `Message about order ${o.order_number}`, html: `<p>${esc(o.vendor.business_name)} sent you a message about order <strong>${esc(o.order_number)}</strong>:</p><blockquote style="border-left:3px solid #1d4ed8;padding-left:12px">${esc(body).replace(/\n/g, '<br>')}</blockquote><p><a href="${appUrl(`/shop/${await this.churchSlug(o.church_id)}/order/${o.public_token}`)}">View your order</a></p>` },
            });
            await pool.query(`INSERT INTO marketplace_order_events (order_id, status, note, actor_user_id) VALUES ($1,$2,$3,$4)`, [o.id, o.status, `Seller emailed the buyer: ${body.slice(0, 200)}`, a.id]);
            return { emailed: true };
        }
        const { rows } = await pool.query(
            `INSERT INTO marketplace_conversations (church_id, vendor_id, buyer_user_id, last_order_id) VALUES ($1,$2,$3,$4)
             ON CONFLICT (vendor_id, buyer_user_id) DO UPDATE SET last_order_id = $4 RETURNING id`,
            [a.churchId, o.vendor.id, o.buyer_user_id, o.id]
        );
        await this.send(a, rows[0].id, body, { orderId: o.id });
        return { conversationId: rows[0].id };
    }

    async messages(a: Actor, conversationId: string) {
        const { c, role } = await this.conversationFor(a, conversationId);
        if (role === 'buyer') await pool.query(`UPDATE marketplace_conversations SET buyer_unread = 0 WHERE id = $1`, [c.id]);
        if (role === 'vendor') await pool.query(`UPDATE marketplace_conversations SET vendor_unread = 0 WHERE id = $1`, [c.id]);
        const { rows } = await pool.query(
            `SELECT m.id, m.sender_role, m.body, m.created_at, m.product_id, m.order_id, m.sender_user_id = $2 AS mine,
                    p.title AS product_title, o.order_number
               FROM marketplace_messages m
               LEFT JOIN marketplace_products p ON p.id = m.product_id
               LEFT JOIN marketplace_orders o ON o.id = m.order_id
              WHERE m.conversation_id = $1 ORDER BY m.created_at ASC LIMIT 500`,
            [c.id, a.id]
        );
        const buyer = await pool.query(`SELECT first_name, last_name FROM users WHERE id = $1`, [c.buyer_user_id]);
        return {
            conversation: { id: c.id, role, store: c.business_name, vendor_id: c.vendor_id, buyer_name: `${buyer.rows[0]?.first_name || ''} ${buyer.rows[0]?.last_name || ''}`.trim() },
            messages: rows,
        };
    }

    async send(a: Actor, conversationId: string, bodyIn: string, refs: { productId?: string; orderId?: string } = {}) {
        const { c, role } = await this.conversationFor(a, conversationId);
        const body = requiredText(bodyIn, 2000, 'Message');
        await pool.query(
            `INSERT INTO marketplace_messages (conversation_id, sender_user_id, sender_role, body, product_id, order_id) VALUES ($1,$2,$3,$4,$5,$6)`,
            [c.id, a.id, role, body, refs.productId || null, refs.orderId || null]
        );
        const toBuyer = role !== 'buyer';
        await pool.query(
            `UPDATE marketplace_conversations SET last_message_at = NOW(), last_message_preview = $2,
                    buyer_unread = buyer_unread + $3, vendor_unread = vendor_unread + $4 WHERE id = $1`,
            [c.id, body.slice(0, 150), toBuyer ? 1 : 0, toBuyer ? 0 : 1]
        );
        const recipient = toBuyer ? c.buyer_user_id : c.vendor_user_id;
        const from = role === 'buyer' ? 'A buyer' : role === 'admin' ? 'The church office' : c.business_name;
        await notifyUser(a.churchId, recipient, `New message from ${from}`, body.slice(0, 200), { actionUrl: `/marketplace/messages?c=${c.id}`, type: 'marketplace_message' });
        return { sent: true };
    }

    // -----------------------------------------------------------------------
    // Church admin
    // -----------------------------------------------------------------------
    async adminVendors(churchId: string, status?: string) {
        const params: any[] = [churchId];
        let f = '';
        if (status) {
            params.push(status);
            f = `AND v.status = $2`;
        }
        const { rows } = await pool.query(
            `SELECT v.*, (SELECT COUNT(*)::int FROM marketplace_products p WHERE p.vendor_id = v.id AND p.deleted_at IS NULL) AS product_count,
                    (SELECT COUNT(*)::int FROM marketplace_orders o WHERE o.vendor_id = v.id AND o.payment_status = 'paid') AS paid_orders
               FROM marketplace_vendors v WHERE v.church_id = $1 ${f}
              ORDER BY CASE v.status WHEN 'pending' THEN 0 WHEN 'awaiting_payment' THEN 1 ELSE 2 END, v.created_at DESC LIMIT 500`,
            params
        );
        return rows.map((v) => ({ ...this.shapeVendor(v, 'admin'), product_count: v.product_count, paid_orders: v.paid_orders, created_at: v.created_at }));
    }

    async adminVendorAction(a: Actor, vendorId: string, action: 'approve' | 'reject' | 'suspend' | 'reactivate' | 'extend', input: any = {}) {
        const v = await this.vendorRow(a.churchId, 'id = $2', [vendorId]);
        if (!v) throw new AppError('Store not found', 404);
        const reason = text(input.reason, 300);
        let sql = '';
        const params: any[] = [v.id];
        let msg = '';
        switch (action) {
            case 'approve':
                if (!['pending', 'rejected'].includes(v.status)) throw new AppError('Only stores waiting for approval can be approved', 400);
                sql = `UPDATE marketplace_vendors SET status='active', approved_by=$2, approved_at=NOW(), status_reason=NULL, updated_at=NOW() WHERE id=$1`;
                params.push(a.id);
                msg = 'Your store has been approved and is now live. Add your products!';
                break;
            case 'reject':
                if (!reason) throw new AppError('Give a reason so the member knows what to change', 400);
                sql = `UPDATE marketplace_vendors SET status='rejected', status_reason=$2, updated_at=NOW() WHERE id=$1`;
                params.push(reason);
                msg = `Your store was not approved: ${reason}`;
                break;
            case 'suspend':
                if (!reason) throw new AppError('Give a reason for suspending the store', 400);
                sql = `UPDATE marketplace_vendors SET status='suspended', status_reason=$2, updated_at=NOW() WHERE id=$1`;
                params.push(reason);
                msg = `Your store has been suspended: ${reason}`;
                break;
            case 'reactivate':
                if (!['suspended', 'expired', 'closed'].includes(v.status)) throw new AppError('This store is not suspended', 400);
                sql = `UPDATE marketplace_vendors SET status='active', status_reason=NULL, updated_at=NOW() WHERE id=$1`;
                msg = 'Your store is live again.';
                break;
            case 'extend': {
                const days = Math.floor(Number(input.days));
                if (!(days >= 1 && days <= 730)) throw new AppError('Extend by 1 to 730 days', 400);
                sql = `UPDATE marketplace_vendors SET subscription_expires_at = GREATEST(COALESCE(subscription_expires_at, NOW()), NOW()) + ($2 || ' days')::interval,
                              status = CASE WHEN status IN ('expired','awaiting_payment') THEN 'active' ELSE status END, updated_at = NOW() WHERE id = $1`;
                params.push(String(days));
                msg = `The church office extended your store by ${days} day(s).`;
                break;
            }
        }
        await pool.query(sql, params);
        await notifyUser(a.churchId, v.user_id, `Your store: ${action === 'extend' ? 'extended' : action === 'approve' ? 'approved' : action === 'reactivate' ? 'reactivated' : action === 'reject' ? 'not approved' : 'suspended'}`, msg, { actionUrl: '/marketplace/sell', email: { html: `<p>${esc(msg)}</p><p><a href="${appUrl('/marketplace/sell')}">Open your store</a></p>` } });
        return this.shapeVendor(await this.vendorRow(a.churchId, 'id = $2', [v.id]), 'admin');
    }

    async adminProducts(churchId: string, status?: string) {
        const params: any[] = [churchId];
        let f = '';
        if (status) {
            params.push(status);
            f = `AND p.status = $2`;
        }
        const { rows } = await pool.query(
            `SELECT p.*, v.slug AS vendor_slug, v.business_name AS vendor_name, v.logo_media_id AS vendor_logo, v.rating_avg AS vendor_rating
               FROM marketplace_products p JOIN marketplace_vendors v ON v.id = p.vendor_id
              WHERE p.church_id = $1 AND p.deleted_at IS NULL ${f}
              ORDER BY CASE p.status WHEN 'pending' THEN 0 ELSE 1 END, p.created_at DESC LIMIT 500`,
            params
        );
        return this.shapeProducts(rows, null);
    }

    async adminProductAction(a: Actor, productId: string, action: 'approve' | 'reject' | 'feature' | 'unfeature' | 'remove', reasonIn?: string) {
        const { rows } = await pool.query(
            `SELECT p.*, v.user_id AS vendor_user_id FROM marketplace_products p JOIN marketplace_vendors v ON v.id = p.vendor_id WHERE p.id = $1 AND p.church_id = $2`,
            [productId, a.churchId]
        );
        const p = rows[0];
        if (!p) throw new AppError('Product not found', 404);
        const reason = text(reasonIn, 300);
        if ((action === 'reject' || action === 'remove') && !reason) throw new AppError('Give a reason', 400);
        const sql = {
            approve: `UPDATE marketplace_products SET status='active', status_reason=NULL, updated_at=NOW() WHERE id=$1`,
            reject: `UPDATE marketplace_products SET status='rejected', status_reason=$2, updated_at=NOW() WHERE id=$1`,
            remove: `UPDATE marketplace_products SET status='rejected', status_reason=$2, is_featured=false, updated_at=NOW() WHERE id=$1`,
            feature: `UPDATE marketplace_products SET is_featured=true, updated_at=NOW() WHERE id=$1`,
            unfeature: `UPDATE marketplace_products SET is_featured=false, updated_at=NOW() WHERE id=$1`,
        }[action];
        await pool.query(sql, action === 'reject' || action === 'remove' ? [p.id, reason] : [p.id]);
        if (action !== 'unfeature') {
            const msg = action === 'approve' ? `"${p.title}" is approved and live.` : action === 'feature' ? `"${p.title}" is now featured.` : `"${p.title}" was taken down: ${reason}`;
            await notifyUser(a.churchId, p.vendor_user_id, 'Product update', msg, { actionUrl: '/marketplace/sell?tab=products' });
        }
        return { ok: true };
    }

    async adminOrders(churchId: string, status?: string) {
        const params: any[] = [churchId];
        let f = '';
        if (status && ORDER_FLOW[status]) {
            params.push(status);
            f = `AND o.status = $2`;
        }
        const { rows } = await pool.query(
            `SELECT o.id, o.order_number, o.status, o.payment_status, o.payment_method, o.total, o.platform_fee, o.buyer_name, o.created_at, v.business_name
               FROM marketplace_orders o JOIN marketplace_vendors v ON v.id = o.vendor_id WHERE o.church_id = $1 ${f}
              ORDER BY o.created_at DESC LIMIT 500`,
            params
        );
        return rows.map((r) => ({ ...r, total: Number(r.total), platform_fee: Number(r.platform_fee), status_label: ORDER_STATUS_LABEL[r.status] }));
    }

    async adminStats(churchId: string) {
        const { rows } = await pool.query(
            `SELECT
                (SELECT COUNT(*)::int FROM marketplace_vendors WHERE church_id = $1 AND status = 'active') AS active_vendors,
                (SELECT COUNT(*)::int FROM marketplace_vendors WHERE church_id = $1 AND status = 'pending') AS pending_vendors,
                (SELECT COUNT(*)::int FROM marketplace_products WHERE church_id = $1 AND status = 'active' AND deleted_at IS NULL) AS active_products,
                (SELECT COUNT(*)::int FROM marketplace_products WHERE church_id = $1 AND status = 'pending' AND deleted_at IS NULL) AS pending_products,
                (SELECT COUNT(*)::int FROM marketplace_orders WHERE church_id = $1 AND payment_status = 'paid') AS paid_orders,
                (SELECT COALESCE(SUM(total),0) FROM marketplace_orders WHERE church_id = $1 AND payment_status = 'paid' AND status <> 'refunded') AS sales,
                (SELECT COALESCE(SUM(amount - platform_fee),0) FROM marketplace_vendor_payments WHERE church_id = $1 AND status = 'success') AS fee_income,
                (SELECT COALESCE(SUM(amount - platform_fee),0) FROM marketplace_vendor_payments WHERE church_id = $1 AND status = 'success' AND paid_at >= date_trunc('month', NOW())) AS fee_income_this_month`,
            [churchId]
        );
        const r = rows[0];
        return { ...r, sales: Number(r.sales), fee_income: Number(r.fee_income), fee_income_this_month: Number(r.fee_income_this_month) };
    }

    async adminMessageVendor(a: Actor, vendorId: string, body: string) {
        const v = await this.vendorRow(a.churchId, 'id = $2', [vendorId]);
        if (!v) throw new AppError('Store not found', 404);
        const msg = requiredText(body, 2000, 'Message');
        await notifyUser(a.churchId, v.user_id, 'Message from the church office about your store', msg, {
            actionUrl: '/marketplace/sell',
            email: { html: `<p>${esc(msg).replace(/\n/g, '<br>')}</p><p><a href="${appUrl('/marketplace/sell')}">Open your store</a></p>` },
        });
        return { sent: true };
    }

    // -----------------------------------------------------------------------
    // Jobs
    // -----------------------------------------------------------------------
    async lifecycle(): Promise<void> {
        // Unpaid online orders: cancel after a few hours and give the stock back
        const stale = await pool.query(
            `SELECT id FROM marketplace_orders WHERE status = 'pending_payment' AND created_at < NOW() - ($1 || ' hours')::interval LIMIT 500`,
            [String(UNPAID_ONLINE_ORDER_HOURS)]
        );
        for (const o of stale.rows) {
            // A late webhook may still arrive; confirmOrderPayment re-takes the stock if so
            await this.cancelOrder(o.id, 'Payment was not completed in time', null);
        }
        const staleOffline = await pool.query(
            `SELECT id FROM marketplace_orders WHERE status = 'awaiting_offline_payment' AND created_at < NOW() - ($1 || ' days')::interval LIMIT 500`,
            [String(UNPAID_OFFLINE_ORDER_DAYS)]
        );
        for (const o of staleOffline.rows) await this.cancelOrder(o.id, 'Not paid within a week', null);

        // Store subscriptions
        const expiring = await pool.query(
            `SELECT id, church_id, user_id, business_name, subscription_expires_at FROM marketplace_vendors
              WHERE status = 'active' AND plan <> 'free' AND subscription_expires_at BETWEEN NOW() AND NOW() + INTERVAL '5 days'
                AND (expiry_reminded_at IS NULL OR expiry_reminded_at < NOW() - INTERVAL '3 days') LIMIT 500`
        );
        for (const v of expiring.rows) {
            await notifyUser(v.church_id, v.user_id, 'Your store fee is due soon', `${v.business_name} will be hidden on ${new Date(v.subscription_expires_at).toDateString()} unless you renew.`, {
                actionUrl: '/marketplace/sell', email: { html: `<p>Your store <strong>${esc(v.business_name)}</strong> will be hidden on ${esc(new Date(v.subscription_expires_at).toDateString())} unless you renew.</p><p><a href="${appUrl('/marketplace/sell')}">Renew now</a></p>` },
            });
            await pool.query(`UPDATE marketplace_vendors SET expiry_reminded_at = NOW() WHERE id = $1`, [v.id]);
        }
        const expired = await pool.query(
            `UPDATE marketplace_vendors SET status = 'expired', updated_at = NOW()
              WHERE status = 'active' AND plan <> 'free' AND subscription_expires_at < NOW() RETURNING church_id, user_id, business_name`
        );
        for (const v of expired.rows) {
            await notifyUser(v.church_id, v.user_id, 'Your store is hidden', `${v.business_name} is hidden until you renew your store fee.`, { actionUrl: '/marketplace/sell' });
        }
        // Payments abandoned at Paystack
        await pool.query(`UPDATE marketplace_vendor_payments SET status = 'abandoned' WHERE status = 'initialized' AND created_at < NOW() - INTERVAL '2 days'`);
    }

    /** Re-check online payments whose webhook never arrived. */
    async reconcile(): Promise<void> {
        if (!process.env.PAYSTACK_SECRET_KEY) return;
        const orders = await pool.query(`SELECT reference FROM marketplace_orders WHERE status = 'pending_payment' AND reference IS NOT NULL AND created_at > NOW() - INTERVAL '1 day' AND created_at < NOW() - INTERVAL '5 minutes' LIMIT 50`);
        for (const o of orders.rows) await this.confirmOrderPayment(o.reference).catch(() => undefined);
        const fees = await pool.query(`SELECT reference FROM marketplace_vendor_payments WHERE status = 'initialized' AND created_at > NOW() - INTERVAL '1 day' AND created_at < NOW() - INTERVAL '5 minutes' LIMIT 50`);
        for (const f of fees.rows) await this.confirmVendorPayment(f.reference).catch(() => undefined);
    }
}

export const marketplace = new MarketplaceService();
export { churchName };
