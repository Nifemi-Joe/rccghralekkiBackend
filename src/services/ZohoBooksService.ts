// src/services/ZohoBooksService.ts
// Pushes the church's recorded giving and approved expenses into Zoho Books.
//
//   • Income (tithe, offering, donation, …) → a manual journal:
//       debit  the deposit account (bank / cash)
//       credit the income account mapped to that giving type
//   • Approved expenses → a Books expense (expense account ← paid-through account)
//
// Every transaction is pushed once; the Books id is stored in
// integration_sync_map so re-runs never duplicate entries.
// Donor names are NOT sent unless includeDonorNames is switched on
// (data minimisation — NDPA s.24(1)(c), GDPR Art. 5(1)(c)).
import { pool } from '@config/database';
import logger from '@config/logger';
import { zohoDomains, zohoOAuthConfigured, zohoRequest } from '@config/zoho';
import { platformSettings } from '@services/PlatformSettingsService';
import { providerHealth } from '@services/ProviderHealth';
import { AppError } from '@utils/AppError';

export interface BooksSettings {
    enabled: boolean;
    autoSync: boolean;
    organizationId?: string;
    /** Bank / cash account that receives income */
    depositAccountId?: string;
    /** Bank / cash account expenses are paid from */
    paidThroughAccountId?: string;
    /** transaction_type → Books income account id (tithe, offering, donation, …) */
    incomeAccounts: Record<string, string>;
    defaultIncomeAccountId?: string;
    /** expense category name (lower-case) → Books expense account id */
    expenseAccounts: Record<string, string>;
    defaultExpenseAccountId?: string;
    /** Only push transactions dated on/after this day (YYYY-MM-DD) */
    syncFrom?: string;
    includeDonorNames: boolean;
}

const DEFAULTS: BooksSettings = {
    enabled: false,
    autoSync: true,
    incomeAccounts: {},
    expenseAccounts: {},
    includeDonorNames: false,
};

const key = (churchId: string) => `zoho_books:${churchId}`;
const books = (path: string) => `${zohoDomains().apis}/books/v3${path}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class ZohoBooksService {
    async getSettings(churchId: string): Promise<BooksSettings> {
        const stored = await platformSettings.get<Partial<BooksSettings>>(key(churchId), {});
        return {
            ...DEFAULTS,
            ...stored,
            organizationId: stored.organizationId || process.env.ZOHO_BOOKS_ORG_ID || undefined,
            incomeAccounts: { ...(stored.incomeAccounts || {}) },
            expenseAccounts: { ...(stored.expenseAccounts || {}) },
        };
    }

    async saveSettings(churchId: string, input: Partial<BooksSettings>, userId?: string): Promise<BooksSettings> {
        const current = await this.getSettings(churchId);
        const clean = (v: any) => (typeof v === 'string' && /^[0-9A-Za-z_-]{1,40}$/.test(v) ? v : undefined);
        const cleanMap = (m: any) =>
            Object.fromEntries(
                Object.entries(m && typeof m === 'object' ? m : {})
                    .map(([k, v]) => [String(k).toLowerCase().slice(0, 100), clean(v)])
                    .filter(([, v]) => v)
            ) as Record<string, string>;
        const next: BooksSettings = {
            ...current,
            ...(input.enabled !== undefined ? { enabled: Boolean(input.enabled) } : {}),
            ...(input.autoSync !== undefined ? { autoSync: Boolean(input.autoSync) } : {}),
            ...(input.includeDonorNames !== undefined ? { includeDonorNames: Boolean(input.includeDonorNames) } : {}),
            ...(input.organizationId !== undefined ? { organizationId: clean(input.organizationId) } : {}),
            ...(input.depositAccountId !== undefined ? { depositAccountId: clean(input.depositAccountId) } : {}),
            ...(input.paidThroughAccountId !== undefined ? { paidThroughAccountId: clean(input.paidThroughAccountId) } : {}),
            ...(input.defaultIncomeAccountId !== undefined ? { defaultIncomeAccountId: clean(input.defaultIncomeAccountId) } : {}),
            ...(input.defaultExpenseAccountId !== undefined ? { defaultExpenseAccountId: clean(input.defaultExpenseAccountId) } : {}),
            ...(input.incomeAccounts !== undefined ? { incomeAccounts: cleanMap(input.incomeAccounts) } : {}),
            ...(input.expenseAccounts !== undefined ? { expenseAccounts: cleanMap(input.expenseAccounts) } : {}),
            ...(input.syncFrom !== undefined ? { syncFrom: /^\d{4}-\d{2}-\d{2}$/.test(String(input.syncFrom)) ? String(input.syncFrom) : undefined } : {}),
        };
        if (next.enabled) {
            if (!next.organizationId) throw new AppError('Choose the Zoho Books organisation first', 400);
            if (!next.depositAccountId || !next.paidThroughAccountId) throw new AppError('Choose the bank/cash accounts for income and expenses', 400);
            if (!next.defaultIncomeAccountId && !Object.keys(next.incomeAccounts).length) throw new AppError('Map at least one income account', 400);
            if (!next.defaultExpenseAccountId && !Object.keys(next.expenseAccounts).length) throw new AppError('Map at least one expense account', 400);
        }
        await platformSettings.set(key(churchId), next, userId);
        return next;
    }

    async listOrganizations() {
        this.assertConnected();
        const data = await zohoRequest<any>('GET', books('/organizations'));
        return (data?.organizations || []).map((o: any) => ({
            organizationId: String(o.organization_id),
            name: o.name,
            currency: o.currency_code,
            isDefault: Boolean(o.is_default_org),
        }));
    }

    async listAccounts(churchId: string) {
        this.assertConnected();
        const settings = await this.getSettings(churchId);
        if (!settings.organizationId) throw new AppError('Choose the Zoho Books organisation first', 400);
        const all: any[] = [];
        for (let page = 1; page <= 10; page++) {
            const data = await zohoRequest<any>('GET', books('/chartofaccounts'), {
                query: { organization_id: settings.organizationId, filter_by: 'AccountType.Active', page, per_page: 200 },
            });
            all.push(...(data?.chartofaccounts || []));
            if (!data?.page_context?.has_more_page) break;
        }
        return all.map((a) => ({ accountId: String(a.account_id), name: a.account_name, type: a.account_type }));
    }

    async status(churchId: string) {
        const settings = await this.getSettings(churchId);
        const { rows } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE external_id IS NOT NULL)::int AS synced,
                    COUNT(*) FILTER (WHERE external_id IS NULL AND error IS NOT NULL)::int AS failed,
                    MAX(synced_at) AS last_synced_at
               FROM integration_sync_map WHERE church_id = $1 AND provider = 'zoho_books'`,
            [churchId]
        );
        return { connected: zohoOAuthConfigured(), settings, ...rows[0] };
    }

    /** Push up to `limit` unsynced transactions. Safe to run repeatedly. */
    async syncChurch(churchId: string, limit = 200): Promise<{ pushed: number; failed: number; remaining: number }> {
        this.assertConnected();
        const s = await this.getSettings(churchId);
        if (!s.enabled) throw new AppError('Zoho Books sync is switched off for this church', 400);

        const params: any[] = [churchId, s.syncFrom || '1900-01-01', limit];
        const { rows } = await pool.query(
            `SELECT t.id, t.transaction_type, t.amount, TO_CHAR(t.transaction_date, 'YYYY-MM-DD') AS transaction_date, t.description, t.expense_category,
                    t.payment_method, t.donor_name, ec.name AS category_name,
                    m.first_name, m.last_name
               FROM transactions t
               LEFT JOIN expense_categories ec ON ec.id = t.expense_category_id
               LEFT JOIN members m ON m.id = t.member_id
               LEFT JOIN integration_sync_map x
                      ON x.entity_type = 'transaction' AND x.entity_id = t.id AND x.provider = 'zoho_books' AND x.external_id IS NOT NULL
              WHERE t.church_id = $1
                AND t.transaction_date >= $2::date
                AND x.entity_id IS NULL
                AND (t.transaction_type <> 'expense' OR t.approval_status = 'approved')
                AND COALESCE(t.approval_status, 'approved') <> 'rejected'
              ORDER BY t.transaction_date, t.created_at
              LIMIT $3`,
            params
        );

        let pushed = 0;
        let failed = 0;
        for (const t of rows) {
            try {
                const externalId = t.transaction_type === 'expense' ? await this.pushExpense(s, t) : await this.pushIncome(s, t);
                await this.mark(churchId, t.id, externalId, null);
                pushed++;
            } catch (error: any) {
                await this.mark(churchId, t.id, null, error.message);
                failed++;
                // Stop early on configuration problems rather than failing every row
                if (/account|organization|organisation|not configured|map/i.test(error.message) && failed >= 3) break;
            }
            await sleep(120); // Books allows ~100 requests/minute per org
        }
        const remaining = await pool.query(
            `SELECT COUNT(*)::int AS n FROM transactions t
               LEFT JOIN integration_sync_map x ON x.entity_type = 'transaction' AND x.entity_id = t.id AND x.provider = 'zoho_books' AND x.external_id IS NOT NULL
              WHERE t.church_id = $1 AND t.transaction_date >= $2::date AND x.entity_id IS NULL
                AND (t.transaction_type <> 'expense' OR t.approval_status = 'approved')
                AND COALESCE(t.approval_status, 'approved') <> 'rejected'`,
            [churchId, s.syncFrom || '1900-01-01']
        );
        logger.info(`Zoho Books sync for church ${churchId}: ${pushed} pushed, ${failed} failed`);
        return { pushed, failed, remaining: remaining.rows[0].n };
    }

    /** Nightly: every church with Books sync and auto-sync switched on. */
    async syncAll(): Promise<void> {
        if (!zohoOAuthConfigured()) return;
        const { rows } = await pool.query(`SELECT key FROM platform_settings WHERE key LIKE 'zoho_books:%'`);
        for (const r of rows) {
            const churchId = String(r.key).split(':')[1];
            const s = await this.getSettings(churchId);
            if (!s.enabled || !s.autoSync) continue;
            await this.syncChurch(churchId, 500).catch((e) => logger.error(`Zoho Books sync failed for ${churchId}: ${e.message}`));
        }
    }

    // ------------------------------------------------------------------
    private async pushIncome(s: BooksSettings, t: any): Promise<string> {
        const type = String(t.transaction_type || 'other').toLowerCase();
        const incomeAccount = s.incomeAccounts[type] || s.defaultIncomeAccountId;
        if (!incomeAccount) throw new Error(`No income account mapped for "${type}"`);
        if (!s.depositAccountId) throw new Error('Deposit account not configured');
        const amount = Math.abs(Number(t.amount));
        if (!(amount > 0)) throw new Error('Amount must be greater than zero');
        const who = s.includeDonorNames ? (t.donor_name || [t.first_name, t.last_name].filter(Boolean).join(' ')) : '';
        const label = `${type.charAt(0).toUpperCase()}${type.slice(1)}${who ? ` — ${who}` : ''}`;
        const data = await zohoRequest<any>('POST', books('/journals'), {
            query: { organization_id: s.organizationId },
            json: {
                journal_date: toDate(t.transaction_date),
                reference_number: ref(t.id),
                notes: `${label} (ChurchPlus ${ref(t.id)}, ${t.payment_method || 'n/a'})`.slice(0, 500),
                line_items: [
                    { account_id: s.depositAccountId, debit_or_credit: 'debit', amount, description: label.slice(0, 100) },
                    { account_id: incomeAccount, debit_or_credit: 'credit', amount, description: label.slice(0, 100) },
                ],
            },
        });
        const id = data?.journal?.journal_id;
        if (!id) throw new Error('Books did not return a journal id');
        return String(id);
    }

    private async pushExpense(s: BooksSettings, t: any): Promise<string> {
        const category = String(t.category_name || t.expense_category || '').toLowerCase();
        const expenseAccount = (category && s.expenseAccounts[category]) || s.defaultExpenseAccountId;
        if (!expenseAccount) throw new Error(`No expense account mapped for "${category || 'uncategorised'}"`);
        if (!s.paidThroughAccountId) throw new Error('Paid-through account not configured');
        const amount = Math.abs(Number(t.amount));
        if (!(amount > 0)) throw new Error('Amount must be greater than zero');
        const data = await zohoRequest<any>('POST', books('/expenses'), {
            query: { organization_id: s.organizationId },
            json: {
                account_id: expenseAccount,
                paid_through_account_id: s.paidThroughAccountId,
                date: toDate(t.transaction_date),
                amount,
                reference_number: ref(t.id),
                description: `${t.description || category || 'Expense'} (ChurchPlus ${ref(t.id)})`.slice(0, 500),
            },
        });
        const id = data?.expense?.expense_id;
        if (!id) throw new Error('Books did not return an expense id');
        return String(id);
    }

    private async mark(churchId: string, entityId: string, externalId: string | null, error: string | null) {
        await pool.query(
            `INSERT INTO integration_sync_map (church_id, entity_type, entity_id, provider, external_id, error, synced_at)
             VALUES ($1, 'transaction', $2, 'zoho_books', $3, $4, NOW())
             ON CONFLICT (entity_type, entity_id, provider)
             DO UPDATE SET external_id = COALESCE(EXCLUDED.external_id, integration_sync_map.external_id),
                           error = EXCLUDED.error, synced_at = NOW()`,
            [churchId, entityId, externalId, error ? error.slice(0, 500) : null]
        );
    }

    private assertConnected() {
        if (!zohoOAuthConfigured()) throw new AppError('Zoho is not connected. Set ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET and ZOHO_REFRESH_TOKEN.', 400);
        if (providerHealth.isDisabled('zoho_books')) throw new AppError('Zoho Books is switched off on Platform → Providers. The built-in accounting keeps working.', 400);
    }
}

const ref = (id: string) => `CP-${String(id).replace(/-/g, '').slice(0, 10).toUpperCase()}`;
const toDate = (d: any): string => {
    if (typeof d === 'string') return d.slice(0, 10);
    const x = new Date(d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};

export const zohoBooks = new ZohoBooksService();
