// src/database/migrations/005_ledger_payments_resilience.ts
//
// Idempotent, additive migration (safe to re-run on every boot):
//   • Native double-entry accounting (replaces the dependency on Zoho Books)
//   • Online giving with Paystack split payments (church subaccounts)
//   • Platform subscriptions and a platform revenue ledger (your cut)
//   • Provider health / subscription renewals (automatic fallback)
//   • Backup destinations and file storage independent of Zoho

export const MIGRATION_005_NAME = '005_ledger_payments_resilience';

export const MIGRATION_005_SQL = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ===========================================================================
-- 1. NATIVE ACCOUNTING (double entry)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS ledger_funds (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    description TEXT,
    is_restricted BOOLEAN NOT NULL DEFAULT false,
    is_default BOOLEAN NOT NULL DEFAULT false,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, name)
);

CREATE TABLE IF NOT EXISTS ledger_accounts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    code VARCHAR(20) NOT NULL,
    name VARCHAR(150) NOT NULL,
    type VARCHAR(20) NOT NULL CHECK (type IN ('asset', 'liability', 'equity', 'income', 'expense')),
    subtype VARCHAR(40),
    description TEXT,
    parent_id UUID REFERENCES ledger_accounts(id) ON DELETE SET NULL,
    -- Link to the existing money account (bank / cash / digital) in "accounts"
    money_account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
    -- System accounts are created automatically and cannot be deleted
    system_key VARCHAR(60),
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, code)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_accounts_system ON ledger_accounts(church_id, system_key) WHERE system_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_ledger_accounts_money ON ledger_accounts(church_id, money_account_id) WHERE money_account_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS ledger_settings (
    church_id UUID PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
    -- Nothing dated on/before this day can be posted, edited or reversed
    lock_date DATE,
    fiscal_year_start_month INTEGER NOT NULL DEFAULT 1 CHECK (fiscal_year_start_month BETWEEN 1 AND 12),
    -- Only post finance records dated on/after this day (avoids re-posting history you already entered as opening balances)
    post_from DATE,
    auto_post BOOLEAN NOT NULL DEFAULT true,
    updated_by UUID,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS journal_entries (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    entry_number INTEGER NOT NULL,
    entry_date DATE NOT NULL,
    memo TEXT,
    reference VARCHAR(120),
    source_type VARCHAR(40) NOT NULL DEFAULT 'manual',
    source_id VARCHAR(120),
    -- Fingerprint of the source record when posted (detects later edits)
    source_fingerprint VARCHAR(64),
    status VARCHAR(20) NOT NULL DEFAULT 'posted' CHECK (status IN ('posted', 'reversed')),
    reversal_of UUID REFERENCES journal_entries(id),
    reversed_by UUID REFERENCES journal_entries(id),
    total DECIMAL(15, 2) NOT NULL DEFAULT 0,
    -- Tamper evidence: hash of this entry chained to the previous entry's hash
    prev_hash VARCHAR(64),
    hash VARCHAR(64),
    created_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, entry_number)
);
CREATE INDEX IF NOT EXISTS idx_journal_entries_church_date ON journal_entries(church_id, entry_date);
CREATE UNIQUE INDEX IF NOT EXISTS uq_journal_entries_source
    ON journal_entries(church_id, source_type, source_id) WHERE source_id IS NOT NULL AND status = 'posted' AND reversal_of IS NULL;

CREATE TABLE IF NOT EXISTS journal_lines (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    entry_id UUID NOT NULL REFERENCES journal_entries(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    account_id UUID NOT NULL REFERENCES ledger_accounts(id),
    fund_id UUID REFERENCES ledger_funds(id),
    debit DECIMAL(15, 2) NOT NULL DEFAULT 0 CHECK (debit >= 0),
    credit DECIMAL(15, 2) NOT NULL DEFAULT 0 CHECK (credit >= 0),
    description TEXT,
    line_order INTEGER NOT NULL DEFAULT 0,
    CHECK (NOT (debit > 0 AND credit > 0)),
    CHECK (debit > 0 OR credit > 0)
);
CREATE INDEX IF NOT EXISTS idx_journal_lines_account ON journal_lines(account_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_entry ON journal_lines(entry_id);
CREATE INDEX IF NOT EXISTS idx_journal_lines_church ON journal_lines(church_id, account_id);

-- Posted entries are immutable: corrections are made with reversing entries.
CREATE OR REPLACE FUNCTION protect_journal_lines() RETURNS TRIGGER AS $fn$
BEGIN
    RAISE EXCEPTION 'journal lines are immutable; post a reversing entry instead';
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_protect_journal_lines ON journal_lines;
CREATE TRIGGER trg_protect_journal_lines BEFORE UPDATE OR DELETE ON journal_lines
    FOR EACH ROW WHEN (current_setting('app.allow_ledger_purge', true) IS DISTINCT FROM 'on')
    EXECUTE FUNCTION protect_journal_lines();

CREATE OR REPLACE FUNCTION protect_journal_entries() RETURNS TRIGGER AS $fn$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'journal entries cannot be deleted; post a reversing entry instead';
    END IF;
    -- Only the status/reversed_by bookkeeping may change
    IF NEW.entry_date <> OLD.entry_date OR NEW.church_id <> OLD.church_id OR NEW.total <> OLD.total
       OR NEW.entry_number <> OLD.entry_number OR COALESCE(NEW.hash, '') <> COALESCE(OLD.hash, '') THEN
        RAISE EXCEPTION 'journal entries are immutable';
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_protect_journal_entries ON journal_entries;
CREATE TRIGGER trg_protect_journal_entries BEFORE UPDATE OR DELETE ON journal_entries
    FOR EACH ROW WHEN (current_setting('app.allow_ledger_purge', true) IS DISTINCT FROM 'on')
    EXECUTE FUNCTION protect_journal_entries();

-- Every entry must balance (checked at COMMIT so lines can be inserted one by one)
CREATE OR REPLACE FUNCTION check_journal_balanced() RETURNS TRIGGER AS $fn$
DECLARE d NUMERIC; c NUMERIC; n INTEGER;
BEGIN
    SELECT COALESCE(SUM(debit), 0), COALESCE(SUM(credit), 0), COUNT(*) INTO d, c, n
      FROM journal_lines WHERE entry_id = NEW.entry_id;
    IF n < 2 THEN
        RAISE EXCEPTION 'journal entry % needs at least two lines', NEW.entry_id;
    END IF;
    IF d <> c THEN
        RAISE EXCEPTION 'journal entry % does not balance (debits %, credits %)', NEW.entry_id, d, c;
    END IF;
    RETURN NULL;
END;
$fn$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS trg_check_journal_balanced ON journal_lines;
CREATE CONSTRAINT TRIGGER trg_check_journal_balanced AFTER INSERT ON journal_lines
    DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION check_journal_balanced();

-- Records the ledger could not post (e.g. a "transfer" with no destination)
CREATE TABLE IF NOT EXISTS ledger_posting_issues (
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    source_type VARCHAR(40) NOT NULL,
    source_id VARCHAR(120) NOT NULL,
    reason TEXT NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (church_id, source_type, source_id)
);

-- ===========================================================================
-- 2. ONLINE GIVING (Paystack split payments into the church's own bank)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS church_payout_accounts (
    church_id UUID PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
    bank_code VARCHAR(20) NOT NULL,
    bank_name VARCHAR(120),
    account_number_last4 VARCHAR(4) NOT NULL,
    account_name VARCHAR(200) NOT NULL,
    subaccount_code VARCHAR(60) NOT NULL,
    -- Bank/cash account in the church's books that receives the settlements
    money_account_id UUID REFERENCES accounts(id) ON DELETE SET NULL,
    giving_enabled BOOLEAN NOT NULL DEFAULT true,
    donor_covers_fees_default BOOLEAN NOT NULL DEFAULT true,
    purposes JSONB NOT NULL DEFAULT '["tithe","offering","donation"]'::jsonb,
    thank_you_message TEXT,
    created_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS giving_payments (
    reference VARCHAR(120) PRIMARY KEY,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    purpose VARCHAR(40) NOT NULL,
    fund_id UUID REFERENCES ledger_funds(id) ON DELETE SET NULL,
    event_id UUID,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    donor_name VARCHAR(200),
    donor_email VARCHAR(255) NOT NULL,
    donor_phone VARCHAR(40),
    note TEXT,
    is_anonymous BOOLEAN NOT NULL DEFAULT false,
    -- Money (NGN)
    gift_amount DECIMAL(15, 2) NOT NULL,        -- what the giver wants the church to get (before fees)
    amount DECIMAL(15, 2) NOT NULL,             -- total charged
    platform_fee DECIMAL(15, 2) NOT NULL DEFAULT 0,
    paystack_fee DECIMAL(15, 2),
    church_net DECIMAL(15, 2),
    donor_covered_fees BOOLEAN NOT NULL DEFAULT false,
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    subaccount_code VARCHAR(60) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'success', 'failed', 'abandoned')),
    transaction_id UUID,
    channel VARCHAR(30),
    paid_at TIMESTAMP,
    receipt_sent_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_giving_payments_church ON giving_payments(church_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_giving_payments_status ON giving_payments(status, created_at);

-- ===========================================================================
-- 3. PLATFORM SUBSCRIPTIONS AND REVENUE (your cut from every payment)
-- ===========================================================================
ALTER TABLE churches ADD COLUMN IF NOT EXISTS subscription_expires_at TIMESTAMP;

CREATE TABLE IF NOT EXISTS subscription_payments (
    reference VARCHAR(120) PRIMARY KEY,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID,
    plan VARCHAR(40) NOT NULL,
    months INTEGER NOT NULL CHECK (months BETWEEN 1 AND 36),
    amount DECIMAL(15, 2) NOT NULL,
    paystack_fee DECIMAL(15, 2),
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    status VARCHAR(20) NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'success', 'failed', 'abandoned')),
    period_start TIMESTAMP,
    period_end TIMESTAMP,
    processed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_subscription_payments_church ON subscription_payments(church_id, created_at DESC);

-- One row per payment that earned the platform money
CREATE TABLE IF NOT EXISTS platform_revenue (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    stream VARCHAR(30) NOT NULL CHECK (stream IN ('unit_margin', 'giving_commission', 'subscription', 'other')),
    reference VARCHAR(120) NOT NULL,
    church_id UUID REFERENCES churches(id) ON DELETE SET NULL,
    gross_amount DECIMAL(15, 2) NOT NULL,      -- what the payer paid
    revenue_amount DECIMAL(15, 2) NOT NULL,    -- what the platform keeps before Paystack fees
    paystack_fee DECIMAL(15, 2) NOT NULL DEFAULT 0, -- fee borne by the platform on this payment
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    description TEXT,
    occurred_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (stream, reference)
);
CREATE INDEX IF NOT EXISTS idx_platform_revenue_time ON platform_revenue(occurred_at);

-- Backfill margins from unit purchases made before this migration
INSERT INTO platform_revenue (stream, reference, church_id, gross_amount, revenue_amount, paystack_fee, currency, description, occurred_at)
SELECT 'unit_margin', p.reference, p.church_id, p.amount,
       p.amount - p.provider_cost,
       COALESCE(p.paystack_fee, 0),
       COALESCE(p.currency, 'NGN'),
       p.units || ' ' || UPPER(p.channel) || ' units',
       COALESCE(p.processed_at, p.updated_at, p.created_at)
  FROM payment_intents p
 WHERE p.status = 'success'
ON CONFLICT (stream, reference) DO NOTHING;

-- ===========================================================================
-- 4. PROVIDER HEALTH AND SUBSCRIPTION RENEWALS
-- ===========================================================================
CREATE TABLE IF NOT EXISTS provider_status (
    provider VARCHAR(40) PRIMARY KEY,
    -- 'auto' = use when configured and healthy; 'disabled' = never use (e.g. not renewed)
    mode VARCHAR(20) NOT NULL DEFAULT 'auto' CHECK (mode IN ('auto', 'disabled')),
    renews_at DATE,
    plan_note TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    suspended_until TIMESTAMP,
    last_error TEXT,
    last_error_at TIMESTAMP,
    last_success_at TIMESTAMP,
    last_alert_at TIMESTAMP,
    updated_by UUID,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS provider_events (
    id BIGSERIAL PRIMARY KEY,
    provider VARCHAR(40) NOT NULL,
    event VARCHAR(30) NOT NULL,   -- failure, suspended, recovered, failover, renewal_reminder, mode_changed
    detail TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_provider_events_time ON provider_events(provider, created_at DESC);

-- ===========================================================================
-- 5. BACKUPS AND FILE STORAGE (not tied to Zoho)
-- ===========================================================================
ALTER TABLE backup_runs ALTER COLUMN church_id DROP NOT NULL;
ALTER TABLE backup_runs ADD COLUMN IF NOT EXISTS scope VARCHAR(20) DEFAULT 'church';
ALTER TABLE backup_runs ADD COLUMN IF NOT EXISTS destinations JSONB DEFAULT '[]'::jsonb;

ALTER TABLE church_documents ADD COLUMN IF NOT EXISTS storage_driver VARCHAR(20);
ALTER TABLE church_documents ADD COLUMN IF NOT EXISTS storage_key TEXT;
ALTER TABLE church_documents ADD COLUMN IF NOT EXISTS sha256 VARCHAR(64);
ALTER TABLE church_documents ADD COLUMN IF NOT EXISTS mirrored_to JSONB DEFAULT '[]'::jsonb;

-- ===========================================================================
-- 6. EMAIL SUPPRESSIONS (unsubscribes from people who are not members)
-- ===========================================================================
CREATE TABLE IF NOT EXISTS email_suppressions (
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    email VARCHAR(255) NOT NULL,
    reason VARCHAR(40) NOT NULL DEFAULT 'unsubscribe_link',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (church_id, email)
);
`;
