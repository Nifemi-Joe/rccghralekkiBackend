// src/routes/ledger.routes.ts
// Native accounting API, mounted at /financials/ledger (financials module).
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { strictRateLimiter } from '@middleware/rateLimiter';
import { withApproval } from '@services/ApprovalService';
import { ledger, AccountType } from '@services/LedgerService';
import { zohoBooks } from '@services/ZohoBooksService';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';

const router = Router();
router.use(authenticate);

const church = (req: Request) => (req.user as any).churchId as string;
const userId = (req: Request) => (req.user as any).id as string;
const str = (v: any) => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
const yearStart = () => `${new Date().getFullYear()}-01-01`;
const today = () => new Date().toISOString().slice(0, 10);

const sendCsv = (res: Response, name: string, csv: string) => {
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${name}"`);
    res.send(`﻿${csv}`);
};

// ---------------- Settings ----------------
router.get('/settings', catchAsync(async (req, res) => {
    successResponse(res, await ledger.getSettings(church(req)));
}));

router.put('/settings', requirePermission('financials', 'approve'), catchAsync(async (req, res) => {
    successResponse(res, await ledger.saveSettings(church(req), req.body || {}, userId(req)), 'Accounting settings saved');
}));

// ---------------- Posting ----------------
router.post('/post-pending', strictRateLimiter, catchAsync(async (req, res) => {
    successResponse(res, await ledger.postPending(church(req), 2000), 'Books updated');
}));

router.get('/issues', catchAsync(async (req, res) => {
    successResponse(res, await ledger.issues(church(req)));
}));

router.get('/integrity', catchAsync(async (req, res) => {
    successResponse(res, await ledger.verifyIntegrity(church(req)));
}));

// ---------------- Chart of accounts ----------------
router.get('/accounts', catchAsync(async (req, res) => {
    successResponse(res, await ledger.listAccounts(church(req), { includeArchived: req.query.includeArchived === 'true', asOf: str(req.query.asOf) }));
}));

router.post('/accounts', catchAsync(async (req, res) => {
    const b = req.body || {};
    successResponse(res, await ledger.createAccount(church(req), { code: b.code, name: b.name, type: b.type as AccountType, subtype: b.subtype, description: b.description, parentId: b.parentId }), 'Account created', 201);
}));

router.put('/accounts/:id', catchAsync(async (req, res) => {
    successResponse(res, await ledger.updateAccount(church(req), req.params.id, req.body || {}), 'Account updated');
}));

router.delete('/accounts/:id', catchAsync(async (req, res) => {
    successResponse(res, await ledger.deleteAccount(church(req), req.params.id), 'Account deleted');
}));

// ---------------- Funds ----------------
router.get('/funds', catchAsync(async (req, res) => {
    successResponse(res, await ledger.listFunds(church(req)));
}));

router.post('/funds', catchAsync(async (req, res) => {
    successResponse(res, await ledger.saveFund(church(req), req.body || {}), 'Fund saved', 201);
}));

router.put('/funds/:id', catchAsync(async (req, res) => {
    successResponse(res, await ledger.saveFund(church(req), { ...(req.body || {}), id: req.params.id }), 'Fund saved');
}));

// ---------------- Journals ----------------
router.get('/journals', catchAsync(async (req, res) => {
    successResponse(res, await ledger.listJournals(church(req), {
        from: str(req.query.from), to: str(req.query.to), accountId: str(req.query.accountId), sourceType: str(req.query.sourceType),
        search: str(req.query.search), page: Number(req.query.page) || 1, limit: Number(req.query.limit) || 50,
    }));
}));

router.get('/journals/export', catchAsync(async (req, res) => {
    const data = await ledger.listJournals(church(req), { from: str(req.query.from), to: str(req.query.to), limit: 200, page: 1 });
    const rows: any[][] = [];
    let page = 1;
    let current = data;
    for (;;) {
        for (const j of current.items) {
            const detail = await ledger.getJournal(church(req), j.id);
            for (const l of detail.lines) rows.push([j.entry_number, j.entry_date, j.memo, j.reference, j.source_type, j.status, l.code, l.account_name, l.fund_name, l.debit || '', l.credit || '', l.description]);
        }
        if (page >= current.totalPages) break;
        page++;
        current = await ledger.listJournals(church(req), { from: str(req.query.from), to: str(req.query.to), limit: 200, page });
    }
    sendCsv(res, `journals-${today()}.csv`, ledger.toCsv(['Entry', 'Date', 'Memo', 'Reference', 'Source', 'Status', 'Account code', 'Account', 'Fund', 'Debit', 'Credit', 'Line description'], rows));
}));

router.get('/journals/:id', catchAsync(async (req, res) => {
    successResponse(res, await ledger.getJournal(church(req), req.params.id));
}));

/** Reject obviously invalid journals before they reach an approver. */
const validateJournal = (req: Request, _res: Response, next: (e?: any) => void) => {
    const lines = Array.isArray(req.body?.lines) ? req.body.lines : [];
    const k = (n: any) => Math.round(Number(n || 0) * 100);
    const used = lines.filter((l: any) => k(l?.debit) > 0 || k(l?.credit) > 0);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(String(req.body?.date || ''))) return next(new AppError('Journal date must be YYYY-MM-DD', 400));
    if (!str(req.body?.memo)) return next(new AppError('Add a memo explaining the journal', 400));
    if (used.length < 2) return next(new AppError('A journal needs at least two lines with amounts', 400));
    if (used.some((l: any) => !l?.accountId || k(l.debit) < 0 || k(l.credit) < 0 || (k(l.debit) > 0 && k(l.credit) > 0))) return next(new AppError('Each line needs an account and either a debit or a credit', 400));
    const d = used.reduce((a: number, l: any) => a + k(l.debit), 0);
    const c = used.reduce((a: number, l: any) => a + k(l.credit), 0);
    if (d !== c) return next(new AppError(`Debits (${d / 100}) must equal credits (${c / 100})`, 400));
    next();
};

// Manual journals and reversals change the books: maker-checker applies
router.post('/journals', validateJournal, withApproval({
    key: 'financials.journal.create',
    module: 'financials',
    label: 'Post manual journal',
    description: 'Manual double-entry journal in the church books',
    defaultEnabled: true,
    summarize: (req) => `Manual journal: ${req.body?.memo || ''} (${(req.body?.lines || []).length} lines)`,
    amount: (req) => (req.body?.lines || []).reduce((a: number, l: any) => a + Number(l?.debit || 0), 0),
}, catchAsync(async (req, res) => {
    const entry = await ledger.createManualJournal(church(req), { date: req.body?.date, memo: req.body?.memo, reference: req.body?.reference, lines: req.body?.lines || [] }, userId(req));
    successResponse(res, entry, 'Journal posted', 201);
})));

router.post('/journals/:id/reverse', withApproval({
    key: 'financials.journal.reverse',
    module: 'financials',
    label: 'Reverse journal',
    description: 'Post a reversing entry for a journal',
    defaultEnabled: true,
    summarize: (req) => `Reverse journal ${req.params?.id}: ${req.body?.reason || ''}`,
}, catchAsync(async (req, res) => {
    if (!str(req.body?.reason)) throw new AppError('Give a reason for the reversal', 400);
    const entry = await ledger.reverse(church(req), req.params.id, { date: str(req.body?.date), reason: req.body.reason, userId: userId(req) });
    successResponse(res, entry, 'Journal reversed', 201);
})));

router.post('/opening-balances', withApproval({
    key: 'financials.opening_balances.set',
    module: 'financials',
    label: 'Set opening balances',
    description: 'Opening balances for the church books',
    defaultEnabled: true,
    summarize: (req) => `Opening balances as of ${req.body?.date} (${(req.body?.balances || []).length} accounts)`,
}, catchAsync(async (req, res) => {
    successResponse(res, await ledger.setOpeningBalances(church(req), { date: req.body?.date, balances: req.body?.balances || [] }, userId(req)), 'Opening balances saved', 201);
})));

// ---------------- Reports ----------------
router.get('/reports/trial-balance', catchAsync(async (req, res) => {
    const data = await ledger.trialBalance(church(req), str(req.query.asOf), str(req.query.fundId));
    if (req.query.format === 'csv') {
        return sendCsv(res, `trial-balance-${data.asOf}.csv`, ledger.toCsv(['Code', 'Account', 'Type', 'Debit', 'Credit'], [...data.lines.map((l) => [l.code, l.name, l.type, l.debit || '', l.credit || '']), ['', 'Total', '', data.totalDebit, data.totalCredit]]));
    }
    successResponse(res, data);
}));

router.get('/reports/income-statement', catchAsync(async (req, res) => {
    const data = await ledger.incomeStatement(church(req), str(req.query.from) || yearStart(), str(req.query.to) || today(), str(req.query.fundId));
    if (req.query.format === 'csv') {
        const rows: any[][] = [['', 'INCOME', ''], ...data.income.map((r) => [r.code, r.name, r.amount]), ['', 'Total income', data.totalIncome], ['', 'EXPENSES', ''], ...data.expenses.map((r) => [r.code, r.name, r.amount]), ['', 'Total expenses', data.totalExpenses], ['', 'Surplus (deficit)', data.surplus]];
        return sendCsv(res, `income-statement-${data.from}-to-${data.to}.csv`, ledger.toCsv(['Code', 'Account', 'Amount'], rows));
    }
    successResponse(res, data);
}));

router.get('/reports/balance-sheet', catchAsync(async (req, res) => {
    const data = await ledger.balanceSheet(church(req), str(req.query.asOf), str(req.query.fundId));
    if (req.query.format === 'csv') {
        const block = (title: string, items: any[], total: number) => [['', title, ''], ...items.map((r) => [r.code, r.name, r.amount]), ['', `Total ${title.toLowerCase()}`, total]];
        const rows = [...block('ASSETS', data.assets, data.totalAssets), ...block('LIABILITIES', data.liabilities, data.totalLiabilities), ...block('EQUITY', data.equity, data.totalEquity)];
        return sendCsv(res, `balance-sheet-${data.asOf}.csv`, ledger.toCsv(['Code', 'Account', 'Amount'], rows));
    }
    successResponse(res, data);
}));

router.get('/reports/general-ledger/:accountId', catchAsync(async (req, res) => {
    const data = await ledger.generalLedger(church(req), req.params.accountId, str(req.query.from) || yearStart(), str(req.query.to) || today());
    if (req.query.format === 'csv') {
        const rows = [['', '', 'Opening balance', '', '', '', data.openingBalance], ...data.lines.map((l) => [l.entry_date, l.entry_number, l.memo, l.reference, l.debit || '', l.credit || '', l.balance])];
        return sendCsv(res, `ledger-${data.account.code}-${data.from}-to-${data.to}.csv`, ledger.toCsv(['Date', 'Entry', 'Memo', 'Reference', 'Debit', 'Credit', 'Balance'], rows));
    }
    successResponse(res, data);
}));

// ---------------- Leaving Zoho Books ----------------
router.post('/import/zoho-books', strictRateLimiter, requirePermission('financials', 'approve'), catchAsync(async (req, res) => {
    const settings = await zohoBooks.getSettings(church(req));
    const orgId = str(req.body?.organizationId) || settings.organizationId;
    if (!orgId) throw new AppError('Choose the Zoho Books organisation first', 400);
    // Can take a few minutes on large books
    req.setTimeout?.(15 * 60 * 1000);
    successResponse(res, await ledger.importFromZohoBooks(church(req), orgId, { from: str(req.body?.from), userId: userId(req) }), 'Zoho Books import finished');
}));

export default router;
