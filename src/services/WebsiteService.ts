// src/services/WebsiteService.ts
// The church website is a separate site that reads its content from ChurchOS.
// Admins edit pages here; ministry leaders (editors) send changes — text, photos,
// links — which an admin approves before they appear on the website.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, bool, can, requiredText, slugify, text, siteLink, uniqueSlug, url } from '@utils/routeHelpers';
import { mediaService, mediaUrl } from '@services/MediaService';
import { esc, notifyPermissionHolders, notifyUser } from '@services/Notify';

export const CONTENT_MODULES = ['page', 'ministry', 'school', 'blog', 'leadership', 'media', 'announcement'] as const;
export type ContentModule = (typeof CONTENT_MODULES)[number];

export const MODULE_LABELS: Record<ContentModule, string> = {
    page: 'Pages (About, Beliefs, Pastorate…)',
    ministry: 'Ministries & departments',
    school: 'Sunday School & lessons',
    blog: 'Blog & messages',
    leadership: 'Leadership',
    media: 'Media (sermons, videos, albums)',
    announcement: 'Announcements',
};

const isModule = (m: any): m is ContentModule => (CONTENT_MODULES as readonly string[]).includes(m);

class WebsiteService {
    // ---- Settings ---------------------------------------------------------
    async settings(churchId: string) {
        const { rows } = await pool.query(`SELECT * FROM website_settings WHERE church_id = $1`, [churchId]);
        const { rows: c } = await pool.query(`SELECT name, slug, logo_url, email, phone, address_line1, city, state FROM churches WHERE id = $1`, [churchId]);
        const s = rows[0] || {
            church_id: churchId, site_name: null, tagline: null, logo_media_id: null, hero: [], welcome: {}, service_times: [], live: {}, contact: {}, social: {},
            sections: { testimonies: true, shop: true, events: true, blog: true, give: true, school: true, fellowships: true }, announcement: {}, website_url: null,
        };
        return {
            ...s,
            site_name: s.site_name || c[0]?.name,
            logo_url: mediaUrl(s.logo_media_id) || c[0]?.logo_url || null,
            hero: (s.hero || []).map((h: any) => ({ ...h, image_url: mediaUrl(h.mediaId) })),
            church: { name: c[0]?.name, slug: c[0]?.slug },
            contact: { email: c[0]?.email, phone: c[0]?.phone, address: [c[0]?.address_line1, c[0]?.city, c[0]?.state].filter(Boolean).join(', '), ...(s.contact || {}) },
        };
    }

    async saveSettings(a: Actor, input: any) {
        const cur = await this.settings(a.churchId);
        const hero = input.hero !== undefined ? await this.cleanHero(a.churchId, input.hero) : cur.hero.map(({ image_url, ...h }: any) => h);
        const serviceTimes = input.serviceTimes !== undefined
            ? (Array.isArray(input.serviceTimes) ? input.serviceTimes : []).slice(0, 12).map((s: any) => ({ label: requiredText(s.label, 80, 'Service name'), day: text(s.day, 20), time: text(s.time, 40), note: text(s.note, 120) }))
            : cur.service_times;
        const live = input.live !== undefined
            ? { isLive: bool(input.live?.isLive), url: url(input.live?.url, 500), youtube: url(input.live?.youtube, 500), facebook: url(input.live?.facebook, 500), title: text(input.live?.title, 120), schedule: text(input.live?.schedule, 200) }
            : cur.live;
        const social: any = {};
        const srcSocial = input.social !== undefined ? input.social || {} : cur.social || {};
        for (const k of ['facebook', 'instagram', 'youtube', 'x', 'tiktok', 'whatsapp']) {
            const v = text(srcSocial[k], 300);
            if (v) social[k] = k === 'whatsapp' && !/^https?:/.test(v) ? v : url(v, 300);
        }
        const contact = input.contact !== undefined
            ? { email: text(input.contact?.email, 160), phone: text(input.contact?.phone, 40), address: text(input.contact?.address, 300), mapUrl: url(input.contact?.mapUrl, 1000), officeHours: text(input.contact?.officeHours, 120) }
            : cur.contact;
        const sections = input.sections !== undefined
            ? Object.fromEntries(['testimonies', 'shop', 'events', 'blog', 'give', 'school', 'fellowships'].map((k) => [k, bool(input.sections?.[k], true)]))
            : cur.sections;
        const welcome = input.welcome !== undefined ? { title: text(input.welcome?.title, 120), subtitle: text(input.welcome?.subtitle, 200), body: text(input.welcome?.body, 4000), departmentsIntro: text(input.welcome?.departmentsIntro, 600) } : cur.welcome;
        const announcement = input.announcement !== undefined
            ? { enabled: bool(input.announcement?.enabled), text: text(input.announcement?.text, 200), link: siteLink(input.announcement?.link, 500), until: text(input.announcement?.until, 30) }
            : cur.announcement;
        const logo = input.logoMediaId !== undefined ? (input.logoMediaId ? (await mediaService.assertOwned([input.logoMediaId], a.churchId, 1, ['image']))[0] : null) : cur.logo_media_id;
        const websiteUrl = input.websiteUrl !== undefined ? url(input.websiteUrl, 255) : cur.website_url;
        await pool.query(
            `INSERT INTO website_settings (church_id, site_name, tagline, logo_media_id, hero, welcome, service_times, live, contact, social, sections, announcement, website_url, updated_by, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,NOW())
             ON CONFLICT (church_id) DO UPDATE SET site_name=$2, tagline=$3, logo_media_id=$4, hero=$5, welcome=$6, service_times=$7, live=$8, contact=$9, social=$10,
                   sections=$11, announcement=$12, website_url=$13, updated_by=$14, updated_at=NOW()`,
            [a.churchId, input.siteName !== undefined ? text(input.siteName, 120) : cur.site_name, input.tagline !== undefined ? text(input.tagline, 160) : cur.tagline, logo,
                JSON.stringify(hero), JSON.stringify(welcome), JSON.stringify(serviceTimes), JSON.stringify(live), JSON.stringify(contact), JSON.stringify(social),
                JSON.stringify(sections), JSON.stringify(announcement), websiteUrl ? websiteUrl.replace(/\/$/, '') : null, a.id]
        );
        return this.settings(a.churchId);
    }

    private async cleanHero(churchId: string, raw: any) {
        const list = (Array.isArray(raw) ? raw : []).slice(0, 10);
        const out = [];
        for (const h of list) {
            const mediaId = h.mediaId ? (await mediaService.assertOwned([h.mediaId], churchId, 1, ['image', 'video']))[0] : null;
            out.push({ title: text(h.title, 120), subtitle: text(h.subtitle, 300), mediaId, ctaLabel: text(h.ctaLabel, 40), ctaUrl: siteLink(h.ctaUrl, 300) });
        }
        return out;
    }

    // ---- Content ------------------------------------------------------------
    shapeContent(c: any, opts: { admin?: boolean } = {}) {
        return {
            id: c.id,
            module: c.module,
            slug: c.slug,
            title: c.title,
            summary: c.summary,
            body: c.body,
            cover_url: mediaUrl(c.cover_media_id),
            cover_media_id: opts.admin ? c.cover_media_id : undefined,
            gallery: (c.gallery || []).map((id: string) => ({ id, url: mediaUrl(id) })),
            links: c.links || [],
            meta: c.meta || {},
            sort_order: c.sort_order,
            status: opts.admin ? c.status : undefined,
            editor_user_ids: opts.admin ? c.editor_user_ids : undefined,
            editors: opts.admin ? c.editors : undefined,
            pending_submissions: opts.admin ? Number(c.pending_submissions || 0) : undefined,
            published_at: c.published_at,
            updated_at: c.updated_at,
        };
    }

    private async cleanContent(churchId: string, input: any, existing?: any) {
        const links = input.links !== undefined
            ? (Array.isArray(input.links) ? input.links : []).slice(0, 20).map((l: any) => ({ label: requiredText(l.label, 80, 'Link label'), url: siteLink(l.url, 1000) || '' })).filter((l: any) => l.url)
            : existing?.links || [];
        const gallery = input.gallery !== undefined ? await mediaService.assertOwned(input.gallery, churchId, 40, ['image', 'video']) : existing?.gallery || [];
        const cover = input.coverMediaId !== undefined ? (input.coverMediaId ? (await mediaService.assertOwned([input.coverMediaId], churchId, 1, ['image']))[0] : null) : existing?.cover_media_id ?? null;
        const meta: any = { ...(existing?.meta || {}) };
        if (input.meta && typeof input.meta === 'object') {
            for (const [k, v] of Object.entries(input.meta).slice(0, 20)) {
                if (!/^[a-zA-Z][a-zA-Z0-9_]{0,30}$/.test(k)) continue;
                meta[k] = v === null ? undefined : typeof v === 'string' ? v.slice(0, 500) : typeof v === 'number' || typeof v === 'boolean' ? v : undefined;
            }
        }
        delete meta.starter; // edited by a person: the website importer will no longer replace it
        return {
            title: input.title !== undefined ? requiredText(input.title, 160, 'Title') : existing.title,
            summary: input.summary !== undefined ? text(input.summary, 400) : existing?.summary ?? null,
            body: input.body !== undefined ? text(input.body, 60000) : existing?.body ?? null,
            cover, gallery, links, meta,
            sort: input.sortOrder !== undefined ? Math.floor(Number(input.sortOrder) || 0) : existing?.sort_order ?? 0,
        };
    }

    async listContent(churchId: string, module?: string) {
        const params: any[] = [churchId];
        let f = '';
        if (module) {
            if (!isModule(module)) throw new AppError('Unknown section', 400);
            params.push(module);
            f = `AND c.module = $2`;
        }
        const { rows } = await pool.query(
            `SELECT c.*,
                    (SELECT COUNT(*) FROM website_submissions s WHERE s.content_id = c.id AND s.status = 'pending') AS pending_submissions,
                    (SELECT json_agg(json_build_object('id', u.id, 'name', u.first_name || ' ' || u.last_name)) FROM users u WHERE u.id = ANY(c.editor_user_ids)) AS editors
               FROM website_content c WHERE c.church_id = $1 AND c.deleted_at IS NULL ${f}
              ORDER BY c.module, c.sort_order, c.title`,
            params
        );
        return rows.map((r) => this.shapeContent(r, { admin: true }));
    }

    async getContent(churchId: string, id: string) {
        const { rows } = await pool.query(`SELECT * FROM website_content WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [id, churchId]);
        if (!rows[0]) throw new AppError('Content not found', 404);
        return rows[0];
    }

    async createContent(a: Actor, input: any) {
        if (!isModule(input.module)) throw new AppError('Choose a section', 400);
        const c = await this.cleanContent(a.churchId, input);
        const slug = input.slug ? slugify(String(input.slug)) : await uniqueSlug('website_content', c.title, a.churchId, `AND module = '${input.module}' AND deleted_at IS NULL`);
        const exists = await pool.query(`SELECT 1 FROM website_content WHERE church_id = $1 AND module = $2 AND slug = $3 AND deleted_at IS NULL`, [a.churchId, input.module, slug]);
        if (exists.rowCount) throw new AppError('That web address is already used in this section', 409);
        const status = input.status === 'published' ? 'published' : 'draft';
        const { rows } = await pool.query(
            `INSERT INTO website_content (church_id, module, slug, title, summary, body, cover_media_id, gallery, links, meta, sort_order, status, published_at, created_by, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::varchar, CASE WHEN $12::varchar = 'published' THEN NOW() END, $13, $13) RETURNING *`,
            [a.churchId, input.module, slug, c.title, c.summary, c.body, c.cover, JSON.stringify(c.gallery), JSON.stringify(c.links), JSON.stringify(c.meta), c.sort, status, a.id]
        );
        return this.shapeContent(rows[0], { admin: true });
    }

    async updateContent(a: Actor, id: string, input: any) {
        const ex = await this.getContent(a.churchId, id);
        const c = await this.cleanContent(a.churchId, input, ex);
        let slug = ex.slug;
        if (input.slug && slugify(String(input.slug)) !== ex.slug) {
            slug = slugify(String(input.slug));
            const taken = await pool.query(`SELECT 1 FROM website_content WHERE church_id = $1 AND module = $2 AND slug = $3 AND id <> $4 AND deleted_at IS NULL`, [a.churchId, ex.module, slug, id]);
            if (taken.rowCount) throw new AppError('That web address is already used in this section', 409);
        }
        const status = input.status && ['draft', 'published', 'archived'].includes(input.status) ? input.status : ex.status;
        const { rows } = await pool.query(
            `UPDATE website_content SET slug=$2, title=$3, summary=$4, body=$5, cover_media_id=$6, gallery=$7, links=$8, meta=$9, sort_order=$10, status=$11::varchar,
                    published_at = CASE WHEN $11::varchar = 'published' THEN COALESCE(published_at, NOW()) ELSE published_at END, updated_by=$12, updated_at=NOW()
              WHERE id=$1 RETURNING *`,
            [id, slug, c.title, c.summary, c.body, c.cover, JSON.stringify(c.gallery), JSON.stringify(c.links), JSON.stringify(c.meta), c.sort, status, a.id]
        );
        return this.shapeContent(rows[0], { admin: true });
    }

    async deleteContent(a: Actor, id: string) {
        await this.getContent(a.churchId, id);
        await pool.query(`UPDATE website_content SET deleted_at = NOW(), status = 'archived' WHERE id = $1`, [id]);
        return { deleted: true };
    }

    async setEditors(a: Actor, id: string, userIds: string[]) {
        await this.getContent(a.churchId, id);
        const { rows } = await pool.query(`SELECT id FROM users WHERE id = ANY($1::uuid[]) AND church_id = $2 AND deleted_at IS NULL`, [userIds.slice(0, 20), a.churchId]);
        await pool.query(`UPDATE website_content SET editor_user_ids = $2, updated_at = NOW() WHERE id = $1`, [id, rows.map((r) => r.id)]);
        for (const r of rows) {
            await notifyUser(a.churchId, r.id, 'You can update a website page', 'You can now send updates (text, photos, links) for a page on the church website. An admin approves them before they go live.', { actionUrl: '/website/my-pages' });
        }
        return { editors: rows.length };
    }

    // ---- Submissions from ministry leaders ------------------------------
    async myEditable(a: Actor) {
        const canCreate = await can(a, 'website', 'create');
        const { rows } = await pool.query(
            `SELECT c.* FROM website_content c WHERE c.church_id = $1 AND c.deleted_at IS NULL AND ($3 OR $2 = ANY(c.editor_user_ids)) ORDER BY c.module, c.title`,
            [a.churchId, a.id, canCreate]
        );
        const subs = await pool.query(
            `SELECT s.id, s.content_id, s.module, s.status, s.review_note, s.created_at, s.reviewed_at, s.proposed->>'title' AS title
               FROM website_submissions s WHERE s.church_id = $1 AND s.submitted_by = $2 ORDER BY s.created_at DESC LIMIT 50`,
            [a.churchId, a.id]
        );
        return { pages: rows.map((r) => this.shapeContent(r)), canCreateNew: canCreate, submissions: subs.rows, modules: MODULE_LABELS };
    }

    async submit(a: Actor, input: any) {
        let content: any = null;
        if (input.contentId) {
            content = await this.getContent(a.churchId, String(input.contentId));
            const allowed = (content.editor_user_ids || []).includes(a.id) || (await can(a, 'website', 'create'));
            if (!allowed) throw new AppError('You are not an editor of this page', 403);
        } else {
            if (!(await can(a, 'website', 'create'))) throw new AppError('Ask the church office to add you as an editor of a page first', 403);
            if (!isModule(input.module)) throw new AppError('Choose a section', 400);
        }
        const c = await this.cleanContent(a.churchId, input, content || undefined);
        const proposed = { title: c.title, summary: c.summary, body: c.body, coverMediaId: c.cover, gallery: c.gallery, links: c.links, meta: c.meta };
        const { rows } = await pool.query(
            `INSERT INTO website_submissions (church_id, content_id, module, proposed, submitter_note, submitted_by) VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
            [a.churchId, content?.id || null, content?.module || input.module, JSON.stringify(proposed), text(input.note, 500), a.id]
        );
        await notifyPermissionHolders(a.churchId, ['admin', 'super_admin', 'pastor'], 'Website update to approve', `${content ? `Changes to "${content.title}"` : `A new ${input.module} page "${c.title}"`} is waiting for approval.`, '/website?tab=approvals');
        return { id: rows[0].id, status: 'pending' };
    }

    async submissions(churchId: string, status = 'pending') {
        const st = ['pending', 'approved', 'rejected', 'changes_requested', 'withdrawn'].includes(status) ? status : 'pending';
        const { rows } = await pool.query(
            `SELECT s.*, u.first_name || ' ' || u.last_name AS submitted_by_name, c.title AS current_title, c.summary AS current_summary, c.body AS current_body,
                    c.cover_media_id AS current_cover, c.gallery AS current_gallery, c.links AS current_links, c.slug AS current_slug
               FROM website_submissions s LEFT JOIN users u ON u.id = s.submitted_by LEFT JOIN website_content c ON c.id = s.content_id
              WHERE s.church_id = $1 AND s.status = $2 ORDER BY s.created_at ${st === 'pending' ? 'ASC' : 'DESC'} LIMIT 200`,
            [churchId, st]
        );
        return rows.map((s) => ({
            id: s.id, content_id: s.content_id, module: s.module, status: s.status, submitter_note: s.submitter_note, review_note: s.review_note,
            submitted_by_name: s.submitted_by_name, created_at: s.created_at, reviewed_at: s.reviewed_at,
            proposed: { ...s.proposed, cover_url: mediaUrl(s.proposed.coverMediaId), gallery: (s.proposed.gallery || []).map((id: string) => ({ id, url: mediaUrl(id) })) },
            current: s.content_id ? { title: s.current_title, summary: s.current_summary, body: s.current_body, cover_url: mediaUrl(s.current_cover), gallery: (s.current_gallery || []).map((id: string) => ({ id, url: mediaUrl(id) })), links: s.current_links, slug: s.current_slug } : null,
        }));
    }

    async review(a: Actor, id: string, decision: 'approve' | 'reject' | 'changes', note?: string) {
        const { rows } = await pool.query(`SELECT * FROM website_submissions WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const s = rows[0];
        if (!s) throw new AppError('Submission not found', 404);
        if (s.status !== 'pending') throw new AppError('This submission was already handled', 400);
        if (decision !== 'approve' && !text(note, 500)) throw new AppError('Add a note so the editor knows what to change', 400);
        let contentId = s.content_id;
        if (decision === 'approve') {
            const p = s.proposed;
            if (contentId) {
                await pool.query(
                    `UPDATE website_content SET title=$2, summary=$3, body=$4, cover_media_id=$5, gallery=$6, links=$7, meta=$8, status='published',
                            published_at=COALESCE(published_at, NOW()), updated_by=$9, updated_at=NOW() WHERE id=$1`,
                    [contentId, p.title, p.summary, p.body, p.coverMediaId || null, JSON.stringify(p.gallery || []), JSON.stringify(p.links || []), JSON.stringify(p.meta || {}), a.id]
                );
            } else {
                const slug = await uniqueSlug('website_content', p.title, a.churchId, `AND module = '${s.module}' AND deleted_at IS NULL`);
                const ins = await pool.query(
                    `INSERT INTO website_content (church_id, module, slug, title, summary, body, cover_media_id, gallery, links, meta, status, published_at, created_by, updated_by, editor_user_ids)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,'published',NOW(),$11,$12,$13) RETURNING id`,
                    [a.churchId, s.module, slug, p.title, p.summary, p.body, p.coverMediaId || null, JSON.stringify(p.gallery || []), JSON.stringify(p.links || []), JSON.stringify(p.meta || {}),
                        s.submitted_by, a.id, s.submitted_by ? [s.submitted_by] : []]
                );
                contentId = ins.rows[0].id;
            }
        }
        const status = decision === 'approve' ? 'approved' : decision === 'reject' ? 'rejected' : 'changes_requested';
        await pool.query(`UPDATE website_submissions SET status=$2, reviewer_id=$3, review_note=$4, reviewed_at=NOW(), content_id=$5 WHERE id=$1`, [id, status, a.id, text(note, 500), contentId]);
        const msg = decision === 'approve' ? `Your update "${s.proposed.title}" is now live on the website.` : decision === 'reject' ? `Your update "${s.proposed.title}" was not published: ${note}` : `Please make changes to "${s.proposed.title}": ${note}`;
        await notifyUser(a.churchId, s.submitted_by, decision === 'approve' ? 'Website update published' : 'Website update needs attention', msg, {
            actionUrl: '/website/my-pages', email: { html: `<p>${esc(msg)}</p>` },
        });
        return { status, contentId };
    }

    async withdraw(a: Actor, id: string) {
        const r = await pool.query(`UPDATE website_submissions SET status = 'withdrawn' WHERE id = $1 AND church_id = $2 AND submitted_by = $3 AND status IN ('pending','changes_requested')`, [id, a.churchId, a.id]);
        if (!r.rowCount) throw new AppError('Nothing to withdraw', 404);
        return { withdrawn: true };
    }

    // ---- Contact messages and website forms ----------------------------------
    async contact(churchId: string, input: any) {
        const kind: FormKind = (Object.keys(FORMS) as FormKind[]).includes(input.kind) ? input.kind : 'contact';
        const spec = FORMS[kind];
        // Structured answers: only the fields this form defines, as short text
        const data: Record<string, string | string[]> = {};
        for (const f of spec.fields) {
            const raw = input[f.key] ?? input.data?.[f.key];
            if (f.multi) {
                const list = (Array.isArray(raw) ? raw : raw ? [raw] : []).map((v: any) => text(v, 80)).filter(Boolean) as string[];
                const allowed = f.options ? list.filter((v) => f.options!.includes(v)) : list;
                if (f.required && !allowed.length) throw new AppError(`${f.label} is required`, 400);
                if (allowed.length) data[f.key] = allowed.slice(0, 10);
                continue;
            }
            const v = text(raw, f.max || 300);
            if (f.required && !v) throw new AppError(`${f.label} is required`, 400);
            if (v && f.options && !f.options.includes(v)) throw new AppError(`Choose a valid option for ${f.label}`, 400);
            if (v) data[f.key] = v;
        }
        const first = text(input.firstName, 60);
        const last = text(input.lastName, 60);
        const name = text(input.name, 120) || [first, last].filter(Boolean).join(' ') || (kind === 'mobile_church_report' ? text(data.preacher as string, 120) : null);
        if (!name) throw new AppError('Your name is required', 400);
        const email = text(input.email, 160)?.toLowerCase() || null;
        if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw new AppError('Email is not valid', 400);
        const phone = text(input.phone, 30);
        if (spec.needsEmail && !email) throw new AppError('Email is required', 400);
        if (spec.needsContact && !email && !phone) throw new AppError('Give an email or phone number so we can reach you', 400);
        const message = text(input.message, 5000) || spec.summary(data) || '';
        if (spec.needsMessage && !text(input.message, 5000)) throw new AppError(kind === 'prayer' ? 'Write your prayer request' : 'Message is required', 400);
        const subject = text(input.subject, 160) || spec.subject(data);
        if (first) data.firstName = first;
        if (last) data.lastName = last;
        const { rows } = await pool.query(
            `INSERT INTO website_messages (church_id, name, email, phone, subject, message, kind, data) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [churchId, name.slice(0, 120), email, phone, subject.slice(0, 160), message || subject, kind, JSON.stringify(data)]
        );
        // A first-timer form on the website goes straight into First Timers for follow-up
        // Prayer requests from the website also go to the prayer team's wall (team-only)
        if (kind === 'prayer' && message) {
            try {
                const { prayerWall } = await import('@services/ministry/PrayerService');
                await prayerWall.fromWebsite(churchId, name, message);
            } catch { /* the message is saved above either way */ }
        }
        if (kind === 'new_member') await this.createFirstTimerFromWebsite(churchId, { first: first || name.split(' ')[0], last: last || name.split(' ').slice(1).join(' ') || '-', email, phone, data });
        await notifyPermissionHolders(churchId, ['admin', 'super_admin', 'pastor'], spec.notifyTitle, `${name}: ${subject}`, '/website?tab=messages');
        return { id: rows[0].id, message: spec.thanks };
    }

    private async createFirstTimerFromWebsite(churchId: string, p: { first: string; last: string; email: string | null; phone: string | null; data: Record<string, any> }) {
        try {
            const { FirstTimerService } = await import('@services/FirstTimerService');
            await new FirstTimerService().createFirstTimer({
                churchId, firstName: p.first, lastName: p.last, email: p.email || undefined, phone: p.phone || undefined,
                gender: ['male', 'female'].includes(String(p.data.gender || '').toLowerCase()) ? (String(p.data.gender).toLowerCase() as 'male' | 'female') : undefined,
                address: p.data.address, howDidYouHear: p.data.howDidYouHear, invitedBy: p.data.invitedBy, prayerRequest: p.data.prayerRequest,
                wantsFollowUp: p.data.wantsFollowUp !== 'No', firstVisitDate: p.data.visitDate || new Date().toISOString().slice(0, 10), notes: 'Registered on the church website',
            });
        } catch {
            // Duplicate email/phone or First Timers not set up: the website message still reaches the office
        }
    }

    async messages(churchId: string, status?: string) {
        const params: any[] = [churchId];
        let f = `AND status <> 'archived'`;
        if (status && ['new', 'read', 'replied', 'archived'].includes(status)) {
            params.push(status);
            f = `AND status = $2`;
        }
        const { rows } = await pool.query(`SELECT * FROM website_messages WHERE church_id = $1 ${f} ORDER BY created_at DESC LIMIT 300`, params);
        return rows;
    }

    async setMessageStatus(a: Actor, id: string, status: string) {
        if (!['new', 'read', 'replied', 'archived'].includes(status)) throw new AppError('Unknown status', 400);
        const r = await pool.query(`UPDATE website_messages SET status = $3, handled_by = $4, handled_at = NOW() WHERE id = $1 AND church_id = $2`, [id, a.churchId, status, a.id]);
        if (!r.rowCount) throw new AppError('Message not found', 404);
        return { ok: true };
    }

    async stats(churchId: string) {
        const { rows } = await pool.query(
            `SELECT (SELECT COUNT(*)::int FROM website_submissions WHERE church_id = $1 AND status = 'pending') AS pending_submissions,
                    (SELECT COUNT(*)::int FROM website_messages WHERE church_id = $1 AND status = 'new') AS new_messages,
                    (SELECT COUNT(*)::int FROM website_content WHERE church_id = $1 AND deleted_at IS NULL AND status = 'published') AS published_pages,
                    (SELECT COUNT(*)::int FROM testimonies WHERE church_id = $1 AND status = 'pending' AND deleted_at IS NULL) AS pending_testimonies`,
            [churchId]
        );
        return rows[0];
    }

    // ---- Public ---------------------------------------------------------------
    async publicContent(churchId: string, module: string) {
        if (!isModule(module)) throw new AppError('Not found', 404);
        const { rows } = await pool.query(
            `SELECT * FROM website_content WHERE church_id = $1 AND module = $2 AND status = 'published' AND deleted_at IS NULL
              ORDER BY ${module === 'blog' || module === 'announcement' || module === 'media' ? 'published_at DESC' : 'sort_order, title'} LIMIT 200`,
            [churchId, module]
        );
        return rows.map((r) => {
            const s = this.shapeContent(r);
            return module === 'blog' || module === 'media' ? { ...s, body: undefined } : s;
        });
    }

    async publicContentItem(churchId: string, module: string, slug: string) {
        if (!isModule(module)) throw new AppError('Not found', 404);
        const { rows } = await pool.query(
            `SELECT * FROM website_content WHERE church_id = $1 AND module = $2 AND slug = $3 AND status = 'published' AND deleted_at IS NULL`,
            [churchId, module, String(slug).slice(0, 100)]
        );
        if (!rows[0]) throw new AppError('Not found', 404);
        return this.shapeContent(rows[0]);
    }

    /** Starter content so a new website is not empty (only adds what's missing). */
    async starter(a: Actor) {
        const items: Array<{ module: ContentModule; slug: string; title: string; summary: string; body: string; sort: number; meta?: any }> = [
            { module: 'page', slug: 'about', title: 'About Us', sort: 1, summary: 'Who we are and what we believe.', body: 'Write a short welcome about your church here: your story, your vision and mission, and what a visitor can expect on a Sunday.' },
            { module: 'page', slug: 'beliefs', title: 'Fundamental Beliefs', sort: 2, summary: 'What we believe, from the Bible.', body: '## The Bible\n\nAdd each belief as a heading with a short paragraph and Bible references.' },
            { module: 'page', slug: 'pastorate', title: 'The Pastorate', sort: 3, summary: 'Meet our pastors.', body: 'Introduce the resident pastor and the pastoral team. Add photos in the gallery.' },
            { module: 'ministry', slug: 'excellent-men', title: 'The Excellent Men Ministry', sort: 1, summary: 'Men growing in faith, family and service.', body: 'Describe the ministry, when it meets and how to join.', meta: { meets: '' } },
            { module: 'ministry', slug: 'good-women', title: 'Good Women Ministry', sort: 2, summary: 'Women walking together in faith and purpose.', body: 'Describe the ministry, when it meets and how to join.', meta: { meets: '' } },
            { module: 'ministry', slug: 'youth', title: 'The Youth Ministry', sort: 3, summary: 'Young adults on fire for God.', body: 'Describe the ministry, when it meets and how to join.', meta: { meets: '' } },
            { module: 'ministry', slug: 'teens', title: 'The Teens Ministry', sort: 4, summary: 'Reaching young people aged 13 to 20 with love and purpose.', body: 'Describe the ministry, when it meets and how to join.', meta: { meets: '' } },
            { module: 'ministry', slug: 'children', title: 'The Children Ministry', sort: 5, summary: 'Raising children in the way of the Lord.', body: 'Describe the ministry, when it meets and how parents can get involved.', meta: { meets: '' } },
            { module: 'school', slug: 'sunday-school', title: 'Sunday School', sort: 1, summary: 'Each lesson missed is a treasure lost. Join us every Sunday.', body: 'Sunday School holds every Sunday before the main service. Add this week’s lesson as a new item below, or link to the live class.', meta: { schedule: 'Sundays 8:10am – 9:00am' } },
        ];
        let added = 0;
        for (const it of items) {
            const r = await pool.query(
                `INSERT INTO website_content (church_id, module, slug, title, summary, body, sort_order, meta, status, published_at, created_by, updated_by)
                 SELECT $1::uuid, $2::varchar, $3::varchar, $4::varchar, $5::varchar, $6::text, $7::int, $8::jsonb, 'draft', NULL, $9::uuid, $9::uuid
                  WHERE NOT EXISTS (SELECT 1 FROM website_content WHERE church_id = $1::uuid AND module = $2::varchar AND slug = $3::varchar AND deleted_at IS NULL)`,
                [a.churchId, it.module, it.slug, it.title, it.summary, it.body, it.sort, JSON.stringify({ ...(it.meta || {}), starter: true }), a.id]
            );
            added += r.rowCount || 0;
        }
        const s = await this.settings(a.churchId);
        if (!s.service_times?.length) {
            await this.saveSettings(a, {
                serviceTimes: [
                    { label: 'Sunday School', day: 'Sunday', time: '8:10am' },
                    { label: 'Sunday Service', day: 'Sunday', time: '9:00am' },
                    { label: 'Digging Deep (Bible Study)', day: 'Tuesday', time: '6:30pm' },
                    { label: 'Faith Clinic', day: 'Thursday', time: '6:30pm' },
                ],
                welcome: s.welcome?.title ? undefined : { title: `Welcome to ${s.site_name}`, subtitle: 'My place of comfort', body: 'We are one family, knitted together in Christ. Come as you are.' },
            });
        }
        return { added };
    }
}

export const website = new WebsiteService();

// ---- Website form definitions -------------------------------------------------
export type FormKind = 'contact' | 'prayer' | 'counselling' | 'missions' | 'school_registration' | 'mobile_church_report' | 'new_member' | 'member_registration';
interface FormField { key: string; label: string; required?: boolean; options?: string[]; multi?: boolean; max?: number }
interface FormSpec {
    fields: FormField[];
    needsEmail?: boolean;
    needsContact?: boolean;
    needsMessage?: boolean;
    subject: (d: Record<string, any>) => string;
    summary: (d: Record<string, any>) => string;
    notifyTitle: string;
    thanks: string;
}
export const SCHOOLS = ['Sunday School', 'Baptismal Class', 'School of Disciples', 'Workers-in-Training', 'Bible College'];
export const MEMBERSHIP = ['First Timer', 'Member', 'Worker'];
const lines = (d: Record<string, any>, fields: FormField[]) => fields.filter((f) => d[f.key]).map((f) => `${f.label}: ${Array.isArray(d[f.key]) ? d[f.key].join(', ') : d[f.key]}`).join('\n');
const F = {
    missions: [
        { key: 'sex', label: 'Sex', required: true, options: ['Male', 'Female'] },
        { key: 'interested', label: 'Interested in Missions and Outreach?', required: true, options: ['Yes', 'No'] },
        { key: 'details', label: 'More details', max: 3000 },
    ],
    school: [
        { key: 'location', label: 'Location', required: true, max: 160 },
        { key: 'membership', label: 'Membership', required: true, options: MEMBERSHIP },
        { key: 'schools', label: 'Choose school', required: true, multi: true, options: SCHOOLS },
        { key: 'encounter', label: 'Encounter with Jesus Christ', max: 3000 },
    ],
    report: [
        { key: 'dateTime', label: 'Date / Time', required: true, max: 40 },
        { key: 'serviceCenter', label: 'Service Center/Community', required: true, max: 160 },
        { key: 'preacher', label: 'Name of Preacher', required: true, max: 120 },
        { key: 'topic', label: 'Topic', required: true, max: 200 },
        { key: 'theme', label: 'Theme/Text', max: 300 },
        { key: 'newConverts', label: 'New Converts', max: 20 },
        { key: 'attendance', label: 'Attendance', max: 20 },
        { key: 'convertNames', label: 'Names and numbers of new converts', max: 3000 },
        { key: 'remarks', label: 'Remarks', max: 3000 },
    ],
    newMember: [
        { key: 'gender', label: 'Gender', options: ['Male', 'Female'] },
        { key: 'address', label: 'Address', max: 300 },
        { key: 'visitDate', label: 'Date of visit', max: 20 },
        { key: 'howDidYouHear', label: 'How did you hear about us?', max: 200 },
        { key: 'invitedBy', label: 'Invited by', max: 120 },
        { key: 'prayerRequest', label: 'Prayer request', max: 2000 },
        { key: 'wantsFollowUp', label: 'May we visit or call you?', options: ['Yes', 'No'] },
    ],
    member: [
        { key: 'gender', label: 'Gender', options: ['Male', 'Female'] },
        { key: 'birthday', label: 'Birthday (day and month)', max: 20 },
        { key: 'maritalStatus', label: 'Marital status', options: ['Single', 'Married', 'Widowed', 'Divorced'] },
        { key: 'address', label: 'Address', max: 300 },
        { key: 'occupation', label: 'Occupation', max: 120 },
        { key: 'department', label: 'Department / unit', max: 120 },
        { key: 'houseFellowship', label: 'House fellowship', max: 120 },
    ],
} satisfies Record<string, FormField[]>;

export const FORMS: Record<FormKind, FormSpec> = {
    contact: { fields: [], needsEmail: true, needsMessage: true, subject: () => 'Website enquiry', summary: () => '', notifyTitle: 'New website message', thanks: 'Thank you — we will get back to you soon.' },
    prayer: { fields: [{ key: 'contactMe', label: 'Contact me', options: ['Yes', 'No'] }], needsContact: true, needsMessage: true, subject: () => 'Prayer request', summary: () => '', notifyTitle: 'New prayer request', thanks: 'Thank you. We are praying with you, and someone may reach out.' },
    counselling: { fields: [{ key: 'contactMe', label: 'Contact me', options: ['Yes', 'No'] }], needsContact: true, needsMessage: true, subject: () => 'Counselling request', summary: () => '', notifyTitle: 'New counselling request', thanks: 'Thank you. A pastor will reach out to you.' },
    missions: { fields: F.missions, needsContact: true, subject: () => 'Missions and outreach', summary: (d) => lines(d, F.missions), notifyTitle: 'New missions interest', thanks: 'Thank you for your interest in missions and outreach. We will be in touch.' },
    school_registration: { fields: F.school, needsEmail: true, subject: (d) => `School registration: ${(d.schools || []).join(', ')}`, summary: (d) => lines(d, F.school), notifyTitle: 'New school registration', thanks: 'Thank you for registering. We will contact you with class details.' },
    mobile_church_report: { fields: F.report, subject: (d) => `Mobile church report: ${d.serviceCenter || ''}`, summary: (d) => lines(d, F.report), notifyTitle: 'New mobile church report', thanks: 'Thank you. Your report has been recorded.' },
    new_member: { fields: F.newMember, needsContact: true, subject: () => 'New member / first timer registration', summary: (d) => lines(d, F.newMember), notifyTitle: 'New first timer from the website', thanks: 'Welcome to He Reigns Assembly! Someone from our follow-up team will reach out to you.' },
    member_registration: { fields: F.member, needsContact: true, subject: () => 'Member registration', summary: (d) => lines(d, F.member), notifyTitle: 'New member registration', thanks: 'Thank you. Your details have been sent to the church office.' },
};
