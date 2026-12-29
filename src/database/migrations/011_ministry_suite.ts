// src/database/migrations/011_ministry_suite.ts
// Ministry suite: children's check-in, welfare, registers & certificates, household
// accounts, care alerts, volunteer rotas, church structure reporting, classes,
// surveys, sermons & podcast, devotionals & reading plans, prayer wall, service
// screens, spending requests & budgets, room & equipment booking.
// Additive and idempotent: safe to run more than once.
export const MIGRATION_011_NAME = '011_ministry_suite';

export const MIGRATION_011_SQL = `
-- ============ Children's check-in ============
-- (user_id exists on live databases; added for fresh installs)
ALTER TABLE members ADD COLUMN IF NOT EXISTS user_id UUID;
ALTER TABLE members ADD COLUMN IF NOT EXISTS allergies VARCHAR(500);
ALTER TABLE members ADD COLUMN IF NOT EXISTS medical_notes VARCHAR(1000);
ALTER TABLE members ADD COLUMN IF NOT EXISTS pickup_notes VARCHAR(500);

CREATE TABLE IF NOT EXISTS kids_rooms (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    min_age SMALLINT,
    max_age SMALLINT,
    capacity INTEGER,
    location VARCHAR(150),
    is_active BOOLEAN NOT NULL DEFAULT true,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_kids_rooms_church ON kids_rooms(church_id);

CREATE TABLE IF NOT EXISTS kids_checkins (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    child_member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    room_id UUID REFERENCES kids_rooms(id) ON DELETE SET NULL,
    event_instance_id UUID REFERENCES event_instances(id) ON DELETE SET NULL,
    service_date DATE NOT NULL DEFAULT CURRENT_DATE,
    batch_id UUID NOT NULL,
    security_code VARCHAR(8) NOT NULL,
    guardian_member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    guardian_name VARCHAR(150) NOT NULL,
    guardian_phone VARCHAR(40),
    status VARCHAR(10) NOT NULL DEFAULT 'in' CHECK (status IN ('in', 'out')),
    checked_in_by UUID REFERENCES users(id) ON DELETE SET NULL,
    checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    checked_out_by UUID REFERENCES users(id) ON DELETE SET NULL,
    checked_out_at TIMESTAMPTZ,
    picked_up_by VARCHAR(150),
    label_prints INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_kids_checkins_active ON kids_checkins(church_id, service_date, status);
CREATE INDEX IF NOT EXISTS idx_kids_checkins_child ON kids_checkins(child_member_id, checked_in_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS uq_kids_checkin_open ON kids_checkins(child_member_id) WHERE status = 'in';

-- ============ Welfare & benevolence ============
CREATE TABLE IF NOT EXISTS welfare_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    reference VARCHAR(20) NOT NULL,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    applicant_name VARCHAR(150) NOT NULL,
    applicant_phone VARCHAR(40),
    category VARCHAR(20) NOT NULL CHECK (category IN ('school_fees', 'rent', 'medical', 'food', 'business', 'bereavement', 'other')),
    amount_requested DECIMAL(15, 2) NOT NULL CHECK (amount_requested > 0),
    reason TEXT NOT NULL,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    status VARCHAR(14) NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'under_review', 'approved', 'declined', 'paid', 'cancelled')),
    amount_approved DECIMAL(15, 2),
    amount_paid DECIMAL(15, 2),
    paid_at TIMESTAMPTZ,
    payment_method VARCHAR(20),
    payment_reference VARCHAR(120),
    transaction_id UUID,
    decided_at TIMESTAMPTZ,
    decision_note TEXT,
    submitted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, reference)
);
CREATE INDEX IF NOT EXISTS idx_welfare_church ON welfare_requests(church_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS welfare_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    request_id UUID NOT NULL REFERENCES welfare_requests(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_name VARCHAR(150),
    action VARCHAR(20) NOT NULL,
    vote VARCHAR(8) CHECK (vote IN ('approve', 'decline')),
    amount DECIMAL(15, 2),
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_welfare_events_req ON welfare_events(request_id, created_at);
CREATE UNIQUE INDEX IF NOT EXISTS uq_welfare_vote ON welfare_events(request_id, actor_user_id) WHERE action = 'vote';

-- ============ Registers & certificates ============
CREATE TABLE IF NOT EXISTS church_records (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    record_type VARCHAR(20) NOT NULL CHECK (record_type IN ('dedication', 'baptism', 'wedding', 'membership', 'class_completion', 'other')),
    certificate_no VARCHAR(30) NOT NULL,
    verify_token VARCHAR(40) NOT NULL UNIQUE,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    second_member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    title VARCHAR(200),
    primary_name VARCHAR(200) NOT NULL,
    secondary_name VARCHAR(200),
    details JSONB NOT NULL DEFAULT '{}'::jsonb,
    event_date DATE NOT NULL,
    place VARCHAR(200),
    officiant VARCHAR(150),
    notes TEXT,
    class_enrollment_id UUID,
    revoked_at TIMESTAMPTZ,
    revoked_reason VARCHAR(300),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, certificate_no)
);
CREATE INDEX IF NOT EXISTS idx_records_church ON church_records(church_id, record_type, event_date DESC);
CREATE INDEX IF NOT EXISTS idx_records_member ON church_records(member_id);

-- ============ Care alerts (absence / giving / fellowship drops) ============
CREATE TABLE IF NOT EXISTS care_alerts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    kind VARCHAR(20) NOT NULL CHECK (kind IN ('missed_services', 'giving_drop', 'fellowship_drop')),
    detail JSONB NOT NULL DEFAULT '{}'::jsonb,
    assigned_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    assigned_reason VARCHAR(120),
    status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'contacted', 'resolved', 'dismissed')),
    note TEXT,
    due_at TIMESTAMPTZ,
    resolved_at TIMESTAMPTZ,
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_care_alerts_church ON care_alerts(church_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_care_alerts_assignee ON care_alerts(assigned_user_id, status);
CREATE UNIQUE INDEX IF NOT EXISTS uq_care_alert_open ON care_alerts(member_id, kind) WHERE status IN ('open', 'contacted');

-- ============ Volunteer rotas ============
CREATE TABLE IF NOT EXISTS rota_teams (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    description VARCHAR(300),
    group_id UUID REFERENCES groups(id) ON DELETE SET NULL,
    color VARCHAR(9) NOT NULL DEFAULT '#2563eb',
    roles JSONB NOT NULL DEFAULT '[]'::jsonb,
    reminder_hours INTEGER NOT NULL DEFAULT 24,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_rota_teams_church ON rota_teams(church_id);

CREATE TABLE IF NOT EXISTS rota_team_members (
    team_id UUID NOT NULL REFERENCES rota_teams(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    is_leader BOOLEAN NOT NULL DEFAULT false,
    roles JSONB NOT NULL DEFAULT '[]'::jsonb,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (team_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_rota_tm_member ON rota_team_members(member_id);

CREATE TABLE IF NOT EXISTS rota_shifts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    team_id UUID NOT NULL REFERENCES rota_teams(id) ON DELETE CASCADE,
    title VARCHAR(120) NOT NULL,
    role VARCHAR(60),
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    needed SMALLINT NOT NULL DEFAULT 1 CHECK (needed BETWEEN 1 AND 200),
    event_instance_id UUID REFERENCES event_instances(id) ON DELETE SET NULL,
    notes VARCHAR(500),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (ends_at > starts_at)
);
CREATE INDEX IF NOT EXISTS idx_rota_shifts_team ON rota_shifts(team_id, starts_at);
CREATE INDEX IF NOT EXISTS idx_rota_shifts_church ON rota_shifts(church_id, starts_at);

CREATE TABLE IF NOT EXISTS rota_assignments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    shift_id UUID NOT NULL REFERENCES rota_shifts(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    status VARCHAR(16) NOT NULL DEFAULT 'assigned' CHECK (status IN ('assigned', 'confirmed', 'declined', 'swap_requested')),
    swap_note VARCHAR(300),
    reminded_at TIMESTAMPTZ,
    responded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (shift_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_rota_assign_member ON rota_assignments(member_id, status);

-- ============ Church structure (parish → area → zone → province) ============
CREATE TABLE IF NOT EXISTS church_units (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    owner_church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    parent_id UUID REFERENCES church_units(id) ON DELETE CASCADE,
    level VARCHAR(12) NOT NULL CHECK (level IN ('region', 'province', 'zone', 'area', 'parish')),
    name VARCHAR(150) NOT NULL,
    code VARCHAR(30),
    pastor_name VARCHAR(150),
    contact_phone VARCHAR(40),
    linked_church_id UUID REFERENCES churches(id) ON DELETE SET NULL,
    link_status VARCHAR(10) NOT NULL DEFAULT 'none' CHECK (link_status IN ('none', 'pending', 'accepted', 'declined')),
    link_decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
    link_decided_at TIMESTAMPTZ,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_units_owner ON church_units(owner_church_id);
CREATE INDEX IF NOT EXISTS idx_units_parent ON church_units(parent_id);
CREATE INDEX IF NOT EXISTS idx_units_linked ON church_units(linked_church_id);

CREATE TABLE IF NOT EXISTS unit_returns (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    unit_id UUID NOT NULL REFERENCES church_units(id) ON DELETE CASCADE,
    period_month DATE NOT NULL,
    attendance INTEGER NOT NULL DEFAULT 0,
    giving DECIMAL(15, 2) NOT NULL DEFAULT 0,
    converts INTEGER NOT NULL DEFAULT 0,
    first_timers INTEGER NOT NULL DEFAULT 0,
    notes VARCHAR(500),
    submitted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (unit_id, period_month)
);

-- ============ Classes & progress tracking ============
CREATE TABLE IF NOT EXISTS ministry_classes (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    kind VARCHAR(20) NOT NULL DEFAULT 'other' CHECK (kind IN ('baptismal', 'discipleship', 'workers_training', 'bible_college', 'membership', 'other')),
    description TEXT,
    facilitator_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    facilitator_name VARCHAR(150),
    start_date DATE,
    end_date DATE,
    schedule VARCHAR(150),
    location VARCHAR(150),
    pass_mark SMALLINT NOT NULL DEFAULT 50 CHECK (pass_mark BETWEEN 0 AND 100),
    min_attendance SMALLINT NOT NULL DEFAULT 75 CHECK (min_attendance BETWEEN 0 AND 100),
    issue_certificate BOOLEAN NOT NULL DEFAULT true,
    promote_to_worker BOOLEAN NOT NULL DEFAULT false,
    self_enroll BOOLEAN NOT NULL DEFAULT true,
    status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('draft', 'open', 'running', 'completed', 'archived')),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_classes_church ON ministry_classes(church_id, status);

CREATE TABLE IF NOT EXISTS class_lessons (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    class_id UUID NOT NULL REFERENCES ministry_classes(id) ON DELETE CASCADE,
    title VARCHAR(200) NOT NULL,
    lesson_date DATE,
    summary TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_lessons_class ON class_lessons(class_id, sort_order);

CREATE TABLE IF NOT EXISTS class_assessments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    class_id UUID NOT NULL REFERENCES ministry_classes(id) ON DELETE CASCADE,
    title VARCHAR(150) NOT NULL,
    max_score SMALLINT NOT NULL DEFAULT 100 CHECK (max_score > 0),
    weight SMALLINT NOT NULL DEFAULT 1 CHECK (weight > 0),
    sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS class_enrollments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    class_id UUID NOT NULL REFERENCES ministry_classes(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    status VARCHAR(10) NOT NULL DEFAULT 'enrolled' CHECK (status IN ('enrolled', 'passed', 'failed', 'withdrawn')),
    final_score DECIMAL(5, 2),
    attendance_rate DECIMAL(5, 2),
    completed_at TIMESTAMPTZ,
    record_id UUID REFERENCES church_records(id) ON DELETE SET NULL,
    enrolled_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (class_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_enrollments_member ON class_enrollments(member_id);

CREATE TABLE IF NOT EXISTS class_attendance (
    lesson_id UUID NOT NULL REFERENCES class_lessons(id) ON DELETE CASCADE,
    enrollment_id UUID NOT NULL REFERENCES class_enrollments(id) ON DELETE CASCADE,
    present BOOLEAN NOT NULL DEFAULT true,
    marked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (lesson_id, enrollment_id)
);

CREATE TABLE IF NOT EXISTS class_scores (
    assessment_id UUID NOT NULL REFERENCES class_assessments(id) ON DELETE CASCADE,
    enrollment_id UUID NOT NULL REFERENCES class_enrollments(id) ON DELETE CASCADE,
    score DECIMAL(6, 2) NOT NULL CHECK (score >= 0),
    PRIMARY KEY (assessment_id, enrollment_id)
);

-- ============ Surveys & polls ============
CREATE TABLE IF NOT EXISTS surveys (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    title VARCHAR(200) NOT NULL,
    description VARCHAR(1000),
    kind VARCHAR(8) NOT NULL DEFAULT 'poll' CHECK (kind IN ('poll', 'survey')),
    questions JSONB NOT NULL DEFAULT '[]'::jsonb,
    status VARCHAR(8) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'open', 'closed')),
    anonymous BOOLEAN NOT NULL DEFAULT false,
    allow_public BOOLEAN NOT NULL DEFAULT true,
    show_results BOOLEAN NOT NULL DEFAULT true,
    public_token VARCHAR(24) NOT NULL UNIQUE,
    closes_at TIMESTAMPTZ,
    sent_count INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_surveys_church ON surveys(church_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS survey_responses (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    survey_id UUID NOT NULL REFERENCES surveys(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    respondent_key VARCHAR(64) NOT NULL,
    answers JSONB NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (survey_id, respondent_key)
);

-- ============ Sermons & podcast ============
CREATE TABLE IF NOT EXISTS sermons (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    slug VARCHAR(90) NOT NULL,
    title VARCHAR(200) NOT NULL,
    speaker VARCHAR(150),
    series VARCHAR(150),
    scripture VARCHAR(200),
    preached_on DATE NOT NULL DEFAULT CURRENT_DATE,
    description TEXT,
    audio_url VARCHAR(1000),
    audio_media_id UUID,
    audio_bytes BIGINT,
    video_url VARCHAR(1000),
    youtube_id VARCHAR(20),
    cover_url VARCHAR(1000),
    duration_seconds INTEGER,
    tags JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_published BOOLEAN NOT NULL DEFAULT true,
    plays INTEGER NOT NULL DEFAULT 0,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_sermons_church ON sermons(church_id, preached_on DESC);
CREATE INDEX IF NOT EXISTS idx_sermons_search ON sermons USING gin (to_tsvector('english', title || ' ' || COALESCE(speaker, '') || ' ' || COALESCE(series, '') || ' ' || COALESCE(scripture, '') || ' ' || COALESCE(description, '')));

-- ============ Devotionals & reading plans ============
CREATE TABLE IF NOT EXISTS devotionals (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    devotional_date DATE NOT NULL,
    title VARCHAR(200) NOT NULL,
    memory_verse VARCHAR(500),
    memory_verse_ref VARCHAR(60),
    scripture_reading VARCHAR(200),
    body TEXT NOT NULL,
    prayer TEXT,
    action_point VARCHAR(500),
    bible_in_one_year VARCHAR(200),
    hymn VARCHAR(200),
    author VARCHAR(150),
    is_published BOOLEAN NOT NULL DEFAULT true,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, devotional_date)
);

CREATE TABLE IF NOT EXISTS devotional_reads (
    devotional_id UUID NOT NULL REFERENCES devotionals(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    read_on DATE NOT NULL,
    read_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (devotional_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_dev_reads_user ON devotional_reads(user_id, read_on DESC);

CREATE TABLE IF NOT EXISTS reading_plans (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(150) NOT NULL,
    description VARCHAR(1000),
    days JSONB NOT NULL DEFAULT '[]'::jsonb,
    is_published BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS reading_plan_progress (
    plan_id UUID NOT NULL REFERENCES reading_plans(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    started_on DATE NOT NULL DEFAULT CURRENT_DATE,
    completed_days JSONB NOT NULL DEFAULT '[]'::jsonb,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (plan_id, user_id)
);

CREATE TABLE IF NOT EXISTS devotional_reminders (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT true,
    hour SMALLINT NOT NULL DEFAULT 6 CHECK (hour BETWEEN 0 AND 23),
    last_sent_on DATE
);

-- ============ Prayer wall ============
CREATE TABLE IF NOT EXISTS prayer_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    author_name VARCHAR(150),
    body TEXT NOT NULL,
    category VARCHAR(20) NOT NULL DEFAULT 'general',
    visibility VARCHAR(8) NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'team')),
    is_anonymous BOOLEAN NOT NULL DEFAULT false,
    status VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'answered', 'hidden')),
    answer_note TEXT,
    answered_at TIMESTAMPTZ,
    prayed_count INTEGER NOT NULL DEFAULT 0,
    testimony_id UUID,
    source VARCHAR(10) NOT NULL DEFAULT 'app',
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_prayer_church ON prayer_requests(church_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS prayer_prayed (
    request_id UUID NOT NULL REFERENCES prayer_requests(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (request_id, user_id)
);

-- ============ Service screens (foyer TV) ============
CREATE TABLE IF NOT EXISTS display_screens (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(100) NOT NULL,
    token VARCHAR(40) NOT NULL UNIQUE,
    settings JSONB NOT NULL DEFAULT '{}'::jsonb,
    last_seen_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ============ Spending requests & budgets ============
-- (approval_status exists on live databases already; added here for fresh installs)
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS approval_status VARCHAR(20) DEFAULT 'approved';
ALTER TABLE transactions ADD COLUMN IF NOT EXISTS expense_category_id UUID;
ALTER TABLE budgets ADD COLUMN IF NOT EXISTS group_id UUID REFERENCES groups(id) ON DELETE SET NULL;

CREATE TABLE IF NOT EXISTS spending_requests (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    reference VARCHAR(20) NOT NULL,
    group_id UUID REFERENCES groups(id) ON DELETE SET NULL,
    budget_id UUID REFERENCES budgets(id) ON DELETE SET NULL,
    title VARCHAR(200) NOT NULL,
    description TEXT,
    category VARCHAR(100),
    vendor VARCHAR(150),
    amount DECIMAL(15, 2) NOT NULL CHECK (amount > 0),
    needed_by DATE,
    attachments JSONB NOT NULL DEFAULT '[]'::jsonb,
    stages JSONB NOT NULL DEFAULT '[]'::jsonb,
    current_stage SMALLINT NOT NULL DEFAULT 0,
    status VARCHAR(10) NOT NULL DEFAULT 'submitted' CHECK (status IN ('submitted', 'approved', 'rejected', 'paid', 'cancelled')),
    requested_by UUID REFERENCES users(id) ON DELETE SET NULL,
    paid_amount DECIMAL(15, 2),
    paid_at TIMESTAMPTZ,
    account_id UUID,
    payment_method VARCHAR(20),
    payment_reference VARCHAR(120),
    transaction_id UUID,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, reference)
);
CREATE INDEX IF NOT EXISTS idx_spending_church ON spending_requests(church_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_spending_budget ON spending_requests(budget_id);

CREATE TABLE IF NOT EXISTS spending_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    request_id UUID NOT NULL REFERENCES spending_requests(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    stage SMALLINT,
    stage_label VARCHAR(60),
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    actor_name VARCHAR(150),
    action VARCHAR(12) NOT NULL,
    note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_spending_events_req ON spending_events(request_id, created_at);

-- ============ Rooms & equipment booking ============
CREATE TABLE IF NOT EXISTS bookable_resources (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    kind VARCHAR(10) NOT NULL DEFAULT 'room' CHECK (kind IN ('room', 'equipment', 'vehicle', 'other')),
    description VARCHAR(500),
    capacity INTEGER,
    photo_url VARCHAR(1000),
    hourly_rate DECIMAL(12, 2) NOT NULL DEFAULT 0,
    daily_rate DECIMAL(12, 2) NOT NULL DEFAULT 0,
    member_rate_percent SMALLINT NOT NULL DEFAULT 0 CHECK (member_rate_percent BETWEEN 0 AND 100),
    requires_approval BOOLEAN NOT NULL DEFAULT true,
    buffer_minutes SMALLINT NOT NULL DEFAULT 0,
    is_active BOOLEAN NOT NULL DEFAULT true,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_resources_church ON bookable_resources(church_id);

CREATE TABLE IF NOT EXISTS resource_bookings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    resource_id UUID NOT NULL REFERENCES bookable_resources(id) ON DELETE CASCADE,
    reference VARCHAR(20) NOT NULL,
    title VARCHAR(200) NOT NULL,
    starts_at TIMESTAMPTZ NOT NULL,
    ends_at TIMESTAMPTZ NOT NULL,
    booked_by UUID REFERENCES users(id) ON DELETE SET NULL,
    group_id UUID REFERENCES groups(id) ON DELETE SET NULL,
    is_external BOOLEAN NOT NULL DEFAULT false,
    organisation VARCHAR(150),
    contact_name VARCHAR(150),
    contact_phone VARCHAR(40),
    contact_email VARCHAR(200),
    attendees INTEGER,
    notes VARCHAR(1000),
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'cancelled')),
    charge_amount DECIMAL(12, 2) NOT NULL DEFAULT 0,
    is_paid BOOLEAN NOT NULL DEFAULT false,
    paid_at TIMESTAMPTZ,
    payment_reference VARCHAR(120),
    decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    decision_note VARCHAR(500),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    CHECK (ends_at > starts_at),
    UNIQUE (church_id, reference)
);
CREATE INDEX IF NOT EXISTS idx_bookings_resource ON resource_bookings(resource_id, starts_at, ends_at) WHERE status IN ('pending', 'approved');
CREATE INDEX IF NOT EXISTS idx_bookings_church ON resource_bookings(church_id, starts_at);
`;
