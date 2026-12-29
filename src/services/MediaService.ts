// src/services/MediaService.ts
// Images, short videos and audio uploaded for products, testimonies, house
// fellowships and the church website. Bytes are checked (fileSafety) and kept
// in our own storage (R2 and/or the private local folder); they are served
// through GET /media/:id, never as static files.
import crypto from 'crypto';
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { assertSafeFile, FileKind, MIME_FOR } from '@utils/fileSafety';
import { getObject, putEverywhere, StorageDriver } from '@services/FileStorage';

export type MediaKind = 'image' | 'video' | 'audio';

const KINDS: Record<MediaKind, FileKind[]> = {
    image: ['png', 'jpeg', 'webp', 'gif'],
    video: ['mp4', 'webm'],
    audio: ['mp3', 'mp4'],
};

export const MAX_BYTES: Record<MediaKind, number> = {
    image: 8 * 1024 * 1024,
    video: Number(process.env.MEDIA_VIDEO_MAX_MB || 80) * 1024 * 1024,
    audio: 25 * 1024 * 1024,
};

const PURPOSES = ['general', 'product', 'vendor', 'testimony', 'fellowship', 'website', 'chat'];

export interface MediaRow {
    id: string;
    kind: MediaKind;
    mime_type: string;
    size_bytes: number;
    url: string;
}

export const mediaUrl = (id: string | null | undefined): string | null => (id ? `/api/v1/media/${id}` : null);

// Small in-memory cache for hot images (logos, banners). Videos are not cached.
const cache = new Map<string, { buf: Buffer; at: number }>();
const CACHE_MAX_ITEMS = 200;
const CACHE_MAX_ITEM_BYTES = 2 * 1024 * 1024;

class MediaService {
    async upload(
        input: { churchId: string | null; userId: string | null; purpose?: string },
        file: { originalname: string; buffer: Buffer; mimetype: string }
    ): Promise<MediaRow> {
        const purpose = PURPOSES.includes(String(input.purpose)) ? String(input.purpose) : 'general';
        const kindOf = (fk: FileKind): MediaKind | null =>
            (['png', 'jpeg', 'webp', 'gif'] as FileKind[]).includes(fk) ? 'image' : fk === 'webm' || fk === 'mp4' ? 'video' : fk === 'mp3' ? 'audio' : null;
        const allowed = Array.from(new Set([...KINDS.image, ...KINDS.video, ...KINDS.audio]));
        const fk = await assertSafeFile(file.buffer, file.originalname, allowed);
        let kind = kindOf(fk);
        // .m4a is an MP4 container with audio only
        if (fk === 'mp4' && /\.m4a$/i.test(file.originalname)) kind = 'audio';
        if (!kind) throw new AppError('Unsupported file type', 400);
        if (file.buffer.length > MAX_BYTES[kind]) {
            throw new AppError(`That ${kind} is too large. The limit is ${Math.round(MAX_BYTES[kind] / 1024 / 1024)} MB${kind === 'video' ? ' — for longer videos, upload to YouTube and paste the link instead' : ''}.`, 413);
        }
        const mime = fk === 'mp4' && kind === 'audio' ? 'audio/mp4' : MIME_FOR[fk] || 'application/octet-stream';
        const id = crypto.randomUUID();
        const ext = (file.originalname.split('.').pop() || fk).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 5);
        const key = `media/${input.churchId || 'platform'}/${purpose}/${id}.${ext}`;
        const { stored, errors } = await putEverywhere(key, file.buffer, mime);
        if (!stored.length) {
            throw new AppError(`Could not store the file: ${errors.map((e) => `${e.driver}: ${e.error}`).join('; ') || 'no storage is configured (set STORAGE_S3_* or STORAGE_LOCAL_ENABLED=true)'}`, 503);
        }
        const sha = crypto.createHash('sha256').update(file.buffer).digest('hex');
        await pool.query(
            `INSERT INTO media_files (id, church_id, owner_user_id, kind, mime_type, size_bytes, original_name, purpose, storage_driver, storage_key, sha256)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
            [id, input.churchId, input.userId, kind, mime, file.buffer.length, file.originalname.slice(0, 200), purpose, stored[0].driver, stored[0].key, sha]
        );
        return { id, kind, mime_type: mime, size_bytes: file.buffer.length, url: mediaUrl(id)! };
    }

    async read(id: string): Promise<{ buf: Buffer; mime: string; sha256: string; kind: MediaKind; isPublic: boolean; churchId: string | null }> {
        const { rows } = await pool.query(
            `SELECT kind, mime_type, storage_driver, storage_key, sha256, is_public, church_id FROM media_files WHERE id = $1 AND deleted_at IS NULL`,
            [id]
        );
        const m = rows[0];
        if (!m) throw new AppError('Not found', 404);
        const hit = cache.get(id);
        let buf: Buffer;
        if (hit) {
            buf = hit.buf;
        } else {
            buf = await getObject(m.storage_driver as StorageDriver, m.storage_key);
            if (buf.length <= CACHE_MAX_ITEM_BYTES) {
                if (cache.size >= CACHE_MAX_ITEMS) cache.delete(cache.keys().next().value as string);
                cache.set(id, { buf, at: Date.now() });
            }
        }
        return { buf, mime: m.mime_type, sha256: m.sha256, kind: m.kind, isPublic: m.is_public, churchId: m.church_id };
    }

    /** All ids must be media of this church (or platform media). Returns them de-duplicated, in order. */
    async assertOwned(ids: unknown, churchId: string, max = 10, kinds?: MediaKind[]): Promise<string[]> {
        if (ids === undefined || ids === null) return [];
        if (!Array.isArray(ids)) throw new AppError('Media must be a list', 400);
        const clean = Array.from(new Set(ids.map(String))).slice(0, max);
        if (!clean.length) return [];
        if (clean.some((i) => !/^[0-9a-f-]{36}$/i.test(i))) throw new AppError('Invalid media id', 400);
        const { rows } = await pool.query(
            `SELECT id, kind FROM media_files WHERE id = ANY($1::uuid[]) AND (church_id = $2 OR church_id IS NULL) AND deleted_at IS NULL`,
            [clean, churchId]
        );
        if (rows.length !== clean.length) throw new AppError('One of the files was not found — upload it again', 400);
        if (kinds && rows.some((r) => !kinds.includes(r.kind))) throw new AppError(`Only ${kinds.join('/')} files can be used here`, 400);
        return clean;
    }

    async describe(ids: string[]): Promise<Array<{ id: string; kind: MediaKind; url: string; mime: string }>> {
        if (!ids?.length) return [];
        const { rows } = await pool.query(`SELECT id, kind, mime_type FROM media_files WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL`, [ids]);
        const byId = new Map(rows.map((r) => [r.id, r]));
        return ids.filter((i) => byId.has(i)).map((i) => ({ id: i, kind: byId.get(i)!.kind, url: mediaUrl(i)!, mime: byId.get(i)!.mime_type }));
    }
}

export const mediaService = new MediaService();
