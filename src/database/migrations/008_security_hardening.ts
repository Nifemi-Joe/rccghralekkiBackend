// src/database/migrations/008_security_hardening.ts
// Secure Development Guide alignment (ISO/IEC 27001:2022 Annex A, NDPA 2023).
// Idempotent and additive.
//   • Sessions: a row per sign-in, idle + absolute timeouts, revocation (A.8.5)
//   • users.token_version: bumped by a trigger on any password, role, status or
//     church change, so every older token stops working at once (A.5.17, A.8.5)
//   • audit_logs hash chain: each row carries the hash of the one before it, so a
//     removed or altered row breaks the chain and shows (A.8.15)
//   • Guardian consent for under-18 member records (NDPA s.31)
//   • A log of every retention run (NDPA s.24); settings and the job itself
//     already live in PrivacyService (migration 004)
export const MIGRATION_008_NAME = '008_security_hardening';

export const MIGRATION_008_SQL = `
-- ── Sessions ─────────────────────────────────────────────────────────────────
ALTER TABLE users ADD COLUMN IF NOT EXISTS token_version INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION bump_user_token_version() RETURNS TRIGGER AS $fn$
BEGIN
    IF NEW.password_hash IS DISTINCT FROM OLD.password_hash
       OR NEW.role IS DISTINCT FROM OLD.role
       OR NEW.church_id IS DISTINCT FROM OLD.church_id
       OR (to_jsonb(NEW) ->> 'status') IS DISTINCT FROM (to_jsonb(OLD) ->> 'status')
       OR (to_jsonb(NEW) ->> 'is_active') IS DISTINCT FROM (to_jsonb(OLD) ->> 'is_active')
       OR (to_jsonb(NEW) ->> 'email') IS DISTINCT FROM (to_jsonb(OLD) ->> 'email') THEN
        NEW.token_version := COALESCE(OLD.token_version, 0) + 1;
    END IF;
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_bump_user_token_version ON users;
CREATE TRIGGER trg_bump_user_token_version
    BEFORE UPDATE ON users
    FOR EACH ROW EXECUTE FUNCTION bump_user_token_version();

CREATE TABLE IF NOT EXISTS user_sessions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    church_id UUID,
    client VARCHAR(10) NOT NULL DEFAULT 'web' CHECK (client IN ('web', 'mobile')),
    ip_address VARCHAR(64),
    user_agent VARCHAR(300),
    created_at TIMESTAMP NOT NULL DEFAULT NOW(),
    last_seen_at TIMESTAMP NOT NULL DEFAULT NOW(),
    idle_expires_at TIMESTAMP NOT NULL,
    absolute_expires_at TIMESTAMP NOT NULL,
    revoked_at TIMESTAMP,
    revoked_reason VARCHAR(60)
);
CREATE INDEX IF NOT EXISTS idx_user_sessions_user ON user_sessions(user_id) WHERE revoked_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_user_sessions_expiry ON user_sessions(absolute_expires_at);

-- ── Tamper-evident audit log (hash chain per church) ─────────────────────────
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS seq BIGSERIAL;
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS prev_hash CHAR(64);
ALTER TABLE audit_logs ADD COLUMN IF NOT EXISTS row_hash CHAR(64);
CREATE INDEX IF NOT EXISTS idx_audit_logs_chain ON audit_logs(church_id, seq);

CREATE OR REPLACE FUNCTION audit_row_digest(r audit_logs, prev TEXT) RETURNS TEXT AS $fn$
    SELECT encode(sha256(convert_to(concat_ws('|',
        COALESCE(prev, 'GENESIS'), r.id::text, COALESCE(r.church_id::text, ''), COALESCE(r.user_id::text, ''),
        COALESCE(r.action, ''), COALESCE(r.action_type, ''), COALESCE(r.entity_type, ''), COALESCE(r.entity_id, ''),
        COALESCE(r.description, ''), COALESCE(r.old_values::text, ''), COALESCE(r.new_values::text, ''),
        COALESCE(r.ip_address, ''), to_char(r.created_at, 'YYYY-MM-DD"T"HH24:MI:SS.US')
    ), 'UTF8')), 'hex');
$fn$ LANGUAGE sql STABLE;

CREATE OR REPLACE FUNCTION chain_audit_log() RETURNS TRIGGER AS $fn$
DECLARE
    last_hash TEXT;
BEGIN
    IF NEW.created_at IS NULL THEN NEW.created_at := NOW(); END IF;
    -- One writer at a time per church keeps the chain linear
    PERFORM pg_advisory_xact_lock(hashtext('audit_chain:' || COALESCE(NEW.church_id::text, 'platform')));
    SELECT row_hash INTO last_hash FROM audit_logs
     WHERE church_id IS NOT DISTINCT FROM NEW.church_id AND row_hash IS NOT NULL
     ORDER BY seq DESC LIMIT 1;
    NEW.prev_hash := last_hash;
    NEW.row_hash := audit_row_digest(NEW, last_hash);
    RETURN NEW;
END;
$fn$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_chain_audit_log ON audit_logs;
CREATE TRIGGER trg_chain_audit_log
    BEFORE INSERT ON audit_logs
    FOR EACH ROW EXECUTE FUNCTION chain_audit_log();

-- Returns the rows where the chain breaks (empty = intact). Rows written before
-- this migration have no hash and are reported as "unchained", not as breaks.
CREATE OR REPLACE FUNCTION verify_audit_chain(p_church UUID)
RETURNS TABLE (seq BIGINT, id UUID, problem TEXT) AS $fn$
DECLARE
    r audit_logs;
    expected_prev TEXT := NULL;
    started BOOLEAN := false;
BEGIN
    FOR r IN SELECT * FROM audit_logs a WHERE a.church_id IS NOT DISTINCT FROM p_church ORDER BY a.seq LOOP
        IF r.row_hash IS NULL THEN
            CONTINUE;
        END IF;
        IF started AND r.prev_hash IS DISTINCT FROM expected_prev THEN
            seq := r.seq; id := r.id; problem := 'previous row missing or changed'; RETURN NEXT;
        END IF;
        IF r.row_hash <> audit_row_digest(r, r.prev_hash) THEN
            seq := r.seq; id := r.id; problem := 'row content changed'; RETURN NEXT;
        END IF;
        expected_prev := r.row_hash;
        started := true;
    END LOOP;
END;
$fn$ LANGUAGE plpgsql;

-- ── Guardian consent for children (NDPA s.31) ────────────────────────────────
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_name VARCHAR(200);
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_phone VARCHAR(30);
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_member_id UUID;
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_consent_at TIMESTAMP;
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_consent_method VARCHAR(30);
ALTER TABLE members ADD COLUMN IF NOT EXISTS guardian_consent_recorded_by UUID;
DO $do$ BEGIN
    IF to_regclass('public.first_timers') IS NOT NULL THEN
        ALTER TABLE first_timers ADD COLUMN IF NOT EXISTS guardian_name VARCHAR(200);
        ALTER TABLE first_timers ADD COLUMN IF NOT EXISTS guardian_phone VARCHAR(30);
        ALTER TABLE first_timers ADD COLUMN IF NOT EXISTS guardian_consent_at TIMESTAMP;
        ALTER TABLE first_timers ADD COLUMN IF NOT EXISTS guardian_consent_recorded_by UUID;
    END IF;
END $do$;

-- ── Retention run log (NDPA s.24: "logging each run") ─────────────────────
CREATE TABLE IF NOT EXISTS retention_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    started_at TIMESTAMP NOT NULL DEFAULT NOW(),
    finished_at TIMESTAMP,
    church_id UUID,
    status VARCHAR(12) NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'success', 'partial', 'failed')),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    error TEXT
);
CREATE INDEX IF NOT EXISTS idx_retention_runs_started ON retention_runs(started_at DESC);

-- ── Platform switches (e.g. pause all outgoing transfers at once) ────────────
CREATE TABLE IF NOT EXISTS platform_flags (
    key VARCHAR(60) PRIMARY KEY,
    value JSONB NOT NULL,
    updated_by UUID,
    updated_at TIMESTAMP NOT NULL DEFAULT NOW()
);

-- ── Backups: the storage path for churches named by id is ~127 characters,
-- which overflowed external_id VARCHAR(120) and marked those backups failed.
ALTER TABLE backup_runs ALTER COLUMN external_id TYPE VARCHAR(500);
`;
