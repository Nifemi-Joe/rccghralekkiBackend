// src/database/migrations/010_website_forms.ts
// Church website forms (missions interest, school registration, mobile church
// reports, new member / member registration) and extra testimony details.
// Additive and idempotent.
export const MIGRATION_010_NAME = '010_website_forms';

export const MIGRATION_010_SQL = `
ALTER TABLE website_messages ADD COLUMN IF NOT EXISTS data JSONB NOT NULL DEFAULT '{}'::jsonb;
ALTER TABLE website_messages ALTER COLUMN email DROP NOT NULL;
ALTER TABLE website_messages ALTER COLUMN kind TYPE VARCHAR(30);
ALTER TABLE website_messages DROP CONSTRAINT IF EXISTS website_messages_kind_check;
ALTER TABLE website_messages ADD CONSTRAINT website_messages_kind_check CHECK (kind IN (
    'contact', 'prayer', 'counselling', 'missions', 'school_registration', 'mobile_church_report', 'new_member', 'member_registration'
));
CREATE INDEX IF NOT EXISTS idx_website_msgs_kind ON website_messages(church_id, kind, created_at DESC);

ALTER TABLE testimonies ADD COLUMN IF NOT EXISTS extra JSONB NOT NULL DEFAULT '{}'::jsonb;
`;
