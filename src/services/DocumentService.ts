// src/services/DocumentService.ts
// Church documents (minutes, policies, receipts…). The primary copy lives in
// our own storage (S3-compatible bucket and/or local disk); Zoho WorkDrive,
// when configured, gets a mirror copy. Documents stay downloadable if the
// WorkDrive subscription lapses.
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { deleteObject, getObject, putEverywhere, StorageDriver } from '@services/FileStorage';
import { zohoWorkDrive } from '@services/ZohoWorkDriveService';
import { providerHealth } from '@services/ProviderHealth';

export class DocumentService {
    async upload(churchId: string, file: { originalname: string; buffer: Buffer; mimetype: string }, userId?: string) {
        const safeName = file.originalname.replace(/[^\w.\- ()]/g, '_').slice(0, 150) || 'document';
        const id = crypto.randomUUID();
        const key = `documents/${churchId}/${id}-${safeName}`;
        const { stored, errors } = await putEverywhere(key, file.buffer, file.mimetype);

        const mirrors: any[] = stored.map((o) => ({ driver: o.driver, key: o.key }));
        let externalId: string | null = null;
        let permalink: string | null = null;
        if (process.env.ZOHO_WORKDRIVE_DOCS_FOLDER_ID && providerHealth.isUsableSync('zoho_workdrive')) {
            try {
                const up = await zohoWorkDrive.uploadDocumentFile(`${churchId.slice(0, 8)}-${Date.now()}-${safeName}`, file.buffer, file.mimetype);
                externalId = up.resourceId;
                permalink = up.permalink || null;
                mirrors.push({ driver: 'zoho_workdrive', externalId });
            } catch (error: any) {
                logger.warn(`WorkDrive mirror failed: ${error.message}`);
            }
        }
        if (!stored.length && !externalId) {
            throw new AppError(`Could not store the document: ${errors.map((e) => `${e.driver}: ${e.error}`).join('; ') || 'no storage is configured (set STORAGE_S3_* or STORAGE_LOCAL_ENABLED=true)'}`, 503);
        }
        const primary = stored[0];
        const { rows } = await pool.query(
            `INSERT INTO church_documents (id, church_id, file_name, mime_type, size_bytes, provider, external_id, permalink, uploaded_by,
                                           storage_driver, storage_key, sha256, mirrored_to)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
             RETURNING id, file_name, mime_type, size_bytes, provider, created_at`,
            [id, churchId, safeName, file.mimetype, file.buffer.length, primary?.driver || 'zoho_workdrive', externalId, permalink, userId || null,
                primary?.driver || null, primary?.key || null, primary?.sha256 || crypto.createHash('sha256').update(file.buffer).digest('hex'), JSON.stringify(mirrors)]
        );
        return { ...rows[0], storedIn: mirrors.map((m) => m.driver) };
    }

    async list(churchId: string) {
        const { rows } = await pool.query(
            `SELECT d.id, d.file_name, d.mime_type, d.size_bytes, d.provider, d.storage_driver, d.mirrored_to, d.permalink, d.created_at,
                    u.first_name || ' ' || u.last_name AS uploaded_by_name
               FROM church_documents d LEFT JOIN users u ON u.id = d.uploaded_by
              WHERE d.church_id = $1 AND d.deleted_at IS NULL ORDER BY d.created_at DESC LIMIT 500`,
            [churchId]
        );
        return rows;
    }

    /** Returns the bytes from our storage, or the WorkDrive link for older documents. */
    async download(churchId: string, id: string): Promise<{ fileName: string; mime: string; body?: Buffer; redirect?: string }> {
        const { rows } = await pool.query(`SELECT * FROM church_documents WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [id, churchId]);
        const d = rows[0];
        if (!d) throw new AppError('Document not found', 404);
        const copies: Array<{ driver: string; key?: string }> = Array.isArray(d.mirrored_to) ? d.mirrored_to : [];
        if (d.storage_driver && d.storage_key && !copies.some((c) => c.key === d.storage_key)) copies.unshift({ driver: d.storage_driver, key: d.storage_key });
        for (const c of copies) {
            if ((c.driver === 's3' || c.driver === 'local') && c.key) {
                try {
                    return { fileName: d.file_name, mime: d.mime_type || 'application/octet-stream', body: await getObject(c.driver as StorageDriver, c.key) };
                } catch (error: any) {
                    logger.warn(`Document ${id} not readable from ${c.driver}: ${error.message}`);
                }
            }
        }
        if (d.permalink) return { fileName: d.file_name, mime: d.mime_type, redirect: d.permalink };
        throw new AppError('The stored copy of this document could not be found', 404);
    }

    async remove(churchId: string, id: string) {
        const { rows } = await pool.query(
            `UPDATE church_documents SET deleted_at = NOW() WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL RETURNING mirrored_to, storage_driver, storage_key`,
            [id, churchId]
        );
        if (!rows[0]) throw new AppError('Document not found', 404);
        const copies: Array<{ driver: string; key?: string }> = Array.isArray(rows[0].mirrored_to) ? rows[0].mirrored_to : [];
        for (const c of copies) if ((c.driver === 's3' || c.driver === 'local') && c.key) await deleteObject(c.driver as StorageDriver, c.key).catch(() => undefined);
        return { deleted: true };
    }
}

export const documentService = new DocumentService();
