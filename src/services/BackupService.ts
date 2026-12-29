// src/services/BackupService.ts
// Encrypted backups to every available destination, so losing any single
// subscription (e.g. Zoho WorkDrive) never leaves you without backups
// (ISO 27001 A.8.13; 3-2-1 rule: your Postgres provider's own point-in-time
// recovery + S3-compatible storage + WorkDrive/local).
//
//   • Per church, nightly: all church data, secrets removed
//   • Platform, nightly: platform tables (pricing, payments, settlements,
//     revenue, provider status…) — secrets removed
//   • Format: JSON → gzip → AES-256-GCM with DATA_ENCRYPTION_KEY; each file is
//     decrypted and parsed before it is stored (restore test)
//   • Destinations: S3-compatible bucket, local disk, Zoho WorkDrive — every
//     one that is configured and healthy. A run succeeds if one destination works.
//   • Retention: BACKUP_RETENTION_DAYS (default 35) on S3/local
//
// Restore a file with:  npm run backup:decrypt -- <file.enc> [out.json]
import { backupSelectList } from '@utils/backupColumns';
import zlib from 'zlib';
import { promisify } from 'util';
import { pool } from '@config/database';
import logger from '@config/logger';
import { decryptBuffer, encryptBuffer, keyFingerprint, sha256Hex } from '@utils/crypto';
import { AppError } from '@utils/AppError';
import { availableDrivers, deleteObject, getObject, listObjects, putObject, StorageDriver } from '@services/FileStorage';
import { workDriveConfigured, zohoWorkDrive } from '@services/ZohoWorkDriveService';
import { providerHealth } from '@services/ProviderHealth';

const gzip = promisify(zlib.gzip);
const gunzip = promisify(zlib.gunzip);

const SECRET_COLUMN = /(password|secret|token|otp|recovery|pin_hash|api_key|_enc$)/i;
const SECRET_SETTING_KEY = /(secret|token|key|password)/i;
/** Platform tables are those without a church_id column. These are skipped: */
const PLATFORM_SKIP = new Set(['schema_migrations', 'campaign_public_content', 'user_mfa']);

export interface BackupDestinationResult {
    driver: StorageDriver | 'zoho_workdrive';
    ok: boolean;
    key?: string;
    externalId?: string;
    error?: string;
}

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;


export class BackupService {
    /** All platform tables (no church_id), secrets removed. */
    async exportPlatform(): Promise<{ payload: any; tables: Record<string, number> }> {
        const { rows: tableRows } = await pool.query(
            `SELECT t.table_name FROM information_schema.tables t
              WHERE t.table_schema = 'public' AND t.table_type = 'BASE TABLE'
                AND NOT EXISTS (SELECT 1 FROM information_schema.columns c WHERE c.table_schema = 'public' AND c.table_name = t.table_name AND c.column_name = 'church_id')
              ORDER BY t.table_name`
        );
        const data: Record<string, any[]> = {};
        const tables: Record<string, number> = {};
        for (const { table_name: table } of tableRows) {
            if (PLATFORM_SKIP.has(table)) continue;
            const sel = await backupSelectList(table);
            if (!sel.columns.length) continue;
            let { rows } = await pool.query(`SELECT ${sel.sql} FROM ${quoteIdent(table)}`);
            if (table === 'platform_settings') rows = rows.filter((r) => !SECRET_SETTING_KEY.test(String(r.key)));
            data[table] = rows;
            tables[table] = rows.length;
        }
        // Platform-wide finance tables that carry church_id but belong to the platform
        for (const table of ['payment_intents', 'provider_settlements', 'platform_revenue', 'subscription_payments', 'giving_payments']) {
            const exists = await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`, [table]);
            if (!exists.rowCount) continue;
            const sel = await backupSelectList(table);
            const { rows } = await pool.query(`SELECT ${sel.sql} FROM ${quoteIdent(table)}`);
            data[table] = rows;
            tables[table] = rows.length;
        }
        // Rows in church tables that belong to no church (platform audit entries,
        // platform notifications…) are in no church backup, so they go here.
        const { rows: churchTables } = await pool.query(
            `SELECT c.table_name FROM information_schema.columns c
               JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
              WHERE c.table_schema = 'public' AND c.column_name = 'church_id' AND t.table_type = 'BASE TABLE'
              ORDER BY c.table_name`
        );
        for (const { table_name: table } of churchTables) {
            if (data[table]) continue;
            const sel = await backupSelectList(table);
            if (!sel.columns.length) continue;
            const { rows } = await pool.query(`SELECT ${sel.sql} FROM ${quoteIdent(table)} WHERE church_id IS NULL`);
            if (!rows.length) continue;
            data[table] = rows;
            tables[table] = rows.length;
        }
        return { payload: { format: 'churchplus-platform-backup', version: 1, createdAt: new Date().toISOString(), tables, data }, tables };
    }

    private async encrypt(payload: any, expectFormat: string, expectChurch?: string) {
        const compressed = await gzip(Buffer.from(JSON.stringify(payload)), { level: 9 });
        const encrypted = encryptBuffer(compressed);
        // Restore test before anything is stored
        const check = JSON.parse((await gunzip(decryptBuffer(encrypted))).toString('utf8'));
        if (check?.format !== expectFormat || (expectChurch && check?.churchId !== expectChurch)) throw new Error('Backup self-test failed');
        return encrypted;
    }

    private async store(folder: string, fileName: string, encrypted: Buffer): Promise<BackupDestinationResult[]> {
        const results: BackupDestinationResult[] = [];
        for (const driver of availableDrivers()) {
            try {
                const o = await putObject(driver, `${folder}/${fileName}`, encrypted);
                results.push({ driver, ok: true, key: o.key });
            } catch (error: any) {
                results.push({ driver, ok: false, error: String(error.message).slice(0, 300) });
            }
        }
        if (workDriveConfigured() && providerHealth.isUsableSync('zoho_workdrive')) {
            try {
                const up = await zohoWorkDrive.uploadBackupFile(fileName, encrypted);
                results.push({ driver: 'zoho_workdrive', ok: true, externalId: up.resourceId });
            } catch (error: any) {
                results.push({ driver: 'zoho_workdrive', ok: false, error: String(error.message).slice(0, 300) });
            }
        }
        return results;
    }

    private async run(scope: 'church' | 'platform', churchId: string | null, trigger: 'scheduled' | 'manual', userId?: string) {
        const { rows } = await pool.query(
            `INSERT INTO backup_runs (church_id, scope, provider, trigger, status, key_fingerprint, created_by)
             VALUES ($1, $2, 'multi', $3, 'running', $4, $5) RETURNING id`,
            [churchId, scope, trigger, keyFingerprint(), userId || null]
        );
        const runId: string = rows[0].id;
        try {
            let payload: any;
            let tables: Record<string, number>;
            let fileName: string;
            let folder: string;
            const stamp = new Date().toISOString().replace(/[-:]/g, '').slice(0, 13);
            if (scope === 'church') {
                ({ payload, tables } = await zohoWorkDrive.exportChurch(churchId as string));
                const slug = (await pool.query(`SELECT COALESCE(slug, id::text) AS s FROM churches WHERE id = $1`, [churchId])).rows[0]?.s || churchId;
                fileName = `churchplus-${String(slug).replace(/[^a-z0-9-]/gi, '').slice(0, 40)}-${stamp}.json.gz.enc`;
                folder = `backups/churches/${churchId}`;
            } else {
                ({ payload, tables } = await this.exportPlatform());
                fileName = `churchplus-platform-${stamp}.json.gz.enc`;
                folder = 'backups/platform';
            }
            const encrypted = await this.encrypt(payload, scope === 'church' ? 'churchplus-backup' : 'churchplus-platform-backup', churchId || undefined);
            const destinations = await this.store(folder, fileName, encrypted);
            const ok = destinations.filter((d) => d.ok);
            if (!ok.length) {
                throw new Error(destinations.length
                    ? `Every destination failed: ${destinations.map((d) => `${d.driver}: ${d.error}`).join('; ')}`
                    : 'No backup destination is configured. Set STORAGE_S3_* (recommended) or STORAGE_LOCAL_ENABLED=true, or Zoho WorkDrive.');
            }
            const totalRows = Object.values(tables).reduce((a, b) => a + b, 0);
            await pool.query(
                `UPDATE backup_runs SET status = $7, provider = $8, file_name = $2, external_id = $3, size_bytes = $4, sha256 = $5,
                        row_count = $6, destinations = $9, error = $10, finished_at = NOW() WHERE id = $1`,
                [runId, fileName, ok.find((d) => d.externalId)?.externalId || ok[0].key || null, encrypted.length, sha256Hex(encrypted), totalRows,
                    ok.length === destinations.length ? 'succeeded' : 'partial', ok.map((d) => d.driver).join('+'), JSON.stringify(destinations),
                    ok.length === destinations.length ? null : destinations.filter((d) => !d.ok).map((d) => `${d.driver}: ${d.error}`).join('; ').slice(0, 500)]
            );
            logger.info(`Backup ${fileName}: ${ok.map((d) => d.driver).join(', ')} (${encrypted.length} bytes, ${totalRows} rows)`);
            return { runId, fileName, sizeBytes: encrypted.length, rows: totalRows, destinations };
        } catch (error: any) {
            await pool.query(`UPDATE backup_runs SET status = 'failed', error = $2, finished_at = NOW() WHERE id = $1`, [runId, String(error.message).slice(0, 500)]).catch(() => undefined);
            logger.error(`Backup (${scope} ${churchId || ''}) failed: ${error.message}`);
            throw error;
        }
    }

    backupChurch(churchId: string, trigger: 'scheduled' | 'manual' = 'scheduled', userId?: string) {
        return this.run('church', churchId, trigger, userId);
    }

    backupPlatform(trigger: 'scheduled' | 'manual' = 'scheduled', userId?: string) {
        return this.run('platform', null, trigger, userId);
    }

    /** Nightly: platform backup, then every active church, then retention. */
    async backupAll(): Promise<void> {
        if (process.env.BACKUP_ENABLED === 'false') return;
        await this.backupPlatform('scheduled').catch(() => undefined);
        // Every church that isn't deleted — including ones still finishing setup, which
        // already hold user (and sometimes member) data that must be recoverable.
        const { rows } = await pool.query(`SELECT id FROM churches WHERE deleted_at IS NULL`);
        let failed = 0;
        for (const c of rows) await this.backupChurch(c.id, 'scheduled').catch(() => { failed++; });
        await this.applyRetention().catch((e) => logger.warn(`Backup retention failed: ${e.message}`));
        if (failed) {
            await providerHealth.alertPlatform(`${failed} of ${rows.length} church backups failed tonight`, 'Open Platform → Backups to see the errors. Check STORAGE_S3_* credentials and DATA_ENCRYPTION_KEY.');
        }
    }

    async applyRetention(): Promise<number> {
        const days = Math.max(7, Number(process.env.BACKUP_RETENTION_DAYS || 35));
        const cutoff = Date.now() - days * 86_400_000;
        let removed = 0;
        for (const driver of availableDrivers()) {
            const objects = await listObjects(driver, 'backups').catch(() => []);
            // Always keep the newest 7 per folder, whatever their age
            const byFolder = new Map<string, Array<{ key: string; modified: Date }>>();
            for (const o of objects) {
                const folder = o.key.split('/').slice(0, -1).join('/');
                byFolder.set(folder, [...(byFolder.get(folder) || []), o]);
            }
            for (const list of byFolder.values()) {
                list.sort((a, b) => b.modified.getTime() - a.modified.getTime());
                for (const o of list.slice(7)) {
                    if (o.modified.getTime() < cutoff) {
                        await deleteObject(driver, o.key).catch(() => undefined);
                        removed++;
                    }
                }
            }
        }
        if (removed) logger.info(`Backup retention: removed ${removed} file(s) older than ${days} days`);
        return removed;
    }

    async listRuns(churchId: string | null, limit = 30) {
        const { rows } = await pool.query(
            `SELECT id, scope, trigger, status, provider, file_name, size_bytes, row_count, sha256, key_fingerprint, destinations, error, started_at, finished_at
               FROM backup_runs WHERE ($1::uuid IS NULL AND scope = 'platform') OR church_id = $1::uuid
              ORDER BY started_at DESC LIMIT $2`,
            [churchId, limit]
        );
        return rows;
    }

    async listAllRuns(limit = 100) {
        const { rows } = await pool.query(
            `SELECT b.id, b.scope, b.church_id, c.name AS church_name, b.trigger, b.status, b.provider, b.file_name, b.size_bytes, b.row_count,
                    b.destinations, b.error, b.started_at, b.finished_at
               FROM backup_runs b LEFT JOIN churches c ON c.id = b.church_id ORDER BY b.started_at DESC LIMIT $1`,
            [limit]
        );
        return rows;
    }

    /** The encrypted file from S3/local (platform admins only). */
    async downloadEncrypted(runId: string): Promise<{ fileName: string; body: Buffer }> {
        const { rows } = await pool.query(`SELECT file_name, destinations FROM backup_runs WHERE id = $1`, [runId]);
        const run = rows[0];
        if (!run) throw new AppError('Backup not found', 404);
        const dests: BackupDestinationResult[] = Array.isArray(run.destinations) ? run.destinations : [];
        for (const d of dests) {
            if (!d.ok || !d.key || (d.driver !== 's3' && d.driver !== 'local')) continue;
            try {
                return { fileName: run.file_name, body: await getObject(d.driver, d.key) };
            } catch (error: any) {
                logger.warn(`Backup download from ${d.driver} failed: ${error.message}`);
            }
        }
        throw new AppError('This backup is only in Zoho WorkDrive (or the copy is gone). Download it from WorkDrive.', 404);
    }
}

export const backupService = new BackupService();
