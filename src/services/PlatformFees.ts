// src/services/PlatformFees.ts
// What the platform (you) earns on each kind of payment. Edited by platform
// admins on Platform → Revenue → Fees. Stored in platform_settings.
//
//   • Messaging units: markup on provider cost — see BillingService
//   • Online giving: a commission split off each gift by Paystack before the
//     rest settles into the church's own bank account (Paystack subaccount)
//   • Subscriptions: the whole plan price
import { platformSettings } from '@services/PlatformSettingsService';

export interface PlanConfig {
    key: string;
    name: string;
    monthlyPrice: number; // NGN; 0 = free
    description: string;
    features: string[];
}

export interface FeeConfig {
    currency: string;
    giving: {
        enabled: boolean;
        commissionPercent: number; // of the gift
        commissionFlat: number;    // NGN added per gift
        commissionCap: number;     // NGN max per gift (0 = no cap)
        minimumGift: number;       // NGN
        maximumGift: number;       // NGN
    };
    subscriptions: {
        enabled: boolean;
        annualDiscountPercent: number; // applied when paying 12+ months
        graceDays: number;
        plans: PlanConfig[];
    };
    marketplace: {
        enabled: boolean;
        orderCommissionPercent: number;  // of each online order, kept by the platform
        orderCommissionFlat: number;     // NGN added per order
        orderCommissionCap: number;      // NGN max per order (0 = no cap)
        vendorFeeCommissionPercent: number; // platform share of vendor enrolment fees
    };
}

export const DEFAULT_FEES: FeeConfig = {
    currency: 'NGN',
    giving: {
        enabled: true,
        commissionPercent: 1,
        commissionFlat: 0,
        commissionCap: 2000,
        minimumGift: 100,
        maximumGift: 10_000_000,
    },
    subscriptions: {
        enabled: true,
        annualDiscountPercent: 15,
        graceDays: 14,
        plans: [
            { key: 'free', name: 'Starter', monthlyPrice: 0, description: 'For churches getting started', features: ['Members, families and groups', 'QR and kiosk check-in', 'First-timer follow-up'] },
            { key: 'growth', name: 'Growth', monthlyPrice: 25000, description: 'For growing, multi-service churches', features: ['Everything in Starter', 'Giving, finance and accounting', 'Rotas and service planning', 'Role dashboards and reports'] },
            { key: 'network', name: 'Network', monthlyPrice: 75000, description: 'For parishes, zones and multi-branch churches', features: ['Everything in Growth', 'Branches and campuses', 'Priority support'] },
        ],
    },
    marketplace: {
        enabled: true,
        orderCommissionPercent: 2,
        orderCommissionFlat: 0,
        orderCommissionCap: 3000,
        vendorFeeCommissionPercent: 10,
    },
};

const money = (n: number) => Math.round(n * 100) / 100;
const clamp = (n: any, min: number, max: number, dflt: number) => {
    const x = Number(n);
    return Number.isFinite(x) ? Math.min(max, Math.max(min, x)) : dflt;
};

/** Paystack local fee: 1.5% + ₦100 (₦100 waived under ₦2,500), capped at ₦2,000. */
export const paystackLocalFee = (amount: number): number => money(Math.min(amount * 0.015 + (amount >= 2500 ? 100 : 0), 2000));

class PlatformFeesService {
    async get(): Promise<FeeConfig> {
        const stored = await platformSettings.get<Partial<FeeConfig> | null>('platform_fees', null);
        if (!stored) return JSON.parse(JSON.stringify(DEFAULT_FEES));
        return {
            ...DEFAULT_FEES,
            ...stored,
            giving: { ...DEFAULT_FEES.giving, ...(stored.giving || {}) },
            marketplace: { ...DEFAULT_FEES.marketplace, ...((stored as any).marketplace || {}) },
            subscriptions: {
                ...DEFAULT_FEES.subscriptions,
                ...(stored.subscriptions || {}),
                plans: stored.subscriptions?.plans?.length ? stored.subscriptions.plans : DEFAULT_FEES.subscriptions.plans,
            },
        };
    }

    async save(input: Partial<FeeConfig>, userId: string): Promise<FeeConfig> {
        const cur = await this.get();
        const g: any = { ...cur.giving, ...(input.giving || {}) };
        const s: any = { ...cur.subscriptions, ...(input.subscriptions || {}) };
        const mk: any = { ...cur.marketplace, ...((input as any).marketplace || {}) };
        const next: FeeConfig = {
            currency: cur.currency,
            marketplace: cur.marketplace,
            giving: {
                enabled: !!g.enabled,
                commissionPercent: clamp(g.commissionPercent, 0, 10, cur.giving.commissionPercent),
                commissionFlat: clamp(g.commissionFlat, 0, 5000, cur.giving.commissionFlat),
                commissionCap: clamp(g.commissionCap, 0, 1_000_000, cur.giving.commissionCap),
                minimumGift: clamp(g.minimumGift, 100, 1_000_000, cur.giving.minimumGift),
                maximumGift: clamp(g.maximumGift, 1000, 100_000_000, cur.giving.maximumGift),
            },
            subscriptions: {
                enabled: !!s.enabled,
                annualDiscountPercent: clamp(s.annualDiscountPercent, 0, 50, cur.subscriptions.annualDiscountPercent),
                graceDays: Math.floor(clamp(s.graceDays, 0, 60, cur.subscriptions.graceDays)),
                plans: (Array.isArray(s.plans) ? s.plans : cur.subscriptions.plans)
                    .filter((p: any) => p && /^[a-z0-9_-]{2,30}$/.test(String(p.key)))
                    .map((p: any) => ({
                        key: String(p.key),
                        name: String(p.name || p.key).slice(0, 60),
                        monthlyPrice: clamp(p.monthlyPrice, 0, 50_000_000, 0),
                        description: String(p.description || '').slice(0, 200),
                        features: (Array.isArray(p.features) ? p.features : []).map((f: any) => String(f).slice(0, 120)).slice(0, 20),
                    })),
            },
        };
        next.marketplace = {
            enabled: !!mk.enabled,
            orderCommissionPercent: clamp(mk.orderCommissionPercent, 0, 15, cur.marketplace.orderCommissionPercent),
            orderCommissionFlat: clamp(mk.orderCommissionFlat, 0, 5000, cur.marketplace.orderCommissionFlat),
            orderCommissionCap: clamp(mk.orderCommissionCap, 0, 1_000_000, cur.marketplace.orderCommissionCap),
            vendorFeeCommissionPercent: clamp(mk.vendorFeeCommissionPercent, 0, 50, cur.marketplace.vendorFeeCommissionPercent),
        };
        if (!next.subscriptions.plans.some((p) => p.monthlyPrice === 0)) {
            next.subscriptions.plans.unshift(DEFAULT_FEES.subscriptions.plans[0]);
        }
        await platformSettings.set('platform_fees', next, userId);
        return next;
    }

    /** Platform commission on a marketplace order. */
    orderCommission(config: FeeConfig, total: number): number {
        if (!config.marketplace.enabled) return 0;
        const raw = total * (config.marketplace.orderCommissionPercent / 100) + config.marketplace.orderCommissionFlat;
        const capped = config.marketplace.orderCommissionCap > 0 ? Math.min(raw, config.marketplace.orderCommissionCap) : raw;
        return Math.floor(Math.min(capped, total * 0.5) * 100) / 100;
    }

    /** Platform share of a vendor enrolment fee (the rest settles to the church). */
    vendorFeeCommission(config: FeeConfig, fee: number): number {
        return Math.floor(fee * (config.marketplace.vendorFeeCommissionPercent / 100) * 100) / 100;
    }

    /** Platform commission on a gift (NGN, rounded down to the kobo). */
    givingCommission(config: FeeConfig, gift: number): number {
        const raw = gift * (config.giving.commissionPercent / 100) + config.giving.commissionFlat;
        const capped = config.giving.commissionCap > 0 ? Math.min(raw, config.giving.commissionCap) : raw;
        return Math.floor(capped * 100) / 100;
    }
}

export const platformFees = new PlatformFeesService();
