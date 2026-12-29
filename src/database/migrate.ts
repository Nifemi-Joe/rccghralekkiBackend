// src/database/migrate.ts
// Applies idempotent upgrade migrations and records them in schema_migrations.
// Runs automatically on boot (disable with RUN_MIGRATIONS=false) and can be run
// manually with `npm run migrate`.
import { pool } from '@config/database';
import logger from '@config/logger';
import { MIGRATION_004_NAME, MIGRATION_004_SQL } from './migrations/004_platform_upgrade';
import { MIGRATION_005_NAME, MIGRATION_005_SQL } from './migrations/005_ledger_payments_resilience';
import { MIGRATION_006_NAME, MIGRATION_006_SQL } from './migrations/006_mobile_app';
import { MIGRATION_007_NAME, MIGRATION_007_SQL } from './migrations/007_community_forum';
import { MIGRATION_008_NAME, MIGRATION_008_SQL } from './migrations/008_security_hardening';
import { MIGRATION_009_NAME, MIGRATION_009_SQL } from './migrations/009_marketplace_fellowship_website';
import { MIGRATION_010_NAME, MIGRATION_010_SQL } from './migrations/010_website_forms';
import { MIGRATION_011_NAME, MIGRATION_011_SQL } from './migrations/011_ministry_suite';

const MIGRATIONS: Array<{ name: string; sql: string }> = [
    { name: MIGRATION_004_NAME, sql: MIGRATION_004_SQL },
    { name: MIGRATION_005_NAME, sql: MIGRATION_005_SQL },
    { name: MIGRATION_006_NAME, sql: MIGRATION_006_SQL },
    { name: MIGRATION_007_NAME, sql: MIGRATION_007_SQL },
    { name: MIGRATION_008_NAME, sql: MIGRATION_008_SQL },
    { name: MIGRATION_009_NAME, sql: MIGRATION_009_SQL },
    { name: MIGRATION_010_NAME, sql: MIGRATION_010_SQL },
    { name: MIGRATION_011_NAME, sql: MIGRATION_011_SQL },
];

export async function runMigrations(): Promise<void> {
    const client = await pool.connect();
    try {
        await client.query(`
            CREATE TABLE IF NOT EXISTS schema_migrations (
                name VARCHAR(150) PRIMARY KEY,
                applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP
            )
        `);
        // Serialise concurrent boots (e.g. two Render instances)
        await client.query('SELECT pg_advisory_lock(774411)');
        for (const migration of MIGRATIONS) {
            // Statements are idempotent, so they are re-applied on every boot;
            // this lets later edits to the file (new IF NOT EXISTS columns) land.
            await client.query('BEGIN');
            try {
                await client.query(migration.sql);
                await client.query(
                    `INSERT INTO schema_migrations (name) VALUES ($1) ON CONFLICT (name) DO UPDATE SET applied_at = NOW()`,
                    [migration.name]
                );
                await client.query('COMMIT');
                logger.info(`Migration applied: ${migration.name}`);
            } catch (error) {
                await client.query('ROLLBACK');
                throw error;
            }
        }
    } finally {
        await client.query('SELECT pg_advisory_unlock(774411)').catch(() => undefined);
        client.release();
    }
}

if (require.main === module) {
    runMigrations()
        .then(() => {
            logger.info('Migrations complete');
            return pool.end();
        })
        .catch((error) => {
            logger.error('Migration failed', error);
            process.exit(1);
        });
}
