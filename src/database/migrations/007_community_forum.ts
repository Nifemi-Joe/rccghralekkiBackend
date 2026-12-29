// src/database/migrations/007_community_forum.ts
// Community forum shared by every church on the platform: categories, threads,
// replies, "helpful" votes, accepted answers and a report/moderation queue.
// Idempotent and additive.
export const MIGRATION_007_NAME = '007_community_forum';

export const MIGRATION_007_SQL = `
CREATE TABLE IF NOT EXISTS forum_categories (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    slug VARCHAR(60) NOT NULL UNIQUE,
    name VARCHAR(80) NOT NULL,
    description VARCHAR(255),
    icon VARCHAR(40),
    moderators_only BOOLEAN NOT NULL DEFAULT false,   -- only platform staff can start threads (announcements)
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS forum_threads (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    category_id UUID NOT NULL REFERENCES forum_categories(id) ON DELETE CASCADE,
    author_id UUID REFERENCES users(id) ON DELETE SET NULL,
    church_id UUID REFERENCES churches(id) ON DELETE SET NULL,
    title VARCHAR(160) NOT NULL,
    body TEXT NOT NULL,
    is_pinned BOOLEAN NOT NULL DEFAULT false,
    is_locked BOOLEAN NOT NULL DEFAULT false,
    solved_post_id UUID,
    reply_count INTEGER NOT NULL DEFAULT 0,
    vote_count INTEGER NOT NULL DEFAULT 0,
    view_count INTEGER NOT NULL DEFAULT 0,
    last_activity_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP,
    edited_at TIMESTAMP,
    deleted_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_forum_threads_cat ON forum_threads(category_id, is_pinned DESC, last_activity_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_forum_threads_activity ON forum_threads(last_activity_at DESC) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_forum_threads_author ON forum_threads(author_id);

CREATE TABLE IF NOT EXISTS forum_posts (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    thread_id UUID NOT NULL REFERENCES forum_threads(id) ON DELETE CASCADE,
    author_id UUID REFERENCES users(id) ON DELETE SET NULL,
    church_id UUID REFERENCES churches(id) ON DELETE SET NULL,
    body TEXT NOT NULL,
    vote_count INTEGER NOT NULL DEFAULT 0,
    edited_at TIMESTAMP,
    deleted_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_forum_posts_thread ON forum_posts(thread_id, created_at);
CREATE INDEX IF NOT EXISTS idx_forum_posts_author ON forum_posts(author_id);

CREATE TABLE IF NOT EXISTS forum_votes (
    target_type VARCHAR(10) NOT NULL CHECK (target_type IN ('thread', 'post')),
    target_id UUID NOT NULL,
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    PRIMARY KEY (target_type, target_id, user_id)
);

CREATE TABLE IF NOT EXISTS forum_reports (
    id UUID PRIMARY KEY DEFAULT uuid_generate_v4(),
    target_type VARCHAR(10) NOT NULL CHECK (target_type IN ('thread', 'post')),
    target_id UUID NOT NULL,
    reporter_id UUID REFERENCES users(id) ON DELETE SET NULL,
    reason VARCHAR(500) NOT NULL,
    status VARCHAR(12) NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'dismissed', 'removed')),
    resolved_by UUID REFERENCES users(id) ON DELETE SET NULL,
    resolved_at TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_forum_reports_open ON forum_reports(created_at) WHERE status = 'open';
CREATE UNIQUE INDEX IF NOT EXISTS uq_forum_reports_once ON forum_reports(target_type, target_id, reporter_id) WHERE status = 'open';

INSERT INTO forum_categories (slug, name, description, icon, moderators_only, sort_order) VALUES
  ('announcements',   'Announcements',          'Product news, releases and planned maintenance',           'megaphone',      true,  0),
  ('getting-started', 'Getting started',        'Setting up your church, inviting staff, first steps',       'rocket',         false, 1),
  ('people',          'Members & follow-up',    'Members, first timers, groups, families, follow-up',        'users',          false, 2),
  ('events',          'Events & attendance',    'Services, check-in, QR codes, attendance insights',          'calendar',       false, 3),
  ('finance',         'Giving & accounting',    'Offerings, online giving, the ledger, reports',             'wallet',         false, 4),
  ('communication',   'SMS, email & WhatsApp',  'Messaging units, sender IDs, campaigns, delivery',          'message-circle', false, 5),
  ('mobile',          'Mobile app',             'The iOS and Android app, member cards, push notifications', 'smartphone',     false, 6),
  ('ideas',           'Ideas & feature requests','Suggest improvements and vote on others',                  'lightbulb',      false, 7),
  ('general',         'General & ministry',     'Anything else: ministry practice, tips, introductions',     'coffee',         false, 8)
ON CONFLICT (slug) DO NOTHING;
`;
