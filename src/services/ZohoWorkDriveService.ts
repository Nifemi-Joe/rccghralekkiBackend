// src/services/ZohoWorkDriveService.ts
// Zoho WorkDrive as ONE destination for encrypted backups and a mirror for
// church documents. BackupService and DocumentService decide what goes where,
// so nothing is lost if the WorkDrive subscription is not renewed.
// exportChurch() builds the per-church export used by every backup.
//
// Backup format: JSON → gzip → AES-256-GCM (DATA_ENCRYPTION_KEY). Before
// uploading, the file is decrypted and parsed in memory to prove it restores.
// Secrets (password hashes, MFA secrets, tokens, OTPs) are never included.
// Restore with:  npm run backup:decrypt -- <file.enc> [out.json]
//
// Env: ZOHO_WORKDRIVE_BACKUP_FOLDER_ID   folder id for backups (Team Folder recommended)
//      ZOHO_WORKDRIVE_DOCS_FOLDER_ID     folder id for uploaded church documents (optional)
//      BACKUP_ENABLED=false              to switch off the nightly backup
import { backupSelectList } from '@utils/backupColumns';
import { pool } from '@config/database';
import { zohoDomains, zohoOAuthConfigured, zohoRequest } from '@config/zoho';
import { AppError } from '@utils/AppError';


const SECRET_COLUMN = /(password|secret|token|otp|recovery|pin_hash|api_key)/i;
const SKIP_TABLES = new Set(['campaign_public_content', 'schema_migrations', 'platform_settings']);
/** Child tables without church_id, exported through their parent. */
const CHILD_TABLES: Array<{ table: string; parent: string; fk: string }> = [
    { table: 'group_members', parent: 'groups', fk: 'group_id' },
    { table: 'family_members', parent: 'families', fk: 'family_id' },
];

export const workDriveConfigured = (): boolean => zohoOAuthConfigured() && Boolean(process.env.ZOHO_WORKDRIVE_BACKUP_FOLDER_ID);

const quoteIdent = (name: string) => `"${name.replace(/"/g, '""')}"`;


export class ZohoWorkDriveService {
    /** Builds the church export (secrets removed). */
    async exportChurch(churchId: string): Promise<{ payload: any; tables: Record<string, number> }> {
        const { rows: tableRows } = await pool.query(
            `SELECT c.table_name FROM information_schema.columns c
               JOIN information_schema.tables t ON t.table_name = c.table_name AND t.table_schema = c.table_schema
              WHERE c.table_schema = 'public' AND c.column_name = 'church_id' AND t.table_type = 'BASE TABLE'
              ORDER BY c.table_name`
        );
        const data: Record<string, any[]> = {};
        const tables: Record<string, number> = {};
        for (const { table_name: table } of tableRows) {
            if (SKIP_TABLES.has(table)) continue;
            const sel = await backupSelectList(table);
            if (!sel.columns.length) continue;
            const { rows } = await pool.query(`SELECT ${sel.sql} FROM ${quoteIdent(table)} WHERE church_id = $1`, [churchId]);
            data[table] = rows;
            tables[table] = rows.length;
        }
        // The church row itself
        const churchSel = await backupSelectList('churches');
        data.churches = (await pool.query(`SELECT ${churchSel.sql} FROM churches WHERE id = $1`, [churchId])).rows;
        tables.churches = data.churches.length;

        for (const child of CHILD_TABLES) {
            const exists = await pool.query(`SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = $1`, [child.table]);
            if (!exists.rowCount) continue;
            const childSel = await backupSelectList(child.table, 'c');
            const { rows } = await pool.query(
                `SELECT ${childSel.sql} FROM ${quoteIdent(child.table)} c
                   JOIN ${quoteIdent(child.parent)} p ON p.id = c.${quoteIdent(child.fk)} WHERE p.church_id = $1`,
                [churchId]
            );
            data[child.table] = rows;
            tables[child.table] = rows.length;
        }
        return {
            payload: { format: 'churchplus-backup', version: 1, churchId, createdAt: new Date().toISOString(), tables, data },
            tables,
        };
    }

    /** Uploads an already-encrypted backup file (BackupService decides when). */
    async uploadBackupFile(fileName: string, encrypted: Buffer): Promise<{ resourceId: string; permalink?: string }> {
        if (!workDriveConfigured()) throw new AppError('Zoho WorkDrive backups are not configured (ZOHO_WORKDRIVE_BACKUP_FOLDER_ID)', 400);
        return this.upload(process.env.ZOHO_WORKDRIVE_BACKUP_FOLDER_ID as string, fileName, encrypted, 'application/octet-stream');
    }

    /** Mirrors a church document into WorkDrive (DocumentService keeps the primary copy). */
    async uploadDocumentFile(fileName: string, content: Buffer, mime: string): Promise<{ resourceId: string; permalink?: string }> {
        const folder = process.env.ZOHO_WORKDRIVE_DOCS_FOLDER_ID;
        if (!zohoOAuthConfigured() || !folder) throw new AppError('Zoho WorkDrive documents folder is not configured (ZOHO_WORKDRIVE_DOCS_FOLDER_ID)', 400);
        return this.upload(folder, fileName, content, mime);
    }

    private async upload(parentId: string, fileName: string, content: Buffer, mime: string): Promise<{ resourceId: string; permalink?: string }> {
        const form = new FormData();
        form.append('filename', fileName);
        form.append('parent_id', parentId);
        form.append('override-name-exist', 'false');
        form.append('content', new Blob([new Uint8Array(content)], { type: mime }), fileName);
        const data = await zohoRequest<any>('POST', `${zohoDomains().apis}/workdrive/api/v1/upload`, { multipart: form, timeoutMs: 120000 });
        const attrs = data?.data?.[0]?.attributes || {};
        const resourceId = attrs.resource_id || data?.data?.[0]?.id;
        if (!resourceId) throw new Error('WorkDrive did not return a file id');
        return { resourceId: String(resourceId), permalink: attrs.Permalink || attrs.permalink };
    }
}

export const zohoWorkDrive = new ZohoWorkDriveService();
