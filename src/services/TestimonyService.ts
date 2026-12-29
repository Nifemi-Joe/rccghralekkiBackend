// src/services/TestimonyService.ts
// Testimonies: members (in the app) and visitors (on the website) share what God
// has done — written, with photos, a short video or audio, or a YouTube link.
// Nothing is public until the church approves it. Approved testimonies show in
// the app feed and, if allowed, on the church website. Each has a share link.
import crypto from 'crypto';
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, bool, can, memberIdForUser, requiredText, text, url } from '@utils/routeHelpers';
import { mediaService, mediaUrl } from '@services/MediaService';
import { esc, notifyPermissionHolders, notifyUser } from '@services/Notify';

export const TESTIMONY_CATEGORIES = ['healing', 'provision', 'salvation', 'deliverance', 'career', 'family', 'academics', 'travel', 'protection', 'breakthrough', 'general'];

const youtubeId = (u: string | null): string | null => {
    if (!u) return null;
    const m = /(?:youtube\.com\/(?:watch\?v=|embed\/|shorts\/|live\/)|youtu\.be\/)([A-Za-z0-9_-]{11})/.exec(u);
    return m ? m[1] : null;
};

class TestimonyService {
    shape(t: any, viewer: { userId?: string | null; canModerate?: boolean; public?: boolean } = {}) {
        const media = (t.media || []).map((m: any) => ({ id: m.id, kind: m.kind, url: mediaUrl(m.id) }));
        const yt = youtubeId(t.video_url);
        const mine = !!viewer.userId && viewer.userId === t.user_id;
        return {
            id: t.id,
            slug: t.slug,
            title: t.title,
            body: t.body,
            excerpt: String(t.body || '').replace(/\s+/g, ' ').slice(0, 220),
            category: t.category,
            author_name: t.is_anonymous ? 'Anonymous' : t.author_name,
            is_anonymous: t.is_anonymous,
            author_photo: !t.is_anonymous && t.author_photo ? t.author_photo : null,
            media,
            cover_url: media.find((m: any) => m.kind === 'image')?.url || (yt ? `https://i.ytimg.com/vi/${yt}/hqdefault.jpg` : null),
            has_video: media.some((m: any) => m.kind === 'video') || !!t.video_url,
            video_url: t.video_url,
            youtube_id: yt,
            status: viewer.public ? undefined : t.status,
            is_featured: t.is_featured,
            show_on_website: viewer.public ? undefined : t.show_on_website,
            view_count: t.view_count,
            like_count: t.like_count,
            share_count: t.share_count,
            liked: !!t.liked,
            published_at: t.published_at,
            created_at: t.created_at,
            source: viewer.public ? undefined : t.source,
            is_mine: mine,
            // Contact details only for moderators (to follow up), never in the public feed
            author_email: viewer.canModerate ? t.author_email : undefined,
            author_phone: viewer.canModerate ? t.author_phone : undefined,
            extra: viewer.canModerate ? t.extra || {} : undefined,
            review_note: mine || viewer.canModerate ? t.review_note : undefined,
            consent_publish: viewer.public ? undefined : t.consent_publish,
        };
    }

    private async clean(churchId: string, input: any, existing?: any) {
        const mediaIds = input.mediaIds !== undefined ? await mediaService.assertOwned(input.mediaIds, churchId, 6) : (existing?.media || []).map((m: any) => m.id);
        const described = await mediaService.describe(mediaIds);
        const videoUrl = input.videoUrl !== undefined ? url(input.videoUrl, 500) : existing?.video_url ?? null;
        const category = input.category !== undefined ? (TESTIMONY_CATEGORIES.includes(String(input.category)) ? String(input.category) : 'general') : existing?.category || 'general';
        return {
            title: input.title !== undefined ? requiredText(input.title, 160, 'Title') : existing.title,
            body: input.body !== undefined ? requiredText(input.body, 10000, 'Your testimony') : existing.body,
            category,
            media: described.map((m) => ({ id: m.id, kind: m.kind })),
            videoUrl,
            isAnonymous: input.isAnonymous !== undefined ? bool(input.isAnonymous) : existing?.is_anonymous ?? false,
            consent: input.consentPublish !== undefined ? bool(input.consentPublish) : existing?.consent_publish ?? false,
        };
    }

    private async slug(title: string) {
        const base = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 60) || 'testimony';
        return `${base}-${crypto.randomBytes(3).toString('hex')}`;
    }

    async submitFromApp(a: Actor, input: any) {
        const c = await this.clean(a.churchId, input);
        if (!c.consent) throw new AppError('Tick the box to let the church share your testimony', 400);
        const { rows: me } = await pool.query(`SELECT first_name, last_name, email, phone FROM users WHERE id = $1`, [a.id]);
        const memberId = await memberIdForUser(a.id);
        const { rows } = await pool.query(
            `INSERT INTO testimonies (church_id, user_id, member_id, author_name, author_email, author_phone, is_anonymous, title, body, category, media, video_url, slug, source, consent_publish)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'app',$14) RETURNING *`,
            [a.churchId, a.id, memberId, `${me[0]?.first_name || ''} ${me[0]?.last_name || ''}`.trim() || 'Member', me[0]?.email || null, me[0]?.phone || null,
                c.isAnonymous, c.title, c.body, c.category, JSON.stringify(c.media), c.videoUrl, await this.slug(c.title), c.consent]
        );
        await notifyPermissionHolders(a.churchId, ['admin', 'super_admin', 'pastor'], 'New testimony to review', `"${c.title}"`, '/testimonies?tab=review');
        return this.shape(rows[0], { userId: a.id });
    }

    async submitFromWebsite(churchId: string, input: any) {
        const name = requiredText(input.name, 120, 'Your name');
        const email = text(input.email, 160);
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Email is not valid', 400);
        const phone = text(input.phone, 30);
        if (!email && !phone) throw new AppError('Give an email or phone number so the church can reach you', 400);
        const c = await this.clean(churchId, input);
        if (!c.consent) throw new AppError('Tick the box to let the church share your testimony', 400);
        const membership = ['First Timer', 'Member', 'Worker'].includes(input.membership) ? input.membership : null;
        const extra = {
            location: text(input.location, 160) || undefined,
            membership: membership || undefined,
            prayerRequest: text(input.prayerRequest, 3000) || undefined,
            contactMe: input.contactMe === 'No' ? 'No' : input.contactMe === 'Yes' ? 'Yes' : undefined,
        };
        const { rows } = await pool.query(
            `INSERT INTO testimonies (church_id, author_name, author_email, author_phone, is_anonymous, title, body, category, media, video_url, slug, source, consent_publish, extra)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'website',$12,$13) RETURNING id`,
            [churchId, name, email?.toLowerCase() || null, phone, c.isAnonymous, c.title, c.body, c.category, JSON.stringify(c.media), c.videoUrl, await this.slug(c.title), c.consent, JSON.stringify(extra)]
        );
        // "Further prayers/counselling" from the testimony form goes to the prayer team as well
        if (extra.prayerRequest) {
            await pool.query(
                `INSERT INTO website_messages (church_id, name, email, phone, subject, message, kind, data) VALUES ($1,$2,$3,$4,$5,$6,'prayer',$7)`,
                [churchId, name, email?.toLowerCase() || null, phone, `Prayer request with testimony: ${c.title}`.slice(0, 160), extra.prayerRequest, JSON.stringify({ contactMe: extra.contactMe || 'Yes', source: 'testimony' })]
            ).catch(() => undefined);
        }
        await notifyPermissionHolders(churchId, ['admin', 'super_admin', 'pastor'], 'New testimony from the website', `"${c.title}" by ${name}`, '/testimonies?tab=review');
        return { id: rows[0].id, message: 'Thank you! Your testimony has been received and will appear once the church has reviewed it.' };
    }

    async update(a: Actor, id: string, input: any) {
        const t = await this.row(a.churchId, id);
        const isMod = await can(a, 'testimonies', 'edit');
        if (t.user_id !== a.id && !isMod) throw new AppError('You can only edit your own testimony', 403);
        if (t.user_id === a.id && !isMod && t.status !== 'pending' && t.status !== 'rejected') throw new AppError('Approved testimonies can only be changed by the church office', 400);
        const c = await this.clean(a.churchId, input, t);
        const resubmit = t.status === 'rejected' && t.user_id === a.id && !isMod;
        const { rows } = await pool.query(
            `UPDATE testimonies SET title=$2, body=$3, category=$4, media=$5, video_url=$6, is_anonymous=$7, consent_publish=$8,
                    status = CASE WHEN $9 THEN 'pending' ELSE status END, updated_at=NOW() WHERE id=$1 RETURNING *`,
            [id, c.title, c.body, c.category, JSON.stringify(c.media), c.videoUrl, c.isAnonymous, c.consent, resubmit]
        );
        return this.shape(rows[0], { userId: a.id, canModerate: isMod });
    }

    async remove(a: Actor, id: string) {
        const t = await this.row(a.churchId, id);
        if (t.user_id !== a.id && !(await can(a, 'testimonies', 'delete'))) throw new AppError('You can only delete your own testimony', 403);
        await pool.query(`UPDATE testimonies SET deleted_at = NOW() WHERE id = $1`, [id]);
        return { deleted: true };
    }

    private async row(churchId: string, id: string) {
        const { rows } = await pool.query(`SELECT * FROM testimonies WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [id, churchId]);
        if (!rows[0]) throw new AppError('Testimony not found', 404);
        return rows[0];
    }

    async feed(a: Actor, f: { category?: string; q?: string; mine?: boolean; page?: number }) {
        const params: any[] = [a.churchId, a.id];
        // $2 (the viewer) is always referenced so the count query binds cleanly
        const where = [`t.church_id = $1`, `t.deleted_at IS NULL`, `$2::uuid IS NOT NULL`];
        if (f.mine) where.push(`t.user_id = $2`);
        else where.push(`t.status = 'approved'`);
        if (f.category && TESTIMONY_CATEGORIES.includes(f.category)) {
            params.push(f.category);
            where.push(`t.category = $${params.length}`);
        }
        if (f.q) {
            params.push(`%${f.q.toLowerCase()}%`);
            where.push(`(LOWER(t.title) LIKE $${params.length} OR LOWER(t.body) LIKE $${params.length})`);
        }
        const pageSize = 20;
        const pg = Math.max(1, f.page || 1);
        const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM testimonies t WHERE ${where.join(' AND ')}`, params)).rows[0].n;
        const { rows } = await pool.query(
            `SELECT t.*, m.profile_image_url AS author_photo,
                    EXISTS (SELECT 1 FROM testimony_likes l WHERE l.testimony_id = t.id AND l.liker_key = encode(sha256(('u:' || $2)::bytea), 'hex')) AS liked
               FROM testimonies t LEFT JOIN members m ON m.id = t.member_id
              WHERE ${where.join(' AND ')}
              ORDER BY ${f.mine ? 't.created_at DESC' : 't.is_featured DESC, t.published_at DESC'} LIMIT ${pageSize} OFFSET ${(pg - 1) * pageSize}`,
            params
        );
        return { testimonies: rows.map((r) => this.shape(r, { userId: a.id })), total, page: pg, pageSize, categories: TESTIMONY_CATEGORIES };
    }

    async get(a: Actor, id: string) {
        const t = await this.row(a.churchId, id);
        const isMod = await can(a, 'testimonies', 'view');
        if (t.status !== 'approved' && t.user_id !== a.id && !isMod) throw new AppError('Testimony not found', 404);
        if (t.status === 'approved' && t.user_id !== a.id) await pool.query(`UPDATE testimonies SET view_count = view_count + 1 WHERE id = $1`, [id]);
        const liked = await pool.query(`SELECT 1 FROM testimony_likes WHERE testimony_id = $1 AND liker_key = $2`, [id, this.likerKey(`u:${a.id}`)]);
        return { ...this.shape({ ...t, liked: liked.rowCount }, { userId: a.id, canModerate: isMod }), share_url: await this.shareUrl(a.churchId, t) };
    }

    private likerKey(raw: string) {
        return crypto.createHash('sha256').update(raw).digest('hex');
    }

    async toggleLike(churchId: string, id: string, rawKey: string) {
        const t = await pool.query(`SELECT id FROM testimonies WHERE id = $1 AND church_id = $2 AND status = 'approved' AND deleted_at IS NULL`, [id, churchId]);
        if (!t.rowCount) throw new AppError('Testimony not found', 404);
        const key = this.likerKey(rawKey);
        const del = await pool.query(`DELETE FROM testimony_likes WHERE testimony_id = $1 AND liker_key = $2`, [id, key]);
        if (!del.rowCount) await pool.query(`INSERT INTO testimony_likes (testimony_id, liker_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [id, key]);
        const { rows } = await pool.query(
            `UPDATE testimonies SET like_count = (SELECT COUNT(*) FROM testimony_likes WHERE testimony_id = $1) WHERE id = $1 RETURNING like_count`,
            [id]
        );
        return { liked: !del.rowCount, likeCount: rows[0].like_count };
    }

    async recordShare(churchId: string, id: string) {
        await pool.query(`UPDATE testimonies SET share_count = share_count + 1 WHERE id = $1 AND church_id = $2 AND status = 'approved'`, [id, churchId]);
        return { shared: true };
    }

    async shareUrl(churchId: string, t: any): Promise<string> {
        const ws = await pool.query(`SELECT website_url FROM website_settings WHERE church_id = $1`, [churchId]).catch(() => ({ rows: [] as any[] }));
        const site = ws.rows[0]?.website_url;
        if (site && t.show_on_website) return `${String(site).replace(/\/$/, '')}/testimonies/${t.slug}`;
        const { rows } = await pool.query(`SELECT slug FROM churches WHERE id = $1`, [churchId]);
        const base = String(process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/$/, '');
        return `${base}/t/${rows[0]?.slug}/${t.slug}`;
    }

    // ---- Moderation --------------------------------------------------------
    async queue(a: Actor, status = 'pending') {
        const st = ['pending', 'approved', 'rejected', 'archived'].includes(status) ? status : 'pending';
        const { rows } = await pool.query(
            `SELECT t.*, m.profile_image_url AS author_photo FROM testimonies t LEFT JOIN members m ON m.id = t.member_id
              WHERE t.church_id = $1 AND t.deleted_at IS NULL AND t.status = $2 ORDER BY t.created_at ${st === 'pending' ? 'ASC' : 'DESC'} LIMIT 300`,
            [a.churchId, st]
        );
        const counts = await pool.query(`SELECT status, COUNT(*)::int AS n FROM testimonies WHERE church_id = $1 AND deleted_at IS NULL GROUP BY status`, [a.churchId]);
        return { testimonies: rows.map((r) => this.shape(r, { userId: a.id, canModerate: true })), counts: Object.fromEntries(counts.rows.map((r) => [r.status, r.n])) };
    }

    async moderate(a: Actor, id: string, action: 'approve' | 'reject' | 'archive' | 'feature' | 'unfeature' | 'visibility', input: any = {}) {
        const t = await this.row(a.churchId, id);
        const note = text(input.note, 300);
        switch (action) {
            case 'approve':
                if (!t.consent_publish) throw new AppError('The author did not agree to publishing', 400);
                await pool.query(
                    `UPDATE testimonies SET status='approved', reviewed_by=$2, reviewed_at=NOW(), review_note=$3, is_featured=$4, show_on_website=$5,
                            published_at = COALESCE(published_at, NOW()), updated_at=NOW() WHERE id=$1`,
                    [id, a.id, note, bool(input.featured, t.is_featured), bool(input.showOnWebsite, true)]
                );
                break;
            case 'reject':
                await pool.query(`UPDATE testimonies SET status='rejected', reviewed_by=$2, reviewed_at=NOW(), review_note=$3, updated_at=NOW() WHERE id=$1`, [id, a.id, note]);
                break;
            case 'archive':
                await pool.query(`UPDATE testimonies SET status='archived', is_featured=false, updated_at=NOW() WHERE id=$1`, [id]);
                break;
            case 'visibility':
                if (input.showOnWebsite === undefined) throw new AppError('Say whether it shows on the website', 400);
                break;
            case 'feature':
            case 'unfeature':
                await pool.query(`UPDATE testimonies SET is_featured=$2, updated_at=NOW() WHERE id=$1`, [id, action === 'feature']);
                break;
        }
        if (input.showOnWebsite !== undefined && action !== 'approve') {
            await pool.query(`UPDATE testimonies SET show_on_website = $2 WHERE id = $1`, [id, bool(input.showOnWebsite)]);
        }
        if (action === 'approve' || action === 'reject') {
            const fresh = await this.row(a.churchId, id);
            const share = action === 'approve' ? await this.shareUrl(a.churchId, fresh) : null;
            const msg = action === 'approve' ? `Your testimony "${t.title}" is now published. Share it: ${share}` : `Your testimony "${t.title}" was not published${note ? `: ${note}` : ''}. You can edit it and send it again.`;
            await notifyUser(a.churchId, t.user_id, action === 'approve' ? 'Your testimony is published' : 'About your testimony', msg, {
                actionUrl: `/testimonies/${id}`,
                email: t.author_email ? { to: t.author_email, html: `<p>Hello ${esc(t.author_name)},</p><p>${esc(msg)}</p>` } : undefined,
            });
        }
        return this.shape(await this.row(a.churchId, id), { userId: a.id, canModerate: true });
    }

    // ---- Public (website) ---------------------------------------------------
    async publicList(churchId: string, f: { category?: string; featured?: boolean; page?: number; pageSize?: number }) {
        const params: any[] = [churchId];
        const where = [`church_id = $1`, `deleted_at IS NULL`, `status = 'approved'`, `show_on_website = true`];
        if (f.category && TESTIMONY_CATEGORIES.includes(f.category)) {
            params.push(f.category);
            where.push(`category = $${params.length}`);
        }
        if (f.featured) where.push(`is_featured = true`);
        const size = Math.min(30, Math.max(1, f.pageSize || 12));
        const pg = Math.max(1, f.page || 1);
        const total = (await pool.query(`SELECT COUNT(*)::int AS n FROM testimonies WHERE ${where.join(' AND ')}`, params)).rows[0].n;
        const { rows } = await pool.query(
            `SELECT * FROM testimonies WHERE ${where.join(' AND ')} ORDER BY is_featured DESC, published_at DESC LIMIT ${size} OFFSET ${(pg - 1) * size}`,
            params
        );
        return { testimonies: rows.map((r) => this.shape(r, { public: true })), total, page: pg, pageSize: size, categories: TESTIMONY_CATEGORIES };
    }

    async publicGet(churchId: string, slug: string) {
        const { rows } = await pool.query(
            `SELECT * FROM testimonies WHERE church_id = $1 AND slug = $2 AND status = 'approved' AND show_on_website = true AND deleted_at IS NULL`,
            [churchId, String(slug).slice(0, 80)]
        );
        if (!rows[0]) throw new AppError('Testimony not found', 404);
        await pool.query(`UPDATE testimonies SET view_count = view_count + 1 WHERE id = $1`, [rows[0].id]);
        return this.shape(rows[0], { public: true });
    }
}

export const testimonies = new TestimonyService();
