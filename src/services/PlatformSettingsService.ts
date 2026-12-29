// src/services/PlatformSettingsService.ts
import { pool } from '@config/database';

const cache = new Map<string, { value: any; expires: number }>();

export class PlatformSettingsService {
    async get<T>(key: string, fallback: T): Promise<T> {
        const hit = cache.get(key);
        if (hit && hit.expires > Date.now()) return hit.value as T;
        try {
            const { rows } = await pool.query(`SELECT value FROM platform_settings WHERE key = $1`, [key]);
            const value = rows[0] ? rows[0].value : fallback;
            cache.set(key, { value, expires: Date.now() + 30_000 });
            return value as T;
        } catch {
            return fallback;
        }
    }

    async set(key: string, value: any, userId?: string): Promise<void> {
        await pool.query(
            `INSERT INTO platform_settings (key, value, updated_by, updated_at) VALUES ($1, $2::jsonb, $3, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [key, JSON.stringify(value), userId || null]
        );
        cache.delete(key);
    }
}

export const platformSettings = new PlatformSettingsService();
