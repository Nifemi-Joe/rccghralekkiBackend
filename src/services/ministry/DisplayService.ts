// src/services/ministry/DisplayService.ts
// Service screens: a TV in the foyer opens a secret link and shows a rotating
// display — welcome, next service, announcements and upcoming events, this week's
// birthdays (first name and initial only), a live giving thermometer during a
// project launch, the Wi-Fi details and custom slides.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, appUrl, money, requireCan, requiredText, text, url } from '@utils/routeHelpers';
import { logAction, token } from './common';

const cleanSettings = (b: any) => ({
    theme: ['navy', 'light', 'gold'].includes(b?.theme) ? b.theme : 'navy',
    rotateSeconds: Math.max(5, Math.min(60, Number(b?.rotateSeconds) || 10)),
    showClock: b?.showClock !== false,
    showServiceTimes: b?.showServiceTimes !== false,
    showAnnouncements: b?.showAnnouncements !== false,
    showEvents: b?.showEvents !== false,
    showBirthdays: b?.showBirthdays !== false,
    welcome: text(b?.welcome, 200),
    ticker: text(b?.ticker, 300),
    wifi: b?.wifi?.ssid ? { ssid: text(b.wifi.ssid, 60), password: text(b.wifi.password, 80) } : null,
    giving: b?.giving?.enabled ? {
        enabled: true, label: text(b.giving.label, 120) || 'Building project', target: Math.max(0, Number(b.giving.target) || 0),
        fundId: /^[0-9a-f-]{36}$/i.test(String(b.giving.fundId || '')) ? b.giving.fundId : null, purpose: text(b.giving.purpose, 40),
        since: b.giving.since && !Number.isNaN(Date.parse(b.giving.since)) ? String(b.giving.since).slice(0, 10) : new Date().toISOString().slice(0, 10),
        offset: money(Math.max(0, Number(b.giving.offset) || 0)),
    } : null,
    slides: Array.isArray(b?.slides) ? b.slides.slice(0, 20).map((s: any) => ({ title: text(s?.title, 120), body: text(s?.body, 500), image: s?.image && (String(s.image).startsWith('/api/v1/media/') ? String(s.image).slice(0, 200) : url(s.image, 1000)) })).filter((s: any) => s.title || s.image) : [],
});

class DisplayService {
    async list(a: Actor) {
        await requireCan(a, 'displays', 'view');
        const { rows } = await pool.query(`SELECT * FROM display_screens WHERE church_id = $1 ORDER BY created_at`, [a.churchId]);
        return rows.map((r) => ({ ...r, url: appUrl(`/screen/${r.token}`) }));
    }

    async save(a: Actor, body: any, id?: string) {
        await requireCan(a, 'displays', id ? 'edit' : 'create');
        const settings = cleanSettings(body.settings || {});
        if (id) {
            const { rows } = await pool.query(`UPDATE display_screens SET name = $1, settings = $2, updated_at = NOW() WHERE id = $3 AND church_id = $4 RETURNING *`, [requiredText(body.name, 100, 'Name'), JSON.stringify(settings), id, a.churchId]);
            if (!rows[0]) throw new AppError('Screen not found', 404);
            return { ...rows[0], url: appUrl(`/screen/${rows[0].token}`) };
        }
        const { rows } = await pool.query(`INSERT INTO display_screens (church_id, name, token, settings, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING *`, [a.churchId, requiredText(body.name, 100, 'Name'), token(18), JSON.stringify(settings), a.id]);
        await logAction(a, 'create', 'display_screen', rows[0].id, `Created screen ${rows[0].name}`);
        return { ...rows[0], url: appUrl(`/screen/${rows[0].token}`) };
    }

    async rotateLink(a: Actor, id: string) {
        await requireCan(a, 'displays', 'edit');
        const { rows } = await pool.query(`UPDATE display_screens SET token = $1, updated_at = NOW() WHERE id = $2 AND church_id = $3 RETURNING *`, [token(18), id, a.churchId]);
        if (!rows[0]) throw new AppError('Screen not found', 404);
        return { ...rows[0], url: appUrl(`/screen/${rows[0].token}`) };
    }

    async remove(a: Actor, id: string) {
        await requireCan(a, 'displays', 'delete');
        await pool.query(`DELETE FROM display_screens WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        return { ok: true };
    }

    /** Public feed for the TV. Polled every minute. */
    async feed(tok: string) {
        const { rows } = await pool.query(
            `SELECT d.*, c.name AS church_name, c.logo_url, c.settings AS church_settings, c.currency FROM display_screens d JOIN churches c ON c.id = d.church_id WHERE d.token = $1`,
            [String(tok).slice(0, 40)]
        );
        const d = rows[0];
        if (!d) throw new AppError('This screen link is not valid. Open the screen settings in ChurchOS to get the current link.', 404);
        await pool.query(`UPDATE display_screens SET last_seen_at = NOW() WHERE id = $1`, [d.id]);
        const s = cleanSettings(d.settings);
        const churchId = d.church_id;
        const site = (await pool.query(`SELECT service_times FROM website_settings WHERE church_id = $1`, [churchId]).catch(() => ({ rows: [] as any[] }))).rows[0];
        const serviceTimes = s.showServiceTimes ? site?.service_times || [] : [];

        const announcements = s.showAnnouncements ? (await pool.query(
            `SELECT title, summary, CASE WHEN cover_media_id IS NOT NULL THEN '/api/v1/media/' || cover_media_id END AS cover_url FROM website_content
              WHERE church_id = $1 AND module = 'announcement' AND status = 'published' AND deleted_at IS NULL
                AND (meta->>'until' IS NULL OR (meta->>'until') >= to_char(NOW(), 'YYYY-MM-DD')) ORDER BY published_at DESC NULLS LAST LIMIT 8`, [churchId]
        ).catch(() => ({ rows: [] as any[] }))).rows : [];

        const events = s.showEvents ? (await pool.query(
            `SELECT e.name, e.location, e.banner_url, COALESCE(ei.instance_date, e.start_date) AS date, COALESCE(ei.start_time, e.start_time) AS time
               FROM events e LEFT JOIN event_instances ei ON ei.event_id = e.id AND ei.instance_date >= CURRENT_DATE
              WHERE e.church_id = $1 AND e.deleted_at IS NULL AND COALESCE(e.is_active, true) AND e.event_type <> 'service'
                AND COALESCE(ei.instance_date, e.start_date) BETWEEN CURRENT_DATE AND CURRENT_DATE + 21
              ORDER BY 4, 5 LIMIT 6`, [churchId]
        )).rows : [];

        // Birthdays this week — first name and last initial only
        const birthdays = s.showBirthdays ? (await pool.query(
            `SELECT first_name || ' ' || LEFT(last_name, 1) || '.' AS name, to_char(date_of_birth, 'DD Mon') AS day
               FROM members WHERE church_id = $1 AND deleted_at IS NULL AND COALESCE(status, 'active') = 'active' AND date_of_birth IS NOT NULL
                AND (EXTRACT(DOY FROM make_date(EXTRACT(YEAR FROM CURRENT_DATE)::int, EXTRACT(MONTH FROM date_of_birth)::int, LEAST(EXTRACT(DAY FROM date_of_birth)::int, 28)))
                     - EXTRACT(DOY FROM CURRENT_DATE) + 366)::int % 366 BETWEEN 0 AND 6
              ORDER BY EXTRACT(MONTH FROM date_of_birth), EXTRACT(DAY FROM date_of_birth) LIMIT 40`, [churchId]
        )).rows : [];

        let giving: any = null;
        if (s.giving?.enabled) {
            const { rows: g } = await pool.query(
                `SELECT COALESCE(SUM(gift_amount), 0) AS total, COUNT(*)::int AS gifts FROM giving_payments
                  WHERE church_id = $1 AND status = 'success' AND COALESCE(paid_at, created_at) >= $2::date
                    AND ($3::uuid IS NULL OR fund_id = $3) AND ($4::text IS NULL OR purpose = $4)`,
                [churchId, s.giving.since, s.giving.fundId, s.giving.purpose]
            );
            const total = Number(g[0].total) + s.giving.offset;
            giving = { label: s.giving.label, total, gifts: g[0].gifts, target: s.giving.target, percent: s.giving.target ? Math.min(100, Math.round((total / s.giving.target) * 100)) : null, currency: d.currency || 'NGN' };
        }

        return {
            church: { name: d.church_name, logoUrl: d.logo_url }, settings: { theme: s.theme, rotateSeconds: s.rotateSeconds, showClock: s.showClock, welcome: s.welcome, ticker: s.ticker, wifi: s.wifi },
            serviceTimes, announcements, events, birthdays, giving, slides: s.slides, refreshedAt: new Date().toISOString(),
        };
    }
}

export const displays = new DisplayService();
