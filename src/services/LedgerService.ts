// src/services/LedgerService.ts
// Native double-entry accounting. This is the church's book of record, so the
// finance module keeps working with or without a Zoho Books subscription
// (Zoho Books, when connected, is only a mirror).
//
//   • Chart of accounts with system accounts created automatically
//   • Every income/expense in "transactions" is posted as a balanced journal
//     (idempotent; edits are reversed and re-posted, deletions are reversed)
//   • Manual journals, opening balances, reversals and a lock date
//   • Funds (General, Building, Missions…) on every line for restricted giving
//   • Reports: trial balance, income statement, balance sheet, general ledger
//   • Tamper evidence: each entry carries a SHA-256 hash chained to the
//     previous one (ISO 27001 A.8.15 / integrity), and the database refuses to
//     edit or delete posted lines (see migration 005)
//   • One-off import of the chart of accounts and journals from Zoho Books,
//     for moving off Zoho when the subscription is not renewed
import crypto from 'crypto';
import { PoolClient } from 'pg';
import { pool } from '@config/database';
import logger from '@config/logger';
import { zohoDomains, zohoOAuthConfigured, zohoRequest } from '@config/zoho';
import { AppError } from '@utils/AppError';

export type AccountType = 'asset' | 'liability' | 'equity' | 'income' | 'expense';
export const ACCOUNT_TYPES: AccountType[] = ['asset', 'liability', 'equity', 'income', 'expense'];

export interface JournalLineInput {
    accountId: string;
    debit?: number;
    credit?: number;
    description?: string;
    fundId?: string | null;
}

export interface PostJournalInput {
    churchId: string;
    date: string; // YYYY-MM-DD
    memo?: string;
    reference?: string;
    sourceType?: string;
    sourceId?: string | null;
    sourceFingerprint?: string | null;
    lines: JournalLineInput[];
    userId?: string | null;
    /** Skip the lock-date check (only for system reversals of deleted records) */
    ignoreLock?: boolean;
}

type Db = PoolClient | typeof pool;

const kobo = (n: any): number => Math.round(Number(n || 0) * 100);
const naira = (k: number): number => Math.round(k) / 100;
const sha256 = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const isDate = (s: any) => typeof s === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(s));
const toDate = (d: any): string => {
    if (typeof d === 'string') return d.slice(0, 10);
    const x = new Date(d);
    return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, '0')}-${String(x.getDate()).padStart(2, '0')}`;
};
const today = () => toDate(new Date());

/** Accounts every church gets. Codes can be renamed; system_key is permanent. */
const SYSTEM_ACCOUNTS: Array<{ key: string; code: string; name: string; type: AccountType; subtype?: string; description?: string }> = [
    { key: 'undeposited', code: '1190', name: 'Undeposited funds', type: 'asset', subtype: 'cash', description: 'Money received but not yet assigned to a bank or cash account' },
    { key: 'receivable', code: '1200', name: 'Receivables and pledges due', type: 'asset', subtype: 'receivable' },
    { key: 'payable', code: '2000', name: 'Accounts payable', type: 'liability', subtype: 'payable' },
    { key: 'opening_equity', code: '3000', name: 'Opening balance equity', type: 'equity' },
    { key: 'accumulated_surplus', code: '3100', name: 'Accumulated surplus', type: 'equity' },
    { key: 'income_tithe', code: '4000', name: 'Tithes', type: 'income' },
    { key: 'income_offering', code: '4010', name: 'Offerings', type: 'income' },
    { key: 'income_donation', code: '4020', name: 'Donations', type: 'income' },
    { key: 'income_event', code: '4030', name: 'Event income', type: 'income' },
    { key: 'income_pledge', code: '4040', name: 'Pledge redemptions', type: 'income' },
    { key: 'income_other', code: '4090', name: 'Other income', type: 'income' },
    { key: 'expense_general', code: '5000', name: 'General expenses', type: 'expense' },
    { key: 'expense_fees', code: '5900', name: 'Payment processing fees', type: 'expense', description: 'Paystack and platform fees on online giving' },
];

const INCOME_KEY_BY_TYPE: Record<string, string> = {
    tithe: 'income_tithe',
    offering: 'income_offering',
    donation: 'income_donation',
    event: 'income_event',
    pledge: 'income_pledge',
};

const NORMAL_DEBIT: Record<AccountType, boolean> = { asset: true, expense: true, liability: false, equity: false, income: false };

export class LedgerService {
    // ------------------------------------------------------------------
    // Setup
    // ------------------------------------------------------------------
    private readyChurches = new Set<string>();

    /** Creates default funds, system accounts and links money accounts. Idempotent. */
    async ensureSetup(churchId: string): Promise<void> {
        if (this.readyChurches.has(churchId)) {
            await this.syncMoneyAccounts(churchId);
            return;
        }
        await pool.query(
            `INSERT INTO ledger_settings (church_id) VALUES ($1) ON CONFLICT (church_id) DO NOTHING`,
            [churchId]
        );
        await pool.query(
            `INSERT INTO ledger_funds (church_id, name, description, is_default) VALUES ($1, 'General Fund', 'Unrestricted', true)
             ON CONFLICT (church_id, name) DO NOTHING`,
            [churchId]
        );
        for (const a of SYSTEM_ACCOUNTS) {
            await this.createSystemAccount(churchId, a);
        }
        await this.syncMoneyAccounts(churchId);
        this.readyChurches.add(churchId);
    }

    private async createSystemAccount(churchId: string, a: { key: string; code: string; name: string; type: AccountType; subtype?: string; description?: string }) {
        const exists = await pool.query(`SELECT id FROM ledger_accounts WHERE church_id = $1 AND system_key = $2`, [churchId, a.key]);
        if (exists.rowCount) return exists.rows[0].id as string;
        const code = await this.freeCode(churchId, a.code);
        const { rows } = await pool.query(
            `INSERT INTO ledger_accounts (church_id, code, name, type, subtype, description, system_key)
             VALUES ($1,$2,$3,$4,$5,$6,$7)
             ON CONFLICT (church_id, system_key) WHERE system_key IS NOT NULL DO UPDATE SET updated_at = ledger_accounts.updated_at
             RETURNING id`,
            [churchId, code, a.name, a.type, a.subtype || null, a.description || null, a.key]
        );
        return rows[0].id as string;
    }

    /** Returns the requested code, or the next free one in the same range. */
    private async freeCode(churchId: string, wanted: string): Promise<string> {
        const { rows } = await pool.query(`SELECT code FROM ledger_accounts WHERE church_id = $1`, [churchId]);
        const used = new Set(rows.map((r) => r.code));
        if (!used.has(wanted)) return wanted;
        let n = parseInt(wanted, 10);
        if (Number.isNaN(n)) n = 9000;
        while (used.has(String(n))) n++;
        return String(n);
    }

    /** Every bank/cash/digital account in "accounts" gets a linked asset account (1010, 1020…). */
    async syncMoneyAccounts(churchId: string): Promise<void> {
        const { rows } = await pool.query(
            `SELECT a.id, a.name, a.account_type FROM accounts a
              WHERE a.church_id = $1
                AND NOT EXISTS (SELECT 1 FROM ledger_accounts l WHERE l.church_id = $1 AND l.money_account_id = a.id)`,
            [churchId]
        );
        for (const a of rows) {
            const code = await this.nextCodeInRange(churchId, 1010, 1180, 10);
            await pool.query(
                `INSERT INTO ledger_accounts (church_id, code, name, type, subtype, money_account_id)
                 VALUES ($1,$2,$3,'asset',$4,$5) ON CONFLICT DO NOTHING`,
                [churchId, code, a.name, ['bank', 'cash', 'digital'].includes(a.account_type) ? a.account_type : 'bank', a.id]
            );
        }
    }

    private async nextCodeInRange(churchId: string, start: number, end: number, step: number): Promise<string> {
        const { rows } = await pool.query(`SELECT code FROM ledger_accounts WHERE church_id = $1`, [churchId]);
        const used = new Set(rows.map((r) => r.code));
        for (let n = start; n <= end; n += step) if (!used.has(String(n))) return String(n);
        for (let n = start; n <= end; n++) if (!used.has(String(n))) return String(n);
        return this.freeCode(churchId, String(end + 1));
    }

    async systemAccountId(churchId: string, key: string): Promise<string> {
        await this.ensureSetup(churchId);
        const { rows } = await pool.query(`SELECT id FROM ledger_accounts WHERE church_id = $1 AND system_key = $2`, [churchId, key]);
        if (rows[0]) return rows[0].id;
        const def = SYSTEM_ACCOUNTS.find((a) => a.key === key);
        if (!def) throw new AppError(`Unknown system account ${key}`, 500);
        return this.createSystemAccount(churchId, def);
    }

    async moneyLedgerAccountId(churchId: string, moneyAccountId: string | null | undefined): Promise<string> {
        if (!moneyAccountId) return this.systemAccountId(churchId, 'undeposited');
        await this.syncMoneyAccounts(churchId);
        const { rows } = await pool.query(`SELECT id FROM ledger_accounts WHERE church_id = $1 AND money_account_id = $2`, [churchId, moneyAccountId]);
        return rows[0]?.id || this.systemAccountId(churchId, 'undeposited');
    }

    async incomeAccountIdForType(churchId: string, type: string): Promise<string> {
        return this.systemAccountId(churchId, INCOME_KEY_BY_TYPE[String(type || '').toLowerCase()] || 'income_other');
    }

    /** One expense account per expense category (5010, 5020…), created on first use. */
    async expenseAccountIdForCategory(churchId: string, category: string | null | undefined): Promise<string> {
        const name = String(category || '').trim();
        if (!name) return this.systemAccountId(churchId, 'expense_general');
        const key = `expense_cat:${name.toLowerCase().slice(0, 45)}`;
        await this.ensureSetup(churchId);
        const existing = await pool.query(`SELECT id FROM ledger_accounts WHERE church_id = $1 AND system_key = $2`, [churchId, key]);
        if (existing.rows[0]) return existing.rows[0].id;
        const code = await this.nextCodeInRange(churchId, 5010, 5890, 10);
        const { rows } = await pool.query(
            `INSERT INTO ledger_accounts (church_id, code, name, type, system_key) VALUES ($1,$2,$3,'expense',$4)
             ON CONFLICT (church_id, system_key) WHERE system_key IS NOT NULL DO UPDATE SET updated_at = ledger_accounts.updated_at
             RETURNING id`,
            [churchId, code, name.slice(0, 150), key]
        );
        return rows[0].id;
    }

    async defaultFundId(churchId: string): Promise<string | null> {
        await this.ensureSetup(churchId);
        const { rows } = await pool.query(`SELECT id FROM ledger_funds WHERE church_id = $1 AND is_default ORDER BY created_at LIMIT 1`, [churchId]);
        return rows[0]?.id || null;
    }

    // ------------------------------------------------------------------
    // Settings
    // ------------------------------------------------------------------
    async getSettings(churchId: string) {
        await this.ensureSetup(churchId);
        const { rows } = await pool.query(
            `SELECT TO_CHAR(lock_date, 'YYYY-MM-DD') AS lock_date, fiscal_year_start_month, TO_CHAR(post_from, 'YYYY-MM-DD') AS post_from, auto_post, updated_at
               FROM ledger_settings WHERE church_id = $1`,
            [churchId]
        );
        const s = rows[0];
        return { lockDate: s.lock_date, fiscalYearStartMonth: s.fiscal_year_start_month, postFrom: s.post_from, autoPost: s.auto_post, updatedAt: s.updated_at };
    }

    async saveSettings(churchId: string, input: { lockDate?: string | null; fiscalYearStartMonth?: number; postFrom?: string | null; autoPost?: boolean }, userId?: string) {
        await this.ensureSetup(churchId);
        if (input.lockDate && !isDate(input.lockDate)) throw new AppError('lockDate must be YYYY-MM-DD', 400);
        if (input.postFrom && !isDate(input.postFrom)) throw new AppError('postFrom must be YYYY-MM-DD', 400);
        const month = input.fiscalYearStartMonth !== undefined ? Math.min(12, Math.max(1, Math.floor(Number(input.fiscalYearStartMonth)))) : undefined;
        await pool.query(
            `UPDATE ledger_settings SET
                lock_date = CASE WHEN $2::boolean THEN $3::date ELSE lock_date END,
                fiscal_year_start_month = COALESCE($4, fiscal_year_start_month),
                post_from = CASE WHEN $5::boolean THEN $6::date ELSE post_from END,
                auto_post = COALESCE($7, auto_post),
                updated_by = $8, updated_at = NOW()
              WHERE church_id = $1`,
            [churchId, input.lockDate !== undefined, input.lockDate || null, month ?? null, input.postFrom !== undefined, input.postFrom || null, input.autoPost ?? null, userId || null]
        );
        return this.getSettings(churchId);
    }

    private async assertOpenPeriod(churchId: string, date: string, db: Db = pool) {
        const { rows } = await db.query(`SELECT lock_date FROM ledger_settings WHERE church_id = $1`, [churchId]);
        const lock = rows[0]?.lock_date ? toDate(rows[0].lock_date) : null;
        if (lock && date <= lock) throw new AppError(`The books are locked up to ${lock}. Pick a later date or ask an administrator to move the lock date.`, 409);
    }

    // ------------------------------------------------------------------
    // Posting
    // ------------------------------------------------------------------
    /** Posts a balanced journal. Pass a client to take part in an outer transaction. */
    async post(input: PostJournalInput, client?: PoolClient): Promise<{ id: string; entryNumber: number }> {
        const own = !client;
        const db = client || (await pool.connect());
        try {
            if (own) await db.query('BEGIN');
            const result = await this.postWith(db, input);
            if (own) await db.query('COMMIT');
            return result;
        } catch (error) {
            if (own) await db.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            if (own) (db as PoolClient).release();
        }
    }

    private async postWith(db: PoolClient, input: PostJournalInput): Promise<{ id: string; entryNumber: number }> {
        const { churchId } = input;
        if (!isDate(input.date)) throw new AppError('Journal date must be YYYY-MM-DD', 400);
        const lines = (input.lines || [])
            .map((l) => ({ ...l, d: kobo(l.debit), c: kobo(l.credit) }))
            .filter((l) => l.d > 0 || l.c > 0);
        if (lines.length < 2) throw new AppError('A journal needs at least two lines with amounts', 400);
        for (const l of lines) {
            if (l.d < 0 || l.c < 0) throw new AppError('Amounts cannot be negative', 400);
            if (l.d > 0 && l.c > 0) throw new AppError('A line is either a debit or a credit, not both', 400);
        }
        const totalD = lines.reduce((a, l) => a + l.d, 0);
        const totalC = lines.reduce((a, l) => a + l.c, 0);
        if (totalD !== totalC) throw new AppError(`Debits (${naira(totalD)}) must equal credits (${naira(totalC)})`, 400);
        if (!input.ignoreLock) await this.assertOpenPeriod(churchId, input.date, db);

        const accountIds = [...new Set(lines.map((l) => l.accountId))];
        const acc = await db.query(`SELECT id, is_active FROM ledger_accounts WHERE church_id = $1 AND id = ANY($2::uuid[])`, [churchId, accountIds]);
        if (acc.rowCount !== accountIds.length) throw new AppError('One or more accounts do not belong to this church', 400);
        if (acc.rows.some((a) => !a.is_active)) throw new AppError('One or more accounts are archived', 400);
        const fundIds = [...new Set(lines.map((l) => l.fundId).filter(Boolean))] as string[];
        if (fundIds.length) {
            const f = await db.query(`SELECT id FROM ledger_funds WHERE church_id = $1 AND id = ANY($2::uuid[])`, [churchId, fundIds]);
            if (f.rowCount !== fundIds.length) throw new AppError('One or more funds do not belong to this church', 400);
        }
        const defaultFund = await this.defaultFundIdWith(db, churchId);

        // Serialise numbering and the hash chain per church
        await db.query(`SELECT pg_advisory_xact_lock(hashtext('ledger:' || $1::text))`, [churchId]);
        const last = await db.query(
            `SELECT entry_number, hash FROM journal_entries WHERE church_id = $1 ORDER BY entry_number DESC LIMIT 1`,
            [churchId]
        );
        const entryNumber = (last.rows[0]?.entry_number || 0) + 1;
        const prevHash: string = last.rows[0]?.hash || '0'.repeat(64);
        const id = crypto.randomUUID();
        const canonicalLines = lines.map((l, i) => ({ a: l.accountId, d: l.d, c: l.c, f: l.fundId || defaultFund, o: i }));
        const hash = sha256(JSON.stringify({ prevHash, id, churchId, entryNumber, date: input.date, total: totalD, sourceType: input.sourceType || 'manual', sourceId: input.sourceId || null, lines: canonicalLines }));

        await db.query(
            `INSERT INTO journal_entries (id, church_id, entry_number, entry_date, memo, reference, source_type, source_id, source_fingerprint, total, prev_hash, hash, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)`,
            [id, churchId, entryNumber, input.date, input.memo?.slice(0, 1000) || null, input.reference?.slice(0, 120) || null, input.sourceType || 'manual', input.sourceId || null, input.sourceFingerprint || null, naira(totalD), prevHash, hash, input.userId || null]
        );
        let order = 0;
        for (const l of lines) {
            await db.query(
                `INSERT INTO journal_lines (entry_id, church_id, account_id, fund_id, debit, credit, description, line_order)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
                [id, churchId, l.accountId, l.fundId || defaultFund, naira(l.d), naira(l.c), l.description?.slice(0, 500) || null, order++]
            );
        }
        return { id, entryNumber };
    }

    private async defaultFundIdWith(db: Db, churchId: string): Promise<string | null> {
        const { rows } = await db.query(`SELECT id FROM ledger_funds WHERE church_id = $1 AND is_default ORDER BY created_at LIMIT 1`, [churchId]);
        return rows[0]?.id || null;
    }

    /** Reverses an entry with an equal and opposite one (the original stays visible). */
    async reverse(churchId: string, entryId: string, opts: { date?: string; reason?: string; userId?: string; ignoreLock?: boolean } = {}, client?: PoolClient) {
        const own = !client;
        const db = client || (await pool.connect());
        try {
            if (own) await db.query('BEGIN');
            const { rows } = await db.query(`SELECT * FROM journal_entries WHERE id = $1 AND church_id = $2 FOR UPDATE`, [entryId, churchId]);
            const entry = rows[0];
            if (!entry) throw new AppError('Journal entry not found', 404);
            if (entry.status === 'reversed') throw new AppError('This entry has already been reversed', 409);
            if (entry.reversal_of) throw new AppError('A reversing entry cannot itself be reversed; post a new journal instead', 409);
            const lines = (await db.query(`SELECT account_id, fund_id, debit, credit, description FROM journal_lines WHERE entry_id = $1 ORDER BY line_order`, [entryId])).rows;
            const lock = (await db.query(`SELECT lock_date FROM ledger_settings WHERE church_id = $1`, [churchId])).rows[0]?.lock_date;
            let date = opts.date || today();
            // A system reversal of a record dated in a locked period lands on the first open day
            if (opts.ignoreLock && lock && date <= toDate(lock)) {
                const d = new Date(toDate(lock));
                d.setDate(d.getDate() + 1);
                date = toDate(d);
            }
            const rev = await this.postWith(db, {
                churchId,
                date,
                memo: `Reversal of #${entry.entry_number}${opts.reason ? `: ${opts.reason}` : ''}`,
                reference: entry.reference,
                sourceType: 'reversal',
                sourceId: null,
                lines: lines.map((l) => ({ accountId: l.account_id, fundId: l.fund_id, debit: Number(l.credit), credit: Number(l.debit), description: l.description })),
                userId: opts.userId,
                ignoreLock: opts.ignoreLock,
            });
            await db.query(`UPDATE journal_entries SET reversal_of = $2 WHERE id = $1`, [rev.id, entryId]);
            await db.query(`UPDATE journal_entries SET status = 'reversed', reversed_by = $2 WHERE id = $1`, [entryId, rev.id]);
            if (own) await db.query('COMMIT');
            return rev;
        } catch (error) {
            if (own) await db.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            if (own) (db as PoolClient).release();
        }
    }

    // ------------------------------------------------------------------
    // Auto-posting from the finance module ("transactions" table)
    // ------------------------------------------------------------------
    fingerprint(t: any): string {
        // Approval status is not part of the fingerprint: shouldBePosted() handles it
        return sha256([t.transaction_type, kobo(Math.abs(Number(t.amount))), toDate(t.transaction_date), t.account_id || '', String(t.category_name || t.expense_category || '').toLowerCase()].join('|'));
    }

    private isExpense(t: any) {
        return String(t.transaction_type).toLowerCase() === 'expense';
    }

    /** Whether a finance record should be in the books right now. */
    private shouldBePosted(t: any): boolean {
        const status = String(t.approval_status || 'approved').toLowerCase();
        if (['rejected', 'cancelled', 'canceled'].includes(status)) return false;
        if (this.isExpense(t) && status !== 'approved') return false;
        if (status === 'pending') return false;
        return Math.abs(Number(t.amount)) > 0;
    }

    private async linesForTransaction(churchId: string, t: any): Promise<JournalLineInput[]> {
        const amount = Math.abs(Number(t.amount));
        const money = await this.moneyLedgerAccountId(churchId, t.account_id);
        const who = t.donor_name || [t.first_name, t.last_name].filter(Boolean).join(' ');
        const label = (t.description || '').slice(0, 200) || undefined;
        if (this.isExpense(t)) {
            const expense = await this.expenseAccountIdForCategory(churchId, t.category_name || t.expense_category);
            return [
                { accountId: expense, debit: amount, description: label },
                { accountId: money, credit: amount, description: label },
            ];
        }
        const type = String(t.transaction_type || '').toLowerCase();
        const income = await this.incomeAccountIdForType(churchId, t.event_instance_id && type === 'other' ? 'event' : type);
        return [
            { accountId: money, debit: amount, description: label },
            { accountId: income, credit: amount, description: label || (who ? `From ${who}` : undefined) },
        ];
    }

    /**
     * Brings the books in line with the finance records. Safe to run any time:
     * new records are posted, edited ones are reversed and re-posted, deleted
     * or rejected ones are reversed.
     */
    async postPending(churchId: string, limit = 500): Promise<{ posted: number; reposted: number; reversed: number; issues: number }> {
        await this.ensureSetup(churchId);
        const settings = await this.getSettings(churchId);
        const from = settings.postFrom || '1900-01-01';
        let posted = 0;
        let reposted = 0;
        let reversed = 0;
        let issues = 0;

        const select = `SELECT t.id, t.transaction_type, t.amount, t.transaction_date, t.description, t.expense_category, t.account_id,
                    t.donor_name, t.event_instance_id, t.approval_status, ec.name AS category_name, m.first_name, m.last_name,
                    je.id AS entry_id, je.source_fingerprint
               FROM transactions t
               LEFT JOIN expense_categories ec ON ec.id = t.expense_category_id
               LEFT JOIN members m ON m.id = t.member_id
               LEFT JOIN journal_entries je ON je.church_id = t.church_id AND je.source_type = 'transaction'
                     AND je.source_id = t.id::text AND je.status = 'posted' AND je.reversal_of IS NULL`;
        // New records not in the books yet
        const fresh = await pool.query(
            `${select}
              WHERE t.church_id = $1 AND t.transaction_date >= $2::date AND je.id IS NULL
                AND NOT EXISTS (SELECT 1 FROM ledger_posting_issues i WHERE i.church_id = t.church_id AND i.source_type = 'transaction'
                                AND i.source_id = t.id::text AND i.created_at > COALESCE(t.updated_at, t.created_at))
              ORDER BY t.transaction_date, t.created_at
              LIMIT $3`,
            [churchId, from, limit]
        );
        // Records edited (or rejected) after they were posted
        const changed = await pool.query(
            `${select}
              WHERE t.church_id = $1 AND je.id IS NOT NULL AND COALESCE(t.updated_at, t.created_at) > je.created_at
              ORDER BY t.updated_at
              LIMIT $2`,
            [churchId, limit]
        );
        const rows = [...fresh.rows, ...changed.rows];

        for (const t of rows) {
            if (posted + reposted + reversed >= limit) break;
            try {
                const want = this.shouldBePosted(t);
                const fp = this.fingerprint(t);
                if (t.entry_id) {
                    if (!want) {
                        await this.reverse(churchId, t.entry_id, { reason: 'source record rejected or cancelled', ignoreLock: true });
                        reversed++;
                    } else if (t.source_fingerprint && t.source_fingerprint !== fp) {
                        const client = await pool.connect();
                        try {
                            await client.query('BEGIN');
                            await this.reverse(churchId, t.entry_id, { reason: 'source record edited', ignoreLock: true }, client);
                            await this.postWith(client, {
                                churchId,
                                date: await this.openDate(churchId, toDate(t.transaction_date), client),
                                memo: this.memoFor(t),
                                reference: `TX-${String(t.id).slice(0, 8).toUpperCase()}`,
                                sourceType: 'transaction',
                                sourceId: t.id,
                                sourceFingerprint: fp,
                                lines: await this.linesForTransaction(churchId, t),
                            });
                            await client.query('COMMIT');
                            reposted++;
                        } catch (e) {
                            await client.query('ROLLBACK').catch(() => undefined);
                            throw e;
                        } finally {
                            client.release();
                        }
                    }
                    continue;
                }
                if (!want) continue;
                await this.post({
                    churchId,
                    date: await this.openDate(churchId, toDate(t.transaction_date)),
                    memo: this.memoFor(t),
                    reference: `TX-${String(t.id).slice(0, 8).toUpperCase()}`,
                    sourceType: 'transaction',
                    sourceId: t.id,
                    sourceFingerprint: fp,
                    lines: await this.linesForTransaction(churchId, t),
                });
                await pool.query(`DELETE FROM ledger_posting_issues WHERE church_id = $1 AND source_type = 'transaction' AND source_id = $2`, [churchId, t.id]);
                posted++;
            } catch (error: any) {
                // Unique index: another worker posted it first
                if (error?.code === '23505') continue;
                issues++;
                await pool.query(
                    `INSERT INTO ledger_posting_issues (church_id, source_type, source_id, reason) VALUES ($1,'transaction',$2,$3)
                     ON CONFLICT (church_id, source_type, source_id) DO UPDATE SET reason = EXCLUDED.reason, created_at = NOW()`,
                    [churchId, t.id, String(error?.message || error).slice(0, 500)]
                ).catch(() => undefined);
            }
        }

        // Finance records that were deleted after posting
        const orphans = await pool.query(
            `SELECT je.id FROM journal_entries je
              WHERE je.church_id = $1 AND je.source_type = 'transaction' AND je.status = 'posted' AND je.reversal_of IS NULL
                AND NOT EXISTS (SELECT 1 FROM transactions t WHERE t.id::text = je.source_id)
              LIMIT $2`,
            [churchId, limit]
        );
        for (const o of orphans.rows) {
            try {
                await this.reverse(churchId, o.id, { reason: 'source record deleted', ignoreLock: true });
                reversed++;
            } catch (error: any) {
                logger.warn(`Ledger: could not reverse orphan entry ${o.id}: ${error.message}`);
            }
        }
        if (posted || reposted || reversed) logger.info(`Ledger ${churchId}: posted ${posted}, re-posted ${reposted}, reversed ${reversed}, issues ${issues}`);
        return { posted, reposted, reversed, issues };
    }

    private memoFor(t: any): string {
        const type = String(t.transaction_type || '').toLowerCase();
        const base = this.isExpense(t) ? `Expense${t.category_name || t.expense_category ? ` (${t.category_name || t.expense_category})` : ''}` : `${type.charAt(0).toUpperCase()}${type.slice(1)}`;
        return `${base}${t.description ? `: ${String(t.description).slice(0, 200)}` : ''}`;
    }

    /** Records dated inside a locked period are posted on the first open day. */
    private async openDate(churchId: string, date: string, db: Db = pool): Promise<string> {
        const lock = (await db.query(`SELECT lock_date FROM ledger_settings WHERE church_id = $1`, [churchId])).rows[0]?.lock_date;
        if (lock && date <= toDate(lock)) {
            const d = new Date(toDate(lock));
            d.setDate(d.getDate() + 1);
            return toDate(d);
        }
        return date;
    }

    /**
     * Online gift through Paystack (called inside the payment's DB transaction):
     *   Dr bank (what settles to the church)  Dr payment processing fees
     *   Cr income (the full amount the giver paid)
     */
    async postOnlineGift(client: PoolClient, input: {
        churchId: string; transaction: any; gross: number; fees: number; fundId?: string | null; memo: string; reference: string;
    }) {
        const { churchId, transaction: t } = input;
        const money = await this.moneyLedgerAccountId(churchId, t.account_id);
        const income = await this.incomeAccountIdForType(churchId, t.transaction_type);
        const feesAccount = await this.systemAccountId(churchId, 'expense_fees');
        const fees = Math.max(0, Math.min(input.fees, input.gross));
        const lines: JournalLineInput[] = [
            { accountId: money, debit: naira(kobo(input.gross) - kobo(fees)), fundId: input.fundId, description: 'Settlement from Paystack' },
            ...(fees > 0 ? [{ accountId: feesAccount, debit: fees, fundId: input.fundId, description: 'Paystack and platform fees' }] : []),
            { accountId: income, credit: input.gross, fundId: input.fundId, description: input.memo },
        ];
        return this.postWith(client, {
            churchId,
            date: await this.openDate(churchId, toDate(t.transaction_date), client),
            memo: input.memo,
            reference: input.reference,
            sourceType: 'transaction',
            sourceId: t.id,
            sourceFingerprint: this.fingerprint(t),
            lines,
        });
    }

    /** Nightly / every few minutes for every church with auto-post on. */
    async postAll(): Promise<void> {
        const { rows } = await pool.query(
            `SELECT DISTINCT t.church_id FROM transactions t
               LEFT JOIN ledger_settings s ON s.church_id = t.church_id
              WHERE t.church_id IS NOT NULL AND COALESCE(s.auto_post, true)`
        );
        for (const r of rows) {
            await this.postPending(r.church_id).catch((e) => logger.error(`Ledger auto-post failed for ${r.church_id}: ${e.message}`));
        }
    }

    // ------------------------------------------------------------------
    // Manual journals and opening balances
    // ------------------------------------------------------------------
    async createManualJournal(churchId: string, input: { date: string; memo?: string; reference?: string; lines: JournalLineInput[] }, userId?: string) {
        await this.ensureSetup(churchId);
        if (!input.memo?.trim()) throw new AppError('Add a memo explaining the journal', 400);
        return this.post({ churchId, date: input.date, memo: input.memo, reference: input.reference, sourceType: 'manual', lines: input.lines, userId });
    }

    /** Opening balances: each line is an account's balance on the start date; the difference goes to Opening balance equity. */
    async setOpeningBalances(churchId: string, input: { date: string; balances: Array<{ accountId: string; amount: number; fundId?: string }> }, userId?: string) {
        await this.ensureSetup(churchId);
        if (!isDate(input.date)) throw new AppError('date must be YYYY-MM-DD', 400);
        const existing = await pool.query(
            `SELECT id FROM journal_entries WHERE church_id = $1 AND source_type = 'opening' AND status = 'posted' AND reversal_of IS NULL`,
            [churchId]
        );
        const ids = (input.balances || []).map((b) => b.accountId);
        const { rows: accounts } = await pool.query(`SELECT id, type FROM ledger_accounts WHERE church_id = $1 AND id = ANY($2::uuid[])`, [churchId, ids]);
        const typeOf = new Map(accounts.map((a) => [a.id, a.type as AccountType]));
        const lines: JournalLineInput[] = [];
        let net = 0; // kobo; positive = net debit
        for (const b of input.balances || []) {
            const t = typeOf.get(b.accountId);
            if (!t) throw new AppError('Unknown account in opening balances', 400);
            if (t === 'income' || t === 'expense') throw new AppError('Opening balances are for asset, liability and equity accounts only', 400);
            const k = kobo(b.amount);
            if (!k) continue;
            // Positive amount = the account's normal balance
            const debit = NORMAL_DEBIT[t] ? k > 0 : k < 0;
            const abs = Math.abs(k);
            lines.push({ accountId: b.accountId, fundId: b.fundId, debit: debit ? naira(abs) : 0, credit: debit ? 0 : naira(abs), description: 'Opening balance' });
            net += debit ? abs : -abs;
        }
        if (!lines.length) throw new AppError('Enter at least one opening balance', 400);
        const equity = await this.systemAccountId(churchId, 'opening_equity');
        if (net !== 0) lines.push({ accountId: equity, debit: net < 0 ? naira(-net) : 0, credit: net > 0 ? naira(net) : 0, description: 'Opening balance equity' });

        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const e of existing.rows) await this.reverse(churchId, e.id, { reason: 'opening balances replaced', userId, date: input.date }, client);
            const entry = await this.postWith(client, { churchId, date: input.date, memo: 'Opening balances', sourceType: 'opening', sourceId: 'opening', lines, userId });
            await client.query('COMMIT');
            return entry;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    // ------------------------------------------------------------------
    // Chart of accounts and funds
    // ------------------------------------------------------------------
    async listAccounts(churchId: string, opts: { includeArchived?: boolean; asOf?: string } = {}) {
        await this.ensureSetup(churchId);
        const asOf = opts.asOf && isDate(opts.asOf) ? opts.asOf : '9999-12-31';
        const { rows } = await pool.query(
            `SELECT a.id, a.code, a.name, a.type, a.subtype, a.description, a.parent_id, a.money_account_id, a.system_key, a.is_active,
                    COALESCE(SUM(l.debit) FILTER (WHERE e.entry_date <= $2::date), 0) AS debits,
                    COALESCE(SUM(l.credit) FILTER (WHERE e.entry_date <= $2::date), 0) AS credits,
                    COUNT(l.id)::int AS line_count
               FROM ledger_accounts a
               LEFT JOIN journal_lines l ON l.account_id = a.id
               LEFT JOIN journal_entries e ON e.id = l.entry_id
              WHERE a.church_id = $1 AND ($3::boolean OR a.is_active)
              GROUP BY a.id
              ORDER BY a.code`,
            [churchId, asOf, !!opts.includeArchived]
        );
        return rows.map((r) => {
            const d = Number(r.debits);
            const c = Number(r.credits);
            const balance = NORMAL_DEBIT[r.type as AccountType] ? d - c : c - d;
            return { ...r, debits: d, credits: c, balance: naira(kobo(balance)), isSystem: !!r.system_key && !String(r.system_key).startsWith('expense_cat:') };
        });
    }

    async createAccount(churchId: string, input: { code: string; name: string; type: AccountType; subtype?: string; description?: string; parentId?: string }) {
        await this.ensureSetup(churchId);
        const code = String(input.code || '').trim();
        const name = String(input.name || '').trim();
        if (!/^[A-Za-z0-9.-]{1,20}$/.test(code)) throw new AppError('Code must be 1–20 letters, digits, dots or dashes', 400);
        if (!name) throw new AppError('Account name is required', 400);
        if (!ACCOUNT_TYPES.includes(input.type)) throw new AppError(`Type must be one of ${ACCOUNT_TYPES.join(', ')}`, 400);
        try {
            const { rows } = await pool.query(
                `INSERT INTO ledger_accounts (church_id, code, name, type, subtype, description, parent_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
                [churchId, code, name.slice(0, 150), input.type, input.subtype || null, input.description || null, input.parentId || null]
            );
            return rows[0];
        } catch (error: any) {
            if (error?.code === '23505') throw new AppError(`Account code ${code} is already used`, 409);
            throw error;
        }
    }

    async updateAccount(churchId: string, id: string, input: { code?: string; name?: string; description?: string; subtype?: string; isActive?: boolean; type?: AccountType }) {
        const { rows } = await pool.query(`SELECT a.*, (SELECT COUNT(*) FROM journal_lines l WHERE l.account_id = a.id)::int AS n FROM ledger_accounts a WHERE a.id = $1 AND a.church_id = $2`, [id, churchId]);
        const a = rows[0];
        if (!a) throw new AppError('Account not found', 404);
        if (input.type && input.type !== a.type) {
            if (a.n > 0) throw new AppError('The type of an account with postings cannot change', 409);
            if (!ACCOUNT_TYPES.includes(input.type)) throw new AppError('Invalid type', 400);
        }
        if (input.isActive === false && a.system_key && !String(a.system_key).startsWith('expense_cat:')) throw new AppError('System accounts cannot be archived', 409);
        if (input.code !== undefined && !/^[A-Za-z0-9.-]{1,20}$/.test(String(input.code).trim())) throw new AppError('Invalid code', 400);
        try {
            const { rows: updated } = await pool.query(
                `UPDATE ledger_accounts SET code = COALESCE($3, code), name = COALESCE($4, name), description = COALESCE($5, description),
                        subtype = COALESCE($6, subtype), is_active = COALESCE($7, is_active), type = COALESCE($8, type), updated_at = NOW()
                  WHERE id = $1 AND church_id = $2 RETURNING *`,
                [id, churchId, input.code?.trim() || null, input.name?.trim() || null, input.description ?? null, input.subtype ?? null, input.isActive ?? null, input.type || null]
            );
            return updated[0];
        } catch (error: any) {
            if (error?.code === '23505') throw new AppError('That code is already used', 409);
            throw error;
        }
    }

    async deleteAccount(churchId: string, id: string) {
        const { rows } = await pool.query(`SELECT system_key, (SELECT COUNT(*) FROM journal_lines l WHERE l.account_id = a.id)::int AS n FROM ledger_accounts a WHERE id = $1 AND church_id = $2`, [id, churchId]);
        if (!rows[0]) throw new AppError('Account not found', 404);
        if (rows[0].system_key && !String(rows[0].system_key).startsWith('expense_cat:')) throw new AppError('System accounts cannot be deleted', 409);
        if (rows[0].n > 0) throw new AppError('This account has postings. Archive it instead.', 409);
        await pool.query(`DELETE FROM ledger_accounts WHERE id = $1 AND church_id = $2`, [id, churchId]);
        return { deleted: true };
    }

    async listFunds(churchId: string) {
        await this.ensureSetup(churchId);
        const { rows } = await pool.query(
            `SELECT f.*, COALESCE((SELECT SUM(l.credit - l.debit) FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id
                                  WHERE l.fund_id = f.id AND a.type = 'income'), 0)
                       - COALESCE((SELECT SUM(l.debit - l.credit) FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id
                                  WHERE l.fund_id = f.id AND a.type = 'expense'), 0) AS net_surplus
               FROM ledger_funds f WHERE f.church_id = $1 ORDER BY f.is_default DESC, f.name`,
            [churchId]
        );
        return rows.map((r) => ({ ...r, net_surplus: Number(r.net_surplus) }));
    }

    async saveFund(churchId: string, input: { id?: string; name: string; description?: string; isRestricted?: boolean; isActive?: boolean }) {
        await this.ensureSetup(churchId);
        const name = String(input.name || '').trim();
        if (!name) throw new AppError('Fund name is required', 400);
        try {
            if (input.id) {
                const { rows } = await pool.query(
                    `UPDATE ledger_funds SET name = $3, description = $4, is_restricted = COALESCE($5, is_restricted), is_active = COALESCE($6, is_active)
                      WHERE id = $1 AND church_id = $2 RETURNING *`,
                    [input.id, churchId, name, input.description || null, input.isRestricted ?? null, input.isActive ?? null]
                );
                if (!rows[0]) throw new AppError('Fund not found', 404);
                return rows[0];
            }
            const { rows } = await pool.query(
                `INSERT INTO ledger_funds (church_id, name, description, is_restricted) VALUES ($1,$2,$3,$4) RETURNING *`,
                [churchId, name, input.description || null, !!input.isRestricted]
            );
            return rows[0];
        } catch (error: any) {
            if (error?.code === '23505') throw new AppError('A fund with that name already exists', 409);
            throw error;
        }
    }

    // ------------------------------------------------------------------
    // Journals
    // ------------------------------------------------------------------
    async listJournals(churchId: string, q: { from?: string; to?: string; accountId?: string; sourceType?: string; search?: string; page?: number; limit?: number }) {
        const limit = Math.min(200, Math.max(1, Number(q.limit) || 50));
        const page = Math.max(1, Number(q.page) || 1);
        const params: any[] = [churchId, q.from && isDate(q.from) ? q.from : '1900-01-01', q.to && isDate(q.to) ? q.to : '9999-12-31', q.accountId || null, q.sourceType || null, q.search ? `%${q.search}%` : null, limit, (page - 1) * limit];
        const where = `e.church_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date
            AND ($4::uuid IS NULL OR EXISTS (SELECT 1 FROM journal_lines l WHERE l.entry_id = e.id AND l.account_id = $4::uuid))
            AND ($5::text IS NULL OR e.source_type = $5)
            AND ($6::text IS NULL OR e.memo ILIKE $6 OR e.reference ILIKE $6 OR e.entry_number::text = REPLACE($6, '%', ''))`;
        const [list, count] = await Promise.all([
            pool.query(
                `SELECT e.id, e.entry_number, TO_CHAR(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.memo, e.reference, e.source_type, e.source_id,
                        e.status, e.reversal_of, e.reversed_by, e.total, e.created_at, u.first_name || ' ' || u.last_name AS created_by_name
                   FROM journal_entries e LEFT JOIN users u ON u.id = e.created_by
                  WHERE ${where} ORDER BY e.entry_date DESC, e.entry_number DESC LIMIT $7 OFFSET $8`,
                params
            ),
            pool.query(`SELECT COUNT(*)::int AS n FROM journal_entries e WHERE ${where}`, params.slice(0, 6)),
        ]);
        return { items: list.rows.map((r) => ({ ...r, total: Number(r.total) })), total: count.rows[0].n, page, limit, totalPages: Math.ceil(count.rows[0].n / limit) };
    }

    async getJournal(churchId: string, id: string) {
        const { rows } = await pool.query(
            `SELECT e.*, TO_CHAR(e.entry_date, 'YYYY-MM-DD') AS entry_date, u.first_name || ' ' || u.last_name AS created_by_name
               FROM journal_entries e LEFT JOIN users u ON u.id = e.created_by WHERE e.id = $1 AND e.church_id = $2`,
            [id, churchId]
        );
        if (!rows[0]) throw new AppError('Journal entry not found', 404);
        const lines = await pool.query(
            `SELECT l.id, l.account_id, a.code, a.name AS account_name, a.type, l.fund_id, f.name AS fund_name, l.debit, l.credit, l.description
               FROM journal_lines l JOIN ledger_accounts a ON a.id = l.account_id LEFT JOIN ledger_funds f ON f.id = l.fund_id
              WHERE l.entry_id = $1 ORDER BY l.line_order`,
            [id]
        );
        return { ...rows[0], total: Number(rows[0].total), lines: lines.rows.map((l) => ({ ...l, debit: Number(l.debit), credit: Number(l.credit) })) };
    }

    // ------------------------------------------------------------------
    // Reports
    // ------------------------------------------------------------------
    private async sums(churchId: string, from: string, to: string, fundId?: string | null) {
        const { rows } = await pool.query(
            `SELECT a.id, a.code, a.name, a.type, a.subtype,
                    COALESCE(SUM(l.debit), 0) AS debits, COALESCE(SUM(l.credit), 0) AS credits
               FROM ledger_accounts a
               LEFT JOIN journal_lines l ON l.account_id = a.id AND ($4::uuid IS NULL OR l.fund_id = $4::uuid)
                     AND EXISTS (SELECT 1 FROM journal_entries e WHERE e.id = l.entry_id AND e.entry_date BETWEEN $2::date AND $3::date)
              WHERE a.church_id = $1
              GROUP BY a.id ORDER BY a.code`,
            [churchId, from, to, fundId || null]
        );
        return rows.map((r) => ({ ...r, debits: kobo(r.debits), credits: kobo(r.credits) }));
    }

    async trialBalance(churchId: string, asOf?: string, fundId?: string) {
        await this.postPendingQuietly(churchId);
        const date = asOf && isDate(asOf) ? asOf : today();
        const rows = await this.sums(churchId, '1900-01-01', date, fundId);
        const lines = rows
            .map((r) => {
                const net = r.debits - r.credits;
                return { accountId: r.id, code: r.code, name: r.name, type: r.type, debit: net > 0 ? naira(net) : 0, credit: net < 0 ? naira(-net) : 0 };
            })
            .filter((l) => l.debit || l.credit);
        const totalDebit = naira(lines.reduce((a, l) => a + kobo(l.debit), 0));
        const totalCredit = naira(lines.reduce((a, l) => a + kobo(l.credit), 0));
        return { asOf: date, lines, totalDebit, totalCredit, balanced: totalDebit === totalCredit };
    }

    async incomeStatement(churchId: string, from: string, to: string, fundId?: string) {
        await this.postPendingQuietly(churchId);
        if (!isDate(from) || !isDate(to)) throw new AppError('from and to must be YYYY-MM-DD', 400);
        const rows = await this.sums(churchId, from, to, fundId);
        const income = rows.filter((r) => r.type === 'income').map((r) => ({ accountId: r.id, code: r.code, name: r.name, amount: naira(r.credits - r.debits) })).filter((r) => r.amount !== 0);
        const expenses = rows.filter((r) => r.type === 'expense').map((r) => ({ accountId: r.id, code: r.code, name: r.name, amount: naira(r.debits - r.credits) })).filter((r) => r.amount !== 0);
        const totalIncome = naira(income.reduce((a, r) => a + kobo(r.amount), 0));
        const totalExpenses = naira(expenses.reduce((a, r) => a + kobo(r.amount), 0));
        return { from, to, fundId: fundId || null, income, expenses, totalIncome, totalExpenses, surplus: naira(kobo(totalIncome) - kobo(totalExpenses)) };
    }

    async balanceSheet(churchId: string, asOf?: string, fundId?: string) {
        await this.postPendingQuietly(churchId);
        const date = asOf && isDate(asOf) ? asOf : today();
        const rows = await this.sums(churchId, '1900-01-01', date, fundId);
        const pick = (type: AccountType) =>
            rows
                .filter((r) => r.type === type)
                .map((r) => ({ accountId: r.id, code: r.code, name: r.name, subtype: r.subtype, amount: naira(NORMAL_DEBIT[type] ? r.debits - r.credits : r.credits - r.debits) }))
                .filter((r) => r.amount !== 0);
        const assets = pick('asset');
        const liabilities = pick('liability');
        const equity = pick('equity');
        // No closing entries: the running surplus to date is shown as its own equity line
        const surplus = rows.filter((r) => r.type === 'income').reduce((a, r) => a + r.credits - r.debits, 0) - rows.filter((r) => r.type === 'expense').reduce((a, r) => a + r.debits - r.credits, 0);
        if (surplus !== 0) equity.push({ accountId: null as any, code: '', name: 'Surplus (deficit) to date', subtype: 'computed', amount: naira(surplus) });
        const totalAssets = naira(assets.reduce((a, r) => a + kobo(r.amount), 0));
        const totalLiabilities = naira(liabilities.reduce((a, r) => a + kobo(r.amount), 0));
        const totalEquity = naira(equity.reduce((a, r) => a + kobo(r.amount), 0));
        return { asOf: date, assets, liabilities, equity, totalAssets, totalLiabilities, totalEquity, balanced: kobo(totalAssets) === kobo(totalLiabilities) + kobo(totalEquity) };
    }

    async generalLedger(churchId: string, accountId: string, from: string, to: string) {
        await this.postPendingQuietly(churchId);
        if (!isDate(from) || !isDate(to)) throw new AppError('from and to must be YYYY-MM-DD', 400);
        const acc = await pool.query(`SELECT id, code, name, type FROM ledger_accounts WHERE id = $1 AND church_id = $2`, [accountId, churchId]);
        const account = acc.rows[0];
        if (!account) throw new AppError('Account not found', 404);
        const sign = NORMAL_DEBIT[account.type as AccountType] ? 1 : -1;
        const opening = await pool.query(
            `SELECT COALESCE(SUM(l.debit - l.credit), 0) AS net FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id
              WHERE l.account_id = $1 AND e.entry_date < $2::date`,
            [accountId, from]
        );
        let running = kobo(opening.rows[0].net) * sign;
        const openingBalance = naira(running);
        const { rows } = await pool.query(
            `SELECT e.id AS entry_id, e.entry_number, TO_CHAR(e.entry_date, 'YYYY-MM-DD') AS entry_date, e.memo, e.reference, e.source_type, e.status,
                    l.debit, l.credit, l.description, f.name AS fund_name
               FROM journal_lines l JOIN journal_entries e ON e.id = l.entry_id LEFT JOIN ledger_funds f ON f.id = l.fund_id
              WHERE l.account_id = $1 AND e.entry_date BETWEEN $2::date AND $3::date
              ORDER BY e.entry_date, e.entry_number, l.line_order`,
            [accountId, from, to]
        );
        const lines = rows.map((r) => {
            running += (kobo(r.debit) - kobo(r.credit)) * sign;
            return { ...r, debit: Number(r.debit), credit: Number(r.credit), balance: naira(running) };
        });
        return { account, from, to, openingBalance, closingBalance: naira(running), lines };
    }

    /** Recomputes the hash chain and reports the first entry that does not match. */
    async verifyIntegrity(churchId: string) {
        const { rows } = await pool.query(
            `SELECT id, church_id, entry_number, TO_CHAR(entry_date, 'YYYY-MM-DD') AS entry_date, total, source_type, source_id, prev_hash, hash
               FROM journal_entries WHERE church_id = $1 ORDER BY entry_number`,
            [churchId]
        );
        let prev = '0'.repeat(64);
        const defaultFund = await this.defaultFund(churchId);
        for (const e of rows) {
            const lines = (await pool.query(`SELECT account_id, debit, credit, fund_id FROM journal_lines WHERE entry_id = $1 ORDER BY line_order`, [e.id])).rows;
            const canonical = lines.map((l, i) => ({ a: l.account_id, d: kobo(l.debit), c: kobo(l.credit), f: l.fund_id || defaultFund, o: i }));
            const expected = sha256(JSON.stringify({ prevHash: prev, id: e.id, churchId: e.church_id, entryNumber: e.entry_number, date: e.entry_date, total: kobo(e.total), sourceType: e.source_type, sourceId: e.source_id, lines: canonical }));
            if (e.prev_hash !== prev || e.hash !== expected) {
                return { ok: false, checked: rows.length, firstBadEntry: e.entry_number, message: `Entry #${e.entry_number} does not match its recorded fingerprint` };
            }
            prev = e.hash;
        }
        return { ok: true, checked: rows.length, lastHash: prev };
    }

    private async defaultFund(churchId: string) {
        return this.defaultFundIdWith(pool, churchId);
    }

    async issues(churchId: string) {
        const { rows } = await pool.query(`SELECT source_type, source_id, reason, created_at FROM ledger_posting_issues WHERE church_id = $1 ORDER BY created_at DESC LIMIT 200`, [churchId]);
        return rows;
    }

    private async postPendingQuietly(churchId: string) {
        try {
            const s = await this.getSettings(churchId);
            if (s.autoPost) await this.postPending(churchId);
        } catch (error: any) {
            logger.warn(`Ledger: pre-report posting failed for ${churchId}: ${error.message}`);
        }
    }

    // ------------------------------------------------------------------
    // CSV
    // ------------------------------------------------------------------
    toCsv(headers: string[], rows: any[][]): string {
        const esc = (v: any) => {
            const s = v === null || v === undefined ? '' : String(v);
            // Neutralise spreadsheet formulas (CSV injection)
            const safe = /^[=+\-@\t\r]/.test(s) && !/^-?\d+(\.\d+)?$/.test(s) ? `'${s}` : s;
            return /[",\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
        };
        return [headers.map(esc).join(','), ...rows.map((r) => r.map(esc).join(','))].join('\n');
    }

    // ------------------------------------------------------------------
    // Leaving Zoho Books: import chart of accounts and journals
    // ------------------------------------------------------------------
    async importFromZohoBooks(churchId: string, organizationId: string, opts: { from?: string; userId?: string } = {}) {
        if (!zohoOAuthConfigured()) throw new AppError('Zoho is not connected', 400);
        if (!organizationId) throw new AppError('Choose the Zoho Books organisation to import from', 400);
        await this.ensureSetup(churchId);
        const books = (path: string) => `${zohoDomains().apis}/books/v3${path}`;
        const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const typeMap = (t: string): AccountType => {
            const x = String(t || '').toLowerCase();
            if (['income', 'other_income'].includes(x)) return 'income';
            if (['expense', 'cost_of_goods_sold', 'other_expense'].includes(x)) return 'expense';
            if (['equity'].includes(x)) return 'equity';
            if (['other_current_liability', 'credit_card', 'long_term_liability', 'accounts_payable', 'other_liability', 'output_tax', 'loans_and_borrowing', 'customer_deposits'].includes(x)) return 'liability';
            return 'asset';
        };

        // 1) Chart of accounts
        const accountMap = new Map<string, string>(); // zoho id → ledger id
        const known = await pool.query(
            `SELECT entity_id, external_id FROM integration_sync_map WHERE church_id = $1 AND entity_type = 'ledger_account' AND provider = 'zoho_books'`,
            [churchId]
        );
        for (const k of known.rows) if (k.external_id) accountMap.set(k.external_id, k.entity_id);
        let accountsCreated = 0;
        let page = 1;
        for (;;) {
            const data = await zohoRequest<any>('GET', books('/chartofaccounts'), { query: { organization_id: organizationId, page, per_page: 200 } });
            for (const z of data?.chartofaccounts || []) {
                if (accountMap.has(String(z.account_id))) continue;
                const type = typeMap(z.account_type);
                const byName = await pool.query(`SELECT id FROM ledger_accounts WHERE church_id = $1 AND LOWER(name) = LOWER($2) AND type = $3 LIMIT 1`, [churchId, z.account_name, type]);
                let id = byName.rows[0]?.id;
                if (!id) {
                    const wanted = String(z.account_code || '').trim() || String(type === 'asset' ? 1500 : type === 'liability' ? 2500 : type === 'equity' ? 3500 : type === 'income' ? 4500 : 6000);
                    const code = await this.freeCode(churchId, /^[A-Za-z0-9.-]{1,20}$/.test(wanted) ? wanted : '9000');
                    const created = await pool.query(
                        `INSERT INTO ledger_accounts (church_id, code, name, type, subtype, description, is_active) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING id`,
                        [churchId, code, String(z.account_name).slice(0, 150), type, String(z.account_type || '').slice(0, 40) || null, z.description || 'Imported from Zoho Books', z.is_active !== false]
                    );
                    id = created.rows[0].id;
                    accountsCreated++;
                }
                accountMap.set(String(z.account_id), id);
                await pool.query(
                    `INSERT INTO integration_sync_map (church_id, entity_type, entity_id, provider, external_id) VALUES ($1,'ledger_account',$2,'zoho_books',$3)
                     ON CONFLICT (entity_type, entity_id, provider) DO UPDATE SET external_id = EXCLUDED.external_id, synced_at = NOW()`,
                    [churchId, id, String(z.account_id)]
                );
            }
            if (!data?.page_context?.has_more_page) break;
            page++;
            await sleep(700);
        }

        // 2) Manual journals not created by this app (ours carry CP- references and are already in the ledger)
        let journalsImported = 0;
        let skipped = 0;
        const errors: string[] = [];
        page = 1;
        for (;;) {
            const list = await zohoRequest<any>('GET', books('/journals'), { query: { organization_id: organizationId, page, per_page: 200, ...(opts.from ? { date_start: opts.from } : {}) } });
            for (const j of list?.journals || []) {
                if (/^CP-/i.test(String(j.reference_number || ''))) { skipped++; continue; }
                const exists = await pool.query(`SELECT 1 FROM journal_entries WHERE church_id = $1 AND source_type = 'zoho_books_import' AND source_id = $2`, [churchId, `journal:${j.journal_id}`]);
                if (exists.rowCount) { skipped++; continue; }
                try {
                    await sleep(700);
                    const detail = await zohoRequest<any>('GET', books(`/journals/${j.journal_id}`), { query: { organization_id: organizationId } });
                    const jd = detail?.journal;
                    const lines: JournalLineInput[] = (jd?.line_items || []).map((li: any) => {
                        const accountId = accountMap.get(String(li.account_id));
                        if (!accountId) throw new Error(`Unknown Zoho account ${li.account_id}`);
                        const amount = Number(li.amount || 0);
                        return { accountId, debit: li.debit_or_credit === 'debit' ? amount : 0, credit: li.debit_or_credit === 'credit' ? amount : 0, description: li.description };
                    });
                    await this.post({ churchId, date: toDate(jd.journal_date), memo: `Zoho Books journal ${jd.entry_number || ''} ${jd.notes || ''}`.trim(), reference: jd.reference_number || undefined, sourceType: 'zoho_books_import', sourceId: `journal:${j.journal_id}`, lines, userId: opts.userId, ignoreLock: true });
                    journalsImported++;
                } catch (error: any) {
                    errors.push(`Journal ${j.entry_number || j.journal_id}: ${error.message}`);
                }
            }
            if (!list?.page_context?.has_more_page) break;
            page++;
        }

        // 3) Expenses recorded directly in Books
        let expensesImported = 0;
        page = 1;
        for (;;) {
            const list = await zohoRequest<any>('GET', books('/expenses'), { query: { organization_id: organizationId, page, per_page: 200, ...(opts.from ? { date_start: opts.from } : {}) } });
            for (const x of list?.expenses || []) {
                if (/^CP-/i.test(String(x.reference_number || ''))) { skipped++; continue; }
                const exists = await pool.query(`SELECT 1 FROM journal_entries WHERE church_id = $1 AND source_type = 'zoho_books_import' AND source_id = $2`, [churchId, `expense:${x.expense_id}`]);
                if (exists.rowCount) { skipped++; continue; }
                try {
                    const expenseAcc = accountMap.get(String(x.account_id));
                    const paidAcc = accountMap.get(String(x.paid_through_account_id));
                    if (!expenseAcc || !paidAcc) throw new Error('accounts not found in the imported chart');
                    const amount = Number(x.total || x.amount || 0);
                    await this.post({ churchId, date: toDate(x.date), memo: `Zoho Books expense ${x.description || x.account_name || ''}`.trim(), reference: x.reference_number || undefined, sourceType: 'zoho_books_import', sourceId: `expense:${x.expense_id}`, lines: [{ accountId: expenseAcc, debit: amount }, { accountId: paidAcc, credit: amount }], userId: opts.userId, ignoreLock: true });
                    expensesImported++;
                } catch (error: any) {
                    errors.push(`Expense ${x.expense_id}: ${error.message}`);
                }
            }
            if (!list?.page_context?.has_more_page) break;
            page++;
            await sleep(700);
        }

        logger.info(`Zoho Books import for ${churchId}: ${accountsCreated} accounts, ${journalsImported} journals, ${expensesImported} expenses`);
        return { accountsCreated, accountsMapped: accountMap.size, journalsImported, expensesImported, skipped, errors: errors.slice(0, 50) };
    }
}

export const ledger = new LedgerService();
