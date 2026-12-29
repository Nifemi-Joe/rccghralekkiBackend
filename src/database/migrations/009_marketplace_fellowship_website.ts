// src/database/migrations/009_marketplace_fellowship_website.ts
// Members' marketplace, house fellowships (with Zoom), testimonies, scheduled
// communications, account invites, uploaded media and the church website CMS.
// Idempotent and additive: only CREATE ... IF NOT EXISTS / ADD COLUMN IF NOT EXISTS.
export const MIGRATION_009_NAME = '009_marketplace_fellowship_website';

export const MIGRATION_009_SQL = `
-- ---------------------------------------------------------------------------
-- Uploaded media (images, short videos, audio) served through /media/:id
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS media_files (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID REFERENCES churches(id) ON DELETE CASCADE,
    owner_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    kind VARCHAR(10) NOT NULL CHECK (kind IN ('image', 'video', 'audio')),
    mime_type VARCHAR(80) NOT NULL,
    size_bytes INTEGER NOT NULL,
    original_name VARCHAR(200),
    purpose VARCHAR(30) NOT NULL DEFAULT 'general',
    storage_driver VARCHAR(10) NOT NULL,
    storage_key VARCHAR(500) NOT NULL,
    sha256 CHAR(64) NOT NULL,
    is_public BOOLEAN NOT NULL DEFAULT true,
    deleted_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_media_church ON media_files(church_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Account invites: send login details to members who have no account
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS account_invites (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    token_hash CHAR(64) NOT NULL UNIQUE,
    sent_via TEXT[] NOT NULL DEFAULT '{}',
    expires_at TIMESTAMPTZ NOT NULL,
    used_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_invites_user ON account_invites(user_id, created_at DESC);

-- ---------------------------------------------------------------------------
-- Scheduled (recurring) communications
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS communication_schedules (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    name VARCHAR(150) NOT NULL,
    channels TEXT[] NOT NULL,
    subject VARCHAR(200),
    message TEXT NOT NULL,
    audience JSONB NOT NULL DEFAULT '{"type":"all_members"}',
    recurrence JSONB NOT NULL,
    timezone VARCHAR(60) NOT NULL DEFAULT 'Africa/Lagos',
    start_date DATE NOT NULL,
    end_date DATE,
    max_runs INTEGER,
    next_run_at TIMESTAMPTZ,
    last_run_at TIMESTAMPTZ,
    run_count INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(12) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'paused', 'completed', 'cancelled')),
    last_result JSONB,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_comm_sched_due ON communication_schedules(next_run_at) WHERE status = 'active';
CREATE INDEX IF NOT EXISTS idx_comm_sched_church ON communication_schedules(church_id, created_at DESC);

CREATE TABLE IF NOT EXISTS communication_schedule_runs (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    schedule_id UUID NOT NULL REFERENCES communication_schedules(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    run_at TIMESTAMPTZ NOT NULL,
    recipients INTEGER NOT NULL DEFAULT 0,
    sent INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    skipped INTEGER NOT NULL DEFAULT 0,
    error TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (schedule_id, run_at)
);

-- ---------------------------------------------------------------------------
-- Members' marketplace
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS marketplace_settings (
    church_id UUID PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
    enabled BOOLEAN NOT NULL DEFAULT false,
    vendor_fee_monthly NUMERIC(12,2) NOT NULL DEFAULT 0,
    vendor_fee_annual NUMERIC(12,2) NOT NULL DEFAULT 0,
    free_trial_days INTEGER NOT NULL DEFAULT 0,
    require_vendor_approval BOOLEAN NOT NULL DEFAULT true,
    require_product_approval BOOLEAN NOT NULL DEFAULT false,
    allow_offline_payment BOOLEAN NOT NULL DEFAULT true,
    show_on_website BOOLEAN NOT NULL DEFAULT true,
    categories JSONB NOT NULL DEFAULT '["Food & Drinks","Fashion","Beauty","Home & Living","Electronics","Books & Music","Services","Kids","Health & Fitness","Events","Other"]',
    terms TEXT,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS marketplace_vendors (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    slug VARCHAR(80) NOT NULL,
    business_name VARCHAR(120) NOT NULL,
    tagline VARCHAR(160),
    description TEXT,
    category VARCHAR(60),
    logo_media_id UUID REFERENCES media_files(id) ON DELETE SET NULL,
    banner_media_id UUID REFERENCES media_files(id) ON DELETE SET NULL,
    owner_name VARCHAR(120),
    show_owner_name BOOLEAN NOT NULL DEFAULT false,
    phone VARCHAR(30),
    show_phone BOOLEAN NOT NULL DEFAULT false,
    whatsapp VARCHAR(30),
    show_whatsapp BOOLEAN NOT NULL DEFAULT false,
    email VARCHAR(160),
    show_email BOOLEAN NOT NULL DEFAULT false,
    address VARCHAR(255),
    city VARCHAR(80),
    state VARCHAR(80),
    show_address BOOLEAN NOT NULL DEFAULT false,
    social JSONB NOT NULL DEFAULT '{}',
    delivery JSONB NOT NULL DEFAULT '{"pickup":{"enabled":true,"note":""},"local":{"enabled":false,"fee":0,"eta":"1-2 days","areas":""},"nationwide":{"enabled":false,"fee":0,"eta":"3-7 days"},"freeOver":0}',
    accepts_online BOOLEAN NOT NULL DEFAULT false,
    accepts_offline BOOLEAN NOT NULL DEFAULT true,
    offline_instructions TEXT,
    payout_bank_code VARCHAR(20),
    payout_bank_name VARCHAR(120),
    payout_account_last4 VARCHAR(4),
    payout_account_name VARCHAR(160),
    paystack_subaccount_code VARCHAR(60),
    plan VARCHAR(10) NOT NULL DEFAULT 'monthly' CHECK (plan IN ('free', 'monthly', 'annual')),
    status VARCHAR(20) NOT NULL DEFAULT 'pending'
        CHECK (status IN ('awaiting_payment', 'pending', 'active', 'suspended', 'rejected', 'expired', 'closed')),
    subscription_expires_at TIMESTAMPTZ,
    approved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    approved_at TIMESTAMPTZ,
    status_reason VARCHAR(300),
    rating_avg NUMERIC(3,2) NOT NULL DEFAULT 0,
    rating_count INTEGER NOT NULL DEFAULT 0,
    sales_count INTEGER NOT NULL DEFAULT 0,
    view_count INTEGER NOT NULL DEFAULT 0,
    expiry_reminded_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (church_id, slug),
    UNIQUE (church_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_mkt_vendor_status ON marketplace_vendors(church_id, status);

CREATE TABLE IF NOT EXISTS marketplace_vendor_payments (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    reference VARCHAR(80) NOT NULL UNIQUE,
    plan VARCHAR(10) NOT NULL,
    amount NUMERIC(12,2) NOT NULL,
    platform_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    status VARCHAR(12) NOT NULL DEFAULT 'initialized' CHECK (status IN ('initialized', 'success', 'failed', 'abandoned')),
    period_start TIMESTAMPTZ,
    period_end TIMESTAMPTZ,
    paid_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mkt_vpay_vendor ON marketplace_vendor_payments(vendor_id, created_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_products (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    slug VARCHAR(120) NOT NULL,
    title VARCHAR(150) NOT NULL,
    description TEXT,
    category VARCHAR(60),
    tags TEXT[] NOT NULL DEFAULT '{}',
    price NUMERIC(12,2) NOT NULL CHECK (price >= 0),
    compare_at_price NUMERIC(12,2),
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    stock INTEGER CHECK (stock IS NULL OR stock >= 0),
    images JSONB NOT NULL DEFAULT '[]',
    pickup_available BOOLEAN NOT NULL DEFAULT true,
    delivery_available BOOLEAN NOT NULL DEFAULT true,
    is_service BOOLEAN NOT NULL DEFAULT false,
    status VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('draft', 'pending', 'active', 'rejected', 'archived')),
    status_reason VARCHAR(300),
    is_featured BOOLEAN NOT NULL DEFAULT false,
    view_count INTEGER NOT NULL DEFAULT 0,
    sales_count INTEGER NOT NULL DEFAULT 0,
    share_count INTEGER NOT NULL DEFAULT 0,
    rating_avg NUMERIC(3,2) NOT NULL DEFAULT 0,
    rating_count INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ,
    UNIQUE (church_id, slug)
);
CREATE INDEX IF NOT EXISTS idx_mkt_products_list ON marketplace_products(church_id, status, created_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_mkt_products_vendor ON marketplace_products(vendor_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS marketplace_orders (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    order_number VARCHAR(20) NOT NULL UNIQUE,
    buyer_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    buyer_name VARCHAR(120) NOT NULL,
    buyer_email VARCHAR(160) NOT NULL,
    buyer_phone VARCHAR(30),
    status VARCHAR(24) NOT NULL DEFAULT 'pending_payment' CHECK (status IN (
        'pending_payment', 'awaiting_offline_payment', 'paid', 'confirmed', 'processing', 'ready_for_pickup',
        'out_for_delivery', 'delivered', 'completed', 'cancelled', 'refunded')),
    payment_method VARCHAR(10) NOT NULL CHECK (payment_method IN ('online', 'offline')),
    payment_status VARCHAR(10) NOT NULL DEFAULT 'unpaid' CHECK (payment_status IN ('unpaid', 'paid', 'refunded')),
    subtotal NUMERIC(12,2) NOT NULL,
    delivery_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
    total NUMERIC(12,2) NOT NULL,
    platform_fee NUMERIC(12,2) NOT NULL DEFAULT 0,
    currency VARCHAR(3) NOT NULL DEFAULT 'NGN',
    delivery_method VARCHAR(12) NOT NULL CHECK (delivery_method IN ('pickup', 'local', 'nationwide')),
    delivery_address JSONB,
    notes VARCHAR(500),
    reference VARCHAR(80) UNIQUE,
    public_token CHAR(32) NOT NULL,
    paid_at TIMESTAMPTZ,
    cancelled_reason VARCHAR(300),
    stock_released BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mkt_orders_vendor ON marketplace_orders(vendor_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mkt_orders_buyer ON marketplace_orders(buyer_user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mkt_orders_church ON marketplace_orders(church_id, created_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_order_items (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id UUID NOT NULL REFERENCES marketplace_orders(id) ON DELETE CASCADE,
    product_id UUID REFERENCES marketplace_products(id) ON DELETE SET NULL,
    title VARCHAR(150) NOT NULL,
    image_media_id UUID,
    unit_price NUMERIC(12,2) NOT NULL,
    quantity INTEGER NOT NULL CHECK (quantity > 0),
    line_total NUMERIC(12,2) NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mkt_items_order ON marketplace_order_items(order_id);

CREATE TABLE IF NOT EXISTS marketplace_order_events (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    order_id UUID NOT NULL REFERENCES marketplace_orders(id) ON DELETE CASCADE,
    status VARCHAR(24) NOT NULL,
    note VARCHAR(500),
    actor_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mkt_events_order ON marketplace_order_events(order_id, created_at);

CREATE TABLE IF NOT EXISTS marketplace_conversations (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    buyer_user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id UUID REFERENCES marketplace_products(id) ON DELETE SET NULL,
    last_order_id UUID REFERENCES marketplace_orders(id) ON DELETE SET NULL,
    last_message_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    last_message_preview VARCHAR(160),
    buyer_unread INTEGER NOT NULL DEFAULT 0,
    vendor_unread INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (vendor_id, buyer_user_id)
);
CREATE INDEX IF NOT EXISTS idx_mkt_conv_buyer ON marketplace_conversations(buyer_user_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_mkt_conv_vendor ON marketplace_conversations(vendor_id, last_message_at DESC);

CREATE TABLE IF NOT EXISTS marketplace_messages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    conversation_id UUID NOT NULL REFERENCES marketplace_conversations(id) ON DELETE CASCADE,
    sender_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    sender_role VARCHAR(8) NOT NULL CHECK (sender_role IN ('buyer', 'vendor', 'admin', 'system')),
    body TEXT NOT NULL,
    product_id UUID REFERENCES marketplace_products(id) ON DELETE SET NULL,
    order_id UUID REFERENCES marketplace_orders(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_mkt_msg_conv ON marketplace_messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS marketplace_reviews (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES marketplace_products(id) ON DELETE CASCADE,
    vendor_id UUID NOT NULL REFERENCES marketplace_vendors(id) ON DELETE CASCADE,
    order_id UUID REFERENCES marketplace_orders(id) ON DELETE SET NULL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    rating SMALLINT NOT NULL CHECK (rating BETWEEN 1 AND 5),
    comment VARCHAR(1000),
    vendor_reply VARCHAR(1000),
    is_hidden BOOLEAN NOT NULL DEFAULT false,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (product_id, user_id)
);

CREATE TABLE IF NOT EXISTS marketplace_favorites (
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    product_id UUID NOT NULL REFERENCES marketplace_products(id) ON DELETE CASCADE,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (user_id, product_id)
);

-- ---------------------------------------------------------------------------
-- House fellowships, meetings, attendance and Zoom
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS house_fellowships (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    description TEXT,
    leader_member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    leader_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    assistant_member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    address VARCHAR(255),
    area VARCHAR(120),
    city VARCHAR(80),
    latitude NUMERIC(9,6),
    longitude NUMERIC(9,6),
    meeting_day SMALLINT CHECK (meeting_day BETWEEN 0 AND 6),
    meeting_time TIME,
    meeting_frequency VARCHAR(10) NOT NULL DEFAULT 'weekly' CHECK (meeting_frequency IN ('weekly', 'biweekly', 'monthly')),
    capacity INTEGER,
    photo_media_id UUID REFERENCES media_files(id) ON DELETE SET NULL,
    join_mode VARCHAR(10) NOT NULL DEFAULT 'approval' CHECK (join_mode IN ('approval', 'open', 'closed')),
    default_meeting_link VARCHAR(500),
    status VARCHAR(10) NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_fellowships_church ON house_fellowships(church_id) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS fellowship_members (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    fellowship_id UUID NOT NULL REFERENCES house_fellowships(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID NOT NULL REFERENCES members(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    role VARCHAR(10) NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'assistant', 'host')),
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'left')),
    message VARCHAR(300),
    decided_by UUID REFERENCES users(id) ON DELETE SET NULL,
    decided_at TIMESTAMPTZ,
    joined_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    UNIQUE (fellowship_id, member_id)
);
CREATE INDEX IF NOT EXISTS idx_fmembers_member ON fellowship_members(member_id);

CREATE TABLE IF NOT EXISTS fellowship_meetings (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    fellowship_id UUID NOT NULL REFERENCES house_fellowships(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    title VARCHAR(150) NOT NULL,
    topic VARCHAR(300),
    scheduled_at TIMESTAMPTZ NOT NULL,
    duration_minutes INTEGER NOT NULL DEFAULT 60,
    mode VARCHAR(10) NOT NULL DEFAULT 'physical' CHECK (mode IN ('physical', 'online', 'hybrid')),
    location VARCHAR(255),
    provider VARCHAR(12) CHECK (provider IN ('zoom', 'google_meet', 'teams', 'youtube', 'other')),
    join_url VARCHAR(1000),
    passcode VARCHAR(40),
    zoom_meeting_id VARCHAR(40),
    host_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(10) NOT NULL DEFAULT 'scheduled' CHECK (status IN ('scheduled', 'live', 'ended', 'cancelled')),
    notes TEXT,
    attendance_count INTEGER NOT NULL DEFAULT 0,
    reminder_sent_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_fmeetings_fellowship ON fellowship_meetings(fellowship_id, scheduled_at DESC);
CREATE INDEX IF NOT EXISTS idx_fmeetings_upcoming ON fellowship_meetings(church_id, scheduled_at) WHERE status IN ('scheduled', 'live');

CREATE TABLE IF NOT EXISTS fellowship_attendance (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    meeting_id UUID NOT NULL REFERENCES fellowship_meetings(id) ON DELETE CASCADE,
    fellowship_id UUID NOT NULL REFERENCES house_fellowships(id) ON DELETE CASCADE,
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    member_id UUID REFERENCES members(id) ON DELETE CASCADE,
    guest_name VARCHAR(120),
    guest_phone VARCHAR(30),
    status VARCHAR(8) NOT NULL DEFAULT 'present' CHECK (status IN ('present', 'absent', 'excused')),
    method VARCHAR(8) NOT NULL DEFAULT 'leader' CHECK (method IN ('leader', 'self', 'online')),
    marked_by UUID REFERENCES users(id) ON DELETE SET NULL,
    checked_in_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fattendance_member ON fellowship_attendance(meeting_id, member_id) WHERE member_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS zoom_connections (
    user_id UUID PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
    church_id UUID REFERENCES churches(id) ON DELETE CASCADE,
    zoom_user_id VARCHAR(64) NOT NULL,
    zoom_email VARCHAR(160),
    zoom_name VARCHAR(160),
    access_token_enc TEXT NOT NULL,
    refresh_token_enc TEXT NOT NULL,
    expires_at TIMESTAMPTZ NOT NULL,
    scopes VARCHAR(500),
    connected_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_zoom_zoomuser ON zoom_connections(zoom_user_id);

CREATE TABLE IF NOT EXISTS zoom_oauth_states (
    state CHAR(43) PRIMARY KEY,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    return_to VARCHAR(300),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ---------------------------------------------------------------------------
-- Testimonies
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS testimonies (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
    member_id UUID REFERENCES members(id) ON DELETE SET NULL,
    author_name VARCHAR(120) NOT NULL,
    author_email VARCHAR(160),
    author_phone VARCHAR(30),
    is_anonymous BOOLEAN NOT NULL DEFAULT false,
    title VARCHAR(160) NOT NULL,
    body TEXT NOT NULL,
    category VARCHAR(40) NOT NULL DEFAULT 'general',
    media JSONB NOT NULL DEFAULT '[]',
    video_url VARCHAR(500),
    slug VARCHAR(80) NOT NULL UNIQUE,
    source VARCHAR(8) NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'website')),
    consent_publish BOOLEAN NOT NULL DEFAULT false,
    status VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'archived')),
    is_featured BOOLEAN NOT NULL DEFAULT false,
    show_on_website BOOLEAN NOT NULL DEFAULT true,
    reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
    reviewed_at TIMESTAMPTZ,
    review_note VARCHAR(300),
    view_count INTEGER NOT NULL DEFAULT 0,
    like_count INTEGER NOT NULL DEFAULT 0,
    share_count INTEGER NOT NULL DEFAULT 0,
    published_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_testimonies_list ON testimonies(church_id, status, published_at DESC) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS testimony_likes (
    testimony_id UUID NOT NULL REFERENCES testimonies(id) ON DELETE CASCADE,
    liker_key CHAR(64) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (testimony_id, liker_key)
);

-- ---------------------------------------------------------------------------
-- Church website (CMS) — content edited in the app, shown on the website
-- ---------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS website_settings (
    church_id UUID PRIMARY KEY REFERENCES churches(id) ON DELETE CASCADE,
    site_name VARCHAR(120),
    tagline VARCHAR(160),
    logo_media_id UUID REFERENCES media_files(id) ON DELETE SET NULL,
    hero JSONB NOT NULL DEFAULT '[]',
    welcome JSONB NOT NULL DEFAULT '{}',
    service_times JSONB NOT NULL DEFAULT '[]',
    live JSONB NOT NULL DEFAULT '{}',
    contact JSONB NOT NULL DEFAULT '{}',
    social JSONB NOT NULL DEFAULT '{}',
    sections JSONB NOT NULL DEFAULT '{"testimonies":true,"shop":true,"events":true,"blog":true,"give":true,"school":true,"fellowships":true}',
    announcement JSONB NOT NULL DEFAULT '{}',
    website_url VARCHAR(255),
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS website_content (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    module VARCHAR(20) NOT NULL CHECK (module IN ('page', 'ministry', 'school', 'blog', 'leadership', 'media', 'announcement')),
    slug VARCHAR(100) NOT NULL,
    title VARCHAR(160) NOT NULL,
    summary VARCHAR(400),
    body TEXT,
    cover_media_id UUID REFERENCES media_files(id) ON DELETE SET NULL,
    gallery JSONB NOT NULL DEFAULT '[]',
    links JSONB NOT NULL DEFAULT '[]',
    meta JSONB NOT NULL DEFAULT '{}',
    editor_user_ids UUID[] NOT NULL DEFAULT '{}',
    sort_order INTEGER NOT NULL DEFAULT 0,
    status VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
    published_at TIMESTAMPTZ,
    created_by UUID REFERENCES users(id) ON DELETE SET NULL,
    updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    deleted_at TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_website_content_slug ON website_content(church_id, module, slug) WHERE deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS website_submissions (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    content_id UUID REFERENCES website_content(id) ON DELETE CASCADE,
    module VARCHAR(20) NOT NULL,
    proposed JSONB NOT NULL,
    submitter_note VARCHAR(500),
    submitted_by UUID REFERENCES users(id) ON DELETE SET NULL,
    status VARCHAR(18) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected', 'changes_requested', 'withdrawn')),
    reviewer_id UUID REFERENCES users(id) ON DELETE SET NULL,
    review_note VARCHAR(500),
    reviewed_at TIMESTAMPTZ,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_website_subs ON website_submissions(church_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS website_messages (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    church_id UUID NOT NULL REFERENCES churches(id) ON DELETE CASCADE,
    name VARCHAR(120) NOT NULL,
    email VARCHAR(160) NOT NULL,
    phone VARCHAR(30),
    subject VARCHAR(160) NOT NULL,
    message TEXT NOT NULL,
    kind VARCHAR(12) NOT NULL DEFAULT 'contact' CHECK (kind IN ('contact', 'prayer', 'counselling')),
    status VARCHAR(10) NOT NULL DEFAULT 'new' CHECK (status IN ('new', 'read', 'replied', 'archived')),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    handled_by UUID REFERENCES users(id) ON DELETE SET NULL,
    handled_at TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_website_msgs ON website_messages(church_id, status, created_at DESC);
`;
