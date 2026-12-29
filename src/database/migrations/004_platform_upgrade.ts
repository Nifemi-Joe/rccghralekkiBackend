// src/database/migrations/004_platform_upgrade.ts
//
// Idempotent upgrade migration. Every statement uses IF NOT EXISTS / IF EXISTS so
// it is safe to run repeatedly against the live database. It only ADDS tables,
// columns, indexes and triggers — it never drops or rewrites existing data.

export const MIGRATION_004_NAME = '004_platform_upgrade';

export const MIGRATION_004_SQL = `
CREATE EXTENSION IF NOT EXISTS "uuid-ossp";

-- ---------------------------------------------------------------------------
-- Core tables that older environments may be missing (no-op where they exist)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS audit_logs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID,
    user_id UUID,
    user_email VARCHAR(255),
    user_name VARCHAR(255),
    action VARCHAR(50) NOT NULL,
    action_type VARCHAR(50) NOT NULL,
    description TEXT,
    entity_type VARCHAR(100),
    entity_id VARCHAR(100),
    entity_name VARCHAR(255),
    old_values JSONB,
    new_values JSONB,
    changes JSONB,
    ip_address VARCHAR(64),
    user_agent TEXT,
    request_method VARCHAR(10),
    request_path TEXT,
    metadata JSONB,
    status VARCHAR(20) DEFAULT 'success',
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS notifications (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID,
    user_id UUID,
    type VARCHAR(80) NOT NULL,
    title VARCHAR(255) NOT NULL,
    message TEXT,
    action_type VARCHAR(50),
    action_url TEXT,
    entity_type VARCHAR(80),
    entity_id VARCHAR(100),
    data JSONB DEFAULT '{}'::jsonb,
    actor_id UUID,
    actor_name VARCHAR(255),
    is_read BOOLEAN DEFAULT false,
    read_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID UNIQUE REFERENCES churches(id) ON DELETE CASCADE,
    sms_balance INTEGER DEFAULT 0,
    email_balance INTEGER DEFAULT 0,
    whatsapp_balance INTEGER DEFAULT 0,
    voice_balance INTEGER DEFAULT 0,
    currency VARCHAR(3) DEFAULT 'NGN',
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS wallet_transactions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID REFERENCES churches(id) ON DELETE CASCADE,
    type VARCHAR(20) NOT NULL,
    channel VARCHAR(20) NOT NULL,
    units INTEGER NOT NULL,
    amount DECIMAL(15, 2),
    balance_before INTEGER,
    balance_after INTEGER,
    reference VARCHAR(150),
    description TEXT,
    payment_method VARCHAR(50),
    payment_reference VARCHAR(150),
    status VARCHAR(20) DEFAULT 'completed',
    metadata JSONB,
    created_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- Column additions on existing tables
-- ---------------------------------------------------------------------------
ALTER TABLE members ADD COLUMN IF NOT EXISTS is_worker BOOLEAN DEFAULT false;
ALTER TABLE members ADD COLUMN IF NOT EXISTS worker_since DATE;
ALTER TABLE members ADD COLUMN IF NOT EXISTS sms_opt_in BOOLEAN DEFAULT true;
ALTER TABLE members ADD COLUMN IF NOT EXISTS email_opt_in BOOLEAN DEFAULT true;
ALTER TABLE members ADD COLUMN IF NOT EXISTS whatsapp_opt_in BOOLEAN DEFAULT true;
ALTER TABLE members ADD COLUMN IF NOT EXISTS anonymized_at TIMESTAMP;

ALTER TABLE users ADD COLUMN IF NOT EXISTS member_id UUID;
ALTER TABLE users ADD COLUMN IF NOT EXISTS failed_login_attempts INTEGER DEFAULT 0;
ALTER TABLE users ADD COLUMN IF NOT EXISTS locked_until TIMESTAMP;
ALTER TABLE users ADD COLUMN IF NOT EXISTS password_changed_at TIMESTAMP;

ALTER TABLE event_instances ADD COLUMN IF NOT EXISTS service_factors JSONB DEFAULT '{}'::jsonb;
ALTER TABLE events ADD COLUMN IF NOT EXISTS track_absence BOOLEAN DEFAULT true;
ALTER TABLE events ADD COLUMN IF NOT EXISTS absence_threshold INTEGER DEFAULT 3;

ALTER TABLE churches ADD COLUMN IF NOT EXISTS settings JSONB DEFAULT '{}'::jsonb;

ALTER TABLE IF EXISTS first_timers ADD COLUMN IF NOT EXISTS next_checkup_at TIMESTAMP;
ALTER TABLE IF EXISTS first_timers ADD COLUMN IF NOT EXISTS last_reminder_at TIMESTAMP;

ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS module VARCHAR(50);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS approval_request_id UUID;

-- ---------------------------------------------------------------------------
-- Access control: module permissions per role, group (department) or user
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS module_permissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    subject_type VARCHAR(10) NOT NULL CHECK (subject_type IN ('role', 'group', 'user')),
    subject_id VARCHAR(100) NOT NULL,
    module VARCHAR(50) NOT NULL,
    can_view BOOLEAN DEFAULT false,
    can_create BOOLEAN DEFAULT false,
    can_edit BOOLEAN DEFAULT false,
    can_delete BOOLEAN DEFAULT false,
    can_approve BOOLEAN DEFAULT false,
    can_export BOOLEAN DEFAULT false,
    updated_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, subject_type, subject_id, module)
);
CREATE INDEX IF NOT EXISTS idx_module_permissions_church ON module_permissions(church_id);

-- ---------------------------------------------------------------------------
-- Maker / checker
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS approval_policies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    action_key VARCHAR(100) NOT NULL,
    enabled BOOLEAN DEFAULT true,
    threshold_amount DECIMAL(15, 2),
    exempt_roles TEXT[] DEFAULT ARRAY[]::TEXT[],
    updated_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, action_key)
);

CREATE TABLE IF NOT EXISTS approval_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    action_key VARCHAR(100) NOT NULL,
    module VARCHAR(50) NOT NULL,
    summary TEXT NOT NULL,
    amount DECIMAL(15, 2),
    payload JSONB NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled', 'failed')),
    maker_id UUID NOT NULL,
    maker_name VARCHAR(255),
    maker_note TEXT,
    checker_id UUID,
    checker_name VARCHAR(255),
    checker_note TEXT,
    result JSONB,
    error_message TEXT,
    expires_at TIMESTAMP,
    decided_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_approval_requests_church_status ON approval_requests(church_id, status);

-- ---------------------------------------------------------------------------
-- Celebrations automation
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS celebration_settings (
    church_id UUID PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
    auto_birthday_enabled BOOLEAN DEFAULT false,
    auto_anniversary_enabled BOOLEAN DEFAULT false,
    member_channels TEXT[] DEFAULT ARRAY['sms']::TEXT[],
    birthday_sms TEXT,
    birthday_email_subject VARCHAR(255),
    birthday_email_html TEXT,
    birthday_whatsapp TEXT,
    anniversary_sms TEXT,
    anniversary_email_subject VARCHAR(255),
    anniversary_email_html TEXT,
    anniversary_whatsapp TEXT,
    send_hour INTEGER DEFAULT 7 CHECK (send_hour BETWEEN 0 AND 23),
    timezone VARCHAR(60) DEFAULT 'Africa/Lagos',
    digest_enabled BOOLEAN DEFAULT true,
    digest_daily BOOLEAN DEFAULT true,
    digest_weekly BOOLEAN DEFAULT true,
    digest_monthly BOOLEAN DEFAULT true,
    digest_channels TEXT[] DEFAULT ARRAY['email']::TEXT[],
    digest_roles TEXT[] DEFAULT ARRAY['admin', 'pastor']::TEXT[],
    notify_group_leaders BOOLEAN DEFAULT true,
    extra_recipient_user_ids UUID[] DEFAULT ARRAY[]::UUID[],
    updated_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- Generic idempotency log for every automated message / reminder job
CREATE TABLE IF NOT EXISTS automation_log (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL,
    kind VARCHAR(60) NOT NULL,
    entity_id VARCHAR(100) NOT NULL,
    channel VARCHAR(20) NOT NULL DEFAULT 'none',
    recipient VARCHAR(255) NOT NULL DEFAULT '',
    period_key VARCHAR(30) NOT NULL,
    status VARCHAR(20) DEFAULT 'sent',
    error_message TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (church_id, kind, entity_id, channel, recipient, period_key)
);
CREATE INDEX IF NOT EXISTS idx_automation_log_church_kind ON automation_log(church_id, kind, created_at);

-- ---------------------------------------------------------------------------
-- Events: absence notices, updates broadcast, attendance flags
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS event_absence_notices (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    event_instance_id UUID,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    person_name VARCHAR(255),
    person_phone VARCHAR(50),
    person_email VARCHAR(255),
    reason_category VARCHAR(40) NOT NULL DEFAULT 'other',
    reason TEXT,
    notify_targets TEXT[] DEFAULT ARRAY['admin', 'pastor', 'group_leader']::TEXT[],
    status VARCHAR(20) DEFAULT 'new' CHECK (status IN ('new', 'acknowledged', 'followed_up', 'closed')),
    acknowledged_by UUID,
    acknowledged_at TIMESTAMP,
    response_note TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_absence_notices_church ON event_absence_notices(church_id, created_at DESC);

CREATE TABLE IF NOT EXISTS event_updates (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    event_id UUID NOT NULL REFERENCES events(id) ON DELETE CASCADE,
    title VARCHAR(255) NOT NULL,
    body_html TEXT NOT NULL,
    body_text TEXT,
    channels TEXT[] NOT NULL DEFAULT ARRAY['in_app']::TEXT[],
    audience JSONB NOT NULL DEFAULT '{"type":"all_members"}'::jsonb,
    recipients_count INTEGER DEFAULT 0,
    delivery JSONB DEFAULT '{}'::jsonb,
    status VARCHAR(20) DEFAULT 'sent',
    created_by UUID,
    created_by_name VARCHAR(255),
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_event_updates_event ON event_updates(event_id, created_at DESC);

CREATE TABLE IF NOT EXISTS attendance_flags (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    event_id UUID,
    flag_type VARCHAR(30) NOT NULL DEFAULT 'missed_regular',
    missed_count INTEGER DEFAULT 0,
    usual_rate NUMERIC(5, 2),
    last_attended_at TIMESTAMP,
    status VARCHAR(20) DEFAULT 'open' CHECK (status IN ('open', 'contacted', 'resolved', 'dismissed')),
    assigned_to UUID,
    notes TEXT,
    resolved_by UUID,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_attendance_flags_church_status ON attendance_flags(church_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_attendance_flags_open
    ON attendance_flags(church_id, member_id, COALESCE(event_id, '00000000-0000-0000-0000-000000000000'::uuid))
    WHERE status IN ('open', 'contacted');

-- ---------------------------------------------------------------------------
-- Communication billing (reseller model)
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS platform_settings (
    key VARCHAR(100) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_by UUID,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS payment_intents (
    reference VARCHAR(120) PRIMARY KEY,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID,
    channel VARCHAR(20) NOT NULL,
    units INTEGER NOT NULL,
    bonus_units INTEGER DEFAULT 0,
    amount DECIMAL(15, 2) NOT NULL,
    provider_cost DECIMAL(15, 2) NOT NULL DEFAULT 0,
    platform_margin DECIMAL(15, 2) NOT NULL DEFAULT 0,
    paystack_fee DECIMAL(15, 2),
    currency VARCHAR(3) DEFAULT 'NGN',
    status VARCHAR(20) NOT NULL DEFAULT 'initialized'
        CHECK (status IN ('initialized', 'success', 'failed', 'abandoned')),
    pricing_snapshot JSONB,
    processed_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_payment_intents_church ON payment_intents(church_id, created_at DESC);

CREATE TABLE IF NOT EXISTS provider_settlements (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    provider VARCHAR(40) NOT NULL,
    channel VARCHAR(20) NOT NULL,
    payment_reference VARCHAR(120) UNIQUE NOT NULL,
    church_id UUID,
    units INTEGER NOT NULL,
    amount_owed DECIMAL(15, 2) NOT NULL,
    status VARCHAR(20) NOT NULL DEFAULT 'owed' CHECK (status IN ('owed', 'processing', 'settled', 'failed')),
    batch_reference VARCHAR(120),
    transfer_code VARCHAR(120),
    settled_at TIMESTAMP,
    settled_by UUID,
    note TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_provider_settlements_status ON provider_settlements(status);

-- ---------------------------------------------------------------------------
-- Financials: budgets
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS budgets (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    category VARCHAR(100),
    kind VARCHAR(10) NOT NULL DEFAULT 'expense' CHECK (kind IN ('income', 'expense')),
    period_start DATE NOT NULL,
    period_end DATE NOT NULL,
    amount DECIMAL(15, 2) NOT NULL,
    notes TEXT,
    created_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_budgets_church ON budgets(church_id, period_start);

-- ---------------------------------------------------------------------------
-- Privacy (NDPA 2023 / GDPR): consent and data subject requests
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS consent_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID REFERENCES members(id) ON DELETE CASCADE,
    first_timer_id UUID,
    purpose VARCHAR(50) NOT NULL,
    granted BOOLEAN NOT NULL,
    source VARCHAR(50) DEFAULT 'admin',
    policy_version VARCHAR(20) DEFAULT '1.0',
    ip_address VARCHAR(64),
    recorded_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_consent_member ON consent_records(member_id, purpose, created_at DESC);

CREATE TABLE IF NOT EXISTS data_subject_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    subject_name VARCHAR(255),
    subject_email VARCHAR(255),
    subject_phone VARCHAR(50),
    request_type VARCHAR(20) NOT NULL
        CHECK (request_type IN ('access', 'rectification', 'erasure', 'portability', 'objection', 'restriction')),
    details TEXT,
    status VARCHAR(20) NOT NULL DEFAULT 'received'
        CHECK (status IN ('received', 'in_progress', 'completed', 'rejected')),
    due_at TIMESTAMP NOT NULL,
    handled_by UUID,
    resolution_note TEXT,
    completed_at TIMESTAMP,
    created_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_dsr_church_status ON data_subject_requests(church_id, status);

-- ---------------------------------------------------------------------------
-- Helpful indexes for analytics
-- ---------------------------------------------------------------------------
CREATE INDEX IF NOT EXISTS idx_attendance_instance ON attendance(event_instance_id);
CREATE INDEX IF NOT EXISTS idx_attendance_member_time ON attendance(member_id, checkin_time DESC);
CREATE INDEX IF NOT EXISTS idx_attendance_church_time ON attendance(church_id, checkin_time DESC);
CREATE INDEX IF NOT EXISTS idx_event_instances_church_date ON event_instances(church_id, instance_date);
CREATE INDEX IF NOT EXISTS idx_audit_logs_church_created ON audit_logs(church_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Zoho integrations (Campaigns, Books, WorkDrive) and two-step verification
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS campaign_public_content (
    token VARCHAR(64) PRIMARY KEY,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    html TEXT NOT NULL,
    expires_at TIMESTAMP NOT NULL,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_campaign_public_content_expiry ON campaign_public_content(expires_at);

CREATE TABLE IF NOT EXISTS zoho_campaign_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    email_campaign_id UUID,
    list_key VARCHAR(100),
    campaign_key VARCHAR(100),
    recipients INTEGER DEFAULT 0,
    status VARCHAR(20) NOT NULL DEFAULT 'preparing',
    error TEXT,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    sent_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_zoho_campaign_runs_church ON zoho_campaign_runs(church_id, created_at DESC);

CREATE TABLE IF NOT EXISTS integration_sync_map (
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    entity_type VARCHAR(40) NOT NULL,
    entity_id UUID NOT NULL,
    provider VARCHAR(40) NOT NULL,
    external_id VARCHAR(100),
    error TEXT,
    synced_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (entity_type, entity_id, provider)
);
CREATE INDEX IF NOT EXISTS idx_integration_sync_church ON integration_sync_map(church_id, provider);

CREATE TABLE IF NOT EXISTS backup_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    provider VARCHAR(40) NOT NULL,
    trigger VARCHAR(20) NOT NULL DEFAULT 'scheduled',
    status VARCHAR(20) NOT NULL DEFAULT 'running',
    file_name VARCHAR(255),
    external_id VARCHAR(120),
    size_bytes BIGINT,
    row_count INTEGER,
    sha256 VARCHAR(64),
    key_fingerprint VARCHAR(32),
    error TEXT,
    created_by UUID,
    started_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    finished_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_backup_runs_church ON backup_runs(church_id, started_at DESC);

CREATE TABLE IF NOT EXISTS church_documents (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    file_name VARCHAR(255) NOT NULL,
    mime_type VARCHAR(120),
    size_bytes BIGINT,
    provider VARCHAR(40) NOT NULL,
    external_id VARCHAR(120),
    permalink TEXT,
    uploaded_by UUID,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    deleted_at TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_church_documents_church ON church_documents(church_id, created_at DESC);

-- MFA secrets live apart from users so SELECT * FROM users never carries them
CREATE TABLE IF NOT EXISTS user_mfa (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT false,
    secret_enc TEXT,
    pending_secret_enc TEXT,
    last_step BIGINT,
    recovery_hashes JSONB NOT NULL DEFAULT '[]'::jsonb,
    enabled_at TIMESTAMP,
    updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

-- ---------------------------------------------------------------------------
-- Resync stored group member counts (they were only updated on approval, so
-- removals/rejections left them stale)
-- ---------------------------------------------------------------------------
ALTER TABLE groups ADD COLUMN IF NOT EXISTS member_count INTEGER DEFAULT 0;

UPDATE groups g SET member_count = sub.c
FROM (
    SELECT g2.id, (
        SELECT COUNT(*) FROM group_members gm
        JOIN members m ON m.id = gm.member_id AND m.deleted_at IS NULL
        WHERE gm.group_id = g2.id
          AND COALESCE(gm.status, 'active') = 'active'
          AND COALESCE(gm.approval_status, 'approved') = 'approved'
    ) AS c
    FROM groups g2
) sub
WHERE sub.id = g.id AND g.member_count IS DISTINCT FROM sub.c;

-- ---------------------------------------------------------------------------
-- Audit log immutability (ISMS / ISO 27001 A.8.15): rows can be inserted but
-- never updated. Deletion is only allowed by the retention job, which sets
-- app.allow_audit_purge = 'on' inside its own transaction.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION protect_audit_logs() RETURNS TRIGGER AS $fn$
BEGIN
    IF TG_OP = 'UPDATE' THEN
        RAISE EXCEPTION 'audit_logs rows are immutable';
    END IF;
    IF TG_OP = 'DELETE' AND COALESCE(current_setting('app.allow_audit_purge', true), 'off') <> 'on' THEN
        RAISE EXCEPTION 'audit_logs rows can only be removed by the retention job';
    END IF;
    RETURN OLD;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_protect_audit_logs ON audit_logs;
CREATE TRIGGER trg_protect_audit_logs
    BEFORE UPDATE OR DELETE ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION protect_audit_logs();
`;
