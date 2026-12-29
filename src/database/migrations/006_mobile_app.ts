// src/database/migrations/006_mobile_app.ts
// Mobile app support: push-notification devices and push tracking.
// Idempotent and additive.
export const MIGRATION_006_NAME = '006_mobile_app';

export const MIGRATION_006_SQL = `
CREATE TABLE IF NOT EXISTS device_push_tokens (
    token VARCHAR(255) PRIMARY KEY,               -- ExponentPushToken[...]
    user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    church_id UUID REFERENCES churches(id) ON DELETE CASCADE,
    platform VARCHAR(10) NOT NULL CHECK (platform IN ('ios', 'android')),
    device_name VARCHAR(120),
    app_version VARCHAR(30),
    last_seen_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
    created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS idx_device_push_tokens_user ON device_push_tokens(user_id);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS pushed_at TIMESTAMP;
-- Don't push the backlog that existed before the app was installed
UPDATE notifications SET pushed_at = COALESCE(pushed_at, created_at) WHERE pushed_at IS NULL AND created_at < NOW() - INTERVAL '10 minutes';
CREATE INDEX IF NOT EXISTS idx_notifications_unpushed ON notifications(created_at) WHERE pushed_at IS NULL;
`;
