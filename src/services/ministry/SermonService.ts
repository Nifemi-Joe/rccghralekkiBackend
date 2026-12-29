// src/services/ministry/SermonService.ts
// Sermon library: upload audio (or link it), add a YouTube video, and search by
// speaker, series or scripture. Published sermons with audio form a podcast
// feed (RSS with Apple/Spotify tags) that can be submitted to Spotify for
// Podcasters and Apple Podcasts Connect.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, apiPublicUrl, can, churchBySlug, requireCan, requiredText, text, uniqueSlug, url } from '@utils/routeHelpers';
import { esc } from '@services/Notify';
import { churchSettings, isoDate, logAction, saveSetting } from './common';

const ytId = (v?: string | null) => {
    if (!v) return null;
    const m = /(?:youtu\.be\/|v=|embed\/|shorts\/|live\/)([A-Za-z0-9_-]{11})/.exec(v);
    return m ? m[1] : /^[A-Za-z0-9_-]{11}$/.test(v) ? v : null;
};

class SermonService {
    async list(a: Actor | null, churchId: string, q: { q?: string; speaker?: string; series?: string; page?: number; publishedOnly?: boolean }) {
        const size = 24;
        const offset = (Math.max(1, q.page || 1) - 1) * size;
        const params: any[] = [churchId];
        let where = 's.church_id = $1';
        if (q.publishedOnly) where += ' AND s.is_published';
        if (q.q) {
            params.push(q.q);
            where += ` AND (to_tsvector('english', s.title || ' ' || COALESCE(s.speaker, '') || ' ' || COALESCE(s.series, '') || ' ' || COALESCE(s.scripture, '') || ' ' || COALESCE(s.description, '')) @@ plainto_tsquery('english', $${params.length})
                         OR s.title ILIKE '%' || $${params.length} || '%' OR s.scripture ILIKE '%' || $${params.length} || '%' OR s.speaker ILIKE '%' || $${params.length} || '%')`;
        }
        if (q.speaker) { params.push(q.speaker); where += ` AND s.speaker = $${params.length}`; }
        if (q.series) { params.push(q.series); where += ` AND s.series = $${params.length}`; }
        const { rows } = await pool.query(
            `SELECT s.*, COUNT(*) OVER() AS total FROM sermons s WHERE ${where} ORDER BY s.preached_on DESC, s.created_at DESC LIMIT ${size} OFFSET ${offset}`,
            params
        );
        const { rows: facets } = await pool.query(
            `SELECT (SELECT COALESCE(json_agg(DISTINCT speaker), '[]') FROM sermons WHERE church_id = $1 AND speaker IS NOT NULL ${q.publishedOnly ? 'AND is_published' : ''}) AS speakers,
                    (SELECT COALESCE(json_agg(DISTINCT series), '[]') FROM sermons WHERE church_id = $1 AND series IS NOT NULL ${q.publishedOnly ? 'AND is_published' : ''}) AS series`,
            [churchId]
        );
        return {
            sermons: rows.map(({ total, ...s }) => s), total: Number(rows[0]?.total || 0), page: q.page || 1, pageSize: size,
            speakers: facets[0].speakers, series: facets[0].series, canManage: a ? await can(a, 'sermons', 'create') : false,
        };
    }

    async get(churchId: string, idOrSlug: string, publishedOnly = true) {
        const { rows } = await pool.query(
            `SELECT * FROM sermons WHERE church_id = $1 AND (id::text = $2 OR slug = $2) ${publishedOnly ? 'AND is_published' : ''}`,
            [churchId, idOrSlug]
        );
        if (!rows[0]) throw new AppError('Sermon not found', 404);
        return rows[0];
    }

    async save(a: Actor, body: any, id?: string) {
        await requireCan(a, 'sermons', id ? 'edit' : 'create');
        let audioUrl = url(body.audioUrl, 1000);
        let audioBytes: number | null = null;
        const audioMediaId = /^[0-9a-f-]{36}$/i.test(String(body.audioMediaId || '')) ? body.audioMediaId : null;
        if (audioMediaId) {
            const { rows } = await pool.query(`SELECT id, kind, size_bytes FROM media_files WHERE id = $1 AND church_id = $2`, [audioMediaId, a.churchId]);
            if (!rows[0] || rows[0].kind !== 'audio') throw new AppError('Upload an audio file (MP3 or M4A) for the sermon', 400);
            audioUrl = apiPublicUrl(`/api/v1/media/${audioMediaId}`);
            audioBytes = Number(rows[0].size_bytes) || null;
        }
        const videoUrl = url(body.videoUrl, 1000);
        const tags = Array.isArray(body.tags) ? body.tags.map((t: any) => text(t, 40)).filter(Boolean).slice(0, 12) : [];
        const title = requiredText(body.title, 200, 'Title');
        const vals = [title, text(body.speaker, 150), text(body.series, 150), text(body.scripture, 200), isoDate(body.preachedOn || new Date().toISOString().slice(0, 10), 'Date preached'),
            text(body.description, 6000), audioUrl, audioMediaId, audioBytes, videoUrl, ytId(body.videoUrl || body.youtubeId), url(body.coverUrl, 1000) || (body.coverUrl?.startsWith('/api/v1/media/') ? body.coverUrl : null),
            body.durationSeconds ? Math.max(0, Math.floor(Number(body.durationSeconds))) : null, JSON.stringify(tags), body.isPublished !== false];
        if (id) {
            const { rows } = await pool.query(
                `UPDATE sermons SET title=$1, speaker=$2, series=$3, scripture=$4, preached_on=$5, description=$6, audio_url=$7, audio_media_id=$8, audio_bytes=COALESCE($9, audio_bytes),
                        video_url=$10, youtube_id=$11, cover_url=$12, duration_seconds=$13, tags=$14, is_published=$15, updated_at=NOW() WHERE id=$16 AND church_id=$17 RETURNING *`,
                [...vals, id, a.churchId]
            );
            if (!rows[0]) throw new AppError('Sermon not found', 404);
            return rows[0];
        }
        const slug = await uniqueSlug('sermons', title, a.churchId);
        const { rows } = await pool.query(
            `INSERT INTO sermons (title, speaker, series, scripture, preached_on, description, audio_url, audio_media_id, audio_bytes, video_url, youtube_id, cover_url, duration_seconds, tags, is_published, church_id, slug, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) RETURNING *`,
            [...vals, a.churchId, slug, a.id]
        );
        await logAction(a, 'create', 'sermon', rows[0].id, `Added sermon ${title}`);
        return rows[0];
    }

    async remove(a: Actor, id: string) {
        await requireCan(a, 'sermons', 'delete');
        await pool.query(`DELETE FROM sermons WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        return { ok: true };
    }

    async play(churchId: string, id: string) {
        await pool.query(`UPDATE sermons SET plays = plays + 1 WHERE id = $1 AND church_id = $2`, [id, churchId]);
        return { ok: true };
    }

    async podcastSettings(churchId: string) {
        const s = await churchSettings(churchId);
        return { title: s.podcast?.title || `${s.__name} Sermons`, author: s.podcast?.author || s.__name, email: s.podcast?.email || null, description: s.podcast?.description || `Messages from ${s.__name}.`, category: s.podcast?.category || 'Religion & Spirituality', subcategory: s.podcast?.subcategory || 'Christianity', coverUrl: s.podcast?.coverUrl || null, explicit: false, language: s.podcast?.language || 'en' };
    }

    async savePodcastSettings(a: Actor, body: any) {
        await requireCan(a, 'sermons', 'edit');
        const v = { title: text(body.title, 150), author: text(body.author, 150), email: text(body.email, 200), description: text(body.description, 2000), category: 'Religion & Spirituality', subcategory: 'Christianity', coverUrl: url(body.coverUrl, 1000), language: text(body.language, 8) || 'en' };
        await saveSetting(a.churchId, 'podcast', v);
        return this.podcastSettings(a.churchId);
    }

    /** RSS 2.0 + iTunes namespace. Only published sermons with audio. */
    async feedXml(slug: string): Promise<string> {
        const church = await churchBySlug(slug);
        const p = await this.podcastSettings(church.id);
        const { rows } = await pool.query(`SELECT * FROM sermons WHERE church_id = $1 AND is_published AND audio_url IS NOT NULL ORDER BY preached_on DESC LIMIT 300`, [church.id]);
        const self = apiPublicUrl(`/api/v1/podcast/${encodeURIComponent(slug)}.xml`);
        const site = church.website || apiPublicUrl('/');
        const cover = p.coverUrl || church.logo_url || '';
        const dur = (s: number | null) => (s ? `${Math.floor(s / 3600)}:${String(Math.floor((s % 3600) / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}` : '');
        const items = rows.map((s) => `
    <item>
      <title>${esc(s.title)}</title>
      <itunes:author>${esc(s.speaker || p.author)}</itunes:author>
      <description><![CDATA[${(s.description || '').replace(/]]>/g, ']] >')}${s.scripture ? `\n\nScripture: ${s.scripture}` : ''}]]></description>
      <itunes:summary>${esc((s.description || s.title).slice(0, 3900))}</itunes:summary>
      <enclosure url="${esc(s.audio_url)}" length="${s.audio_bytes || 0}" type="${/\.m4a($|\?)/i.test(s.audio_url) ? 'audio/x-m4a' : 'audio/mpeg'}"/>
      <guid isPermaLink="false">${esc(s.id)}</guid>
      <pubDate>${new Date(s.preached_on).toUTCString()}</pubDate>
      ${s.duration_seconds ? `<itunes:duration>${dur(s.duration_seconds)}</itunes:duration>` : ''}
      ${s.cover_url && /^https?:/.test(s.cover_url) ? `<itunes:image href="${esc(s.cover_url)}"/>` : ''}
      <itunes:explicit>false</itunes:explicit>
    </item>`).join('');
        return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom" xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>${esc(p.title)}</title>
    <link>${esc(site)}</link>
    <atom:link href="${esc(self)}" rel="self" type="application/rss+xml"/>
    <language>${esc(p.language)}</language>
    <description>${esc(p.description)}</description>
    <itunes:author>${esc(p.author)}</itunes:author>
    <itunes:summary>${esc(p.description)}</itunes:summary>
    ${p.email ? `<itunes:owner><itunes:name>${esc(p.author)}</itunes:name><itunes:email>${esc(p.email)}</itunes:email></itunes:owner>` : ''}
    ${cover ? `<itunes:image href="${esc(cover)}"/><image><url>${esc(cover)}</url><title>${esc(p.title)}</title><link>${esc(site)}</link></image>` : ''}
    <itunes:category text="${esc(p.category)}"><itunes:category text="${esc(p.subcategory)}"/></itunes:category>
    <itunes:explicit>false</itunes:explicit>
    <itunes:type>episodic</itunes:type>${items}
  </channel>
</rss>`;
    }
}

export const sermons = new SermonService();
