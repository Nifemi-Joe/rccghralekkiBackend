// src/services/ministry/DevotionalService.ts
// Daily devotionals in an Open Heavens–style layout (title, memory verse, Bible
// reading, message, prayer/action point, Bible in one year, hymn), with reading
// streaks, a morning reminder, and Bible reading plans with progress.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor, can, requireCan, requiredText, text } from '@utils/routeHelpers';
import { messaging } from '@services/MessagingService';
import { isoDate, logAction } from './common';

const lagosToday = () => new Date(Date.now() + 3600000).toISOString().slice(0, 10);

const PLAN_TEMPLATES: Record<string, { name: string; description: string; days: Array<{ title: string; passages: string }> }> = {
    john21: { name: 'The Gospel of John in 21 days', description: 'One chapter a day through the Gospel of John.', days: Array.from({ length: 21 }, (_, i) => ({ title: `John ${i + 1}`, passages: `John ${i + 1}` })) },
    proverbs31: { name: 'Proverbs in a month', description: 'A chapter of wisdom for each day of the month.', days: Array.from({ length: 31 }, (_, i) => ({ title: `Proverbs ${i + 1}`, passages: `Proverbs ${i + 1}` })) },
    psalms30: { name: '30 days in the Psalms', description: 'Five psalms a day — the whole book in a month.', days: Array.from({ length: 30 }, (_, i) => ({ title: `Day ${i + 1}`, passages: `Psalms ${i * 5 + 1}–${i * 5 + 5}` })) },
    acts28: { name: 'Acts of the Apostles', description: 'The birth of the church, one chapter a day.', days: Array.from({ length: 28 }, (_, i) => ({ title: `Acts ${i + 1}`, passages: `Acts ${i + 1}` })) },
};

class DevotionalService {
    async forDate(a: Actor, date?: string) {
        const d = date ? isoDate(date) : lagosToday();
        const editor = await can(a, 'devotionals', 'edit');
        const { rows } = await pool.query(
            `SELECT v.*, EXISTS (SELECT 1 FROM devotional_reads r WHERE r.devotional_id = v.id AND r.user_id = $3) AS read
               FROM devotionals v WHERE v.church_id = $1 AND v.devotional_date = $2 AND ($4::boolean OR v.is_published)`,
            [a.churchId, d, a.id, editor]
        );
        if (!rows[0] && d > lagosToday() && !editor) throw new AppError('Not published yet', 404);
        return { devotional: rows[0] || null, date: d, streak: await this.streak(a), canEdit: editor };
    }

    async list(a: Actor, month?: string) {
        const editor = await can(a, 'devotionals', 'view');
        const m = /^\d{4}-\d{2}$/.test(month || '') ? month! : lagosToday().slice(0, 7);
        const { rows } = await pool.query(
            `SELECT v.id, v.devotional_date, v.title, v.memory_verse_ref, v.is_published, EXISTS (SELECT 1 FROM devotional_reads r WHERE r.devotional_id = v.id AND r.user_id = $3) AS read
               FROM devotionals v WHERE v.church_id = $1 AND to_char(v.devotional_date, 'YYYY-MM') = $2 AND ($4::boolean OR (v.is_published AND v.devotional_date <= $5))
              ORDER BY v.devotional_date`,
            [a.churchId, m, a.id, editor, lagosToday()]
        );
        return { month: m, days: rows };
    }

    async save(a: Actor, body: any) {
        await requireCan(a, 'devotionals', 'create');
        const d = isoDate(body.devotionalDate, 'Date');
        const { rows } = await pool.query(
            `INSERT INTO devotionals (church_id, devotional_date, title, memory_verse, memory_verse_ref, scripture_reading, body, prayer, action_point, bible_in_one_year, hymn, author, is_published, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)
             ON CONFLICT (church_id, devotional_date) DO UPDATE SET title = EXCLUDED.title, memory_verse = EXCLUDED.memory_verse, memory_verse_ref = EXCLUDED.memory_verse_ref,
                scripture_reading = EXCLUDED.scripture_reading, body = EXCLUDED.body, prayer = EXCLUDED.prayer, action_point = EXCLUDED.action_point,
                bible_in_one_year = EXCLUDED.bible_in_one_year, hymn = EXCLUDED.hymn, author = EXCLUDED.author, is_published = EXCLUDED.is_published, updated_at = NOW()
             RETURNING *`,
            [a.churchId, d, requiredText(body.title, 200, 'Title'), text(body.memoryVerse, 500), text(body.memoryVerseRef, 60), text(body.scriptureReading, 200), requiredText(body.body, 20000, 'Message'),
             text(body.prayer, 3000), text(body.actionPoint, 500), text(body.bibleInOneYear, 200), text(body.hymn, 200), text(body.author, 150), body.isPublished !== false, a.id]
        );
        await logAction(a, 'update', 'devotional', rows[0].id, `Saved devotional for ${d}`);
        return rows[0];
    }

    async remove(a: Actor, id: string) {
        await requireCan(a, 'devotionals', 'delete');
        await pool.query(`DELETE FROM devotionals WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        return { ok: true };
    }

    async markRead(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT devotional_date FROM devotionals WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0]) throw new AppError('Devotional not found', 404);
        await pool.query(`INSERT INTO devotional_reads (devotional_id, user_id, church_id, read_on) VALUES ($1, $2, $3, $4) ON CONFLICT DO NOTHING`, [id, a.id, a.churchId, lagosToday()]);
        return { streak: await this.streak(a) };
    }

    /** Consecutive days (ending today or yesterday) on which the user read the devotional. */
    async streak(a: Actor) {
        const { rows } = await pool.query(`SELECT DISTINCT read_on FROM devotional_reads WHERE user_id = $1 AND read_on > CURRENT_DATE - 400 ORDER BY read_on DESC`, [a.id]);
        const days = rows.map((r) => new Date(r.read_on).toISOString().slice(0, 10));
        const set = new Set(days);
        let cur = lagosToday();
        if (!set.has(cur)) cur = new Date(Date.parse(cur) - 86400000).toISOString().slice(0, 10);
        let n = 0;
        while (set.has(cur)) { n++; cur = new Date(Date.parse(cur) - 86400000).toISOString().slice(0, 10); }
        let best = 0;
        let run = 0;
        let prev: string | null = null;
        for (const d of [...days].reverse()) {
            run = prev && Date.parse(d) - Date.parse(prev) === 86400000 ? run + 1 : 1;
            best = Math.max(best, run);
            prev = d;
        }
        const { rows: r } = await pool.query(`SELECT enabled, hour FROM devotional_reminders WHERE user_id = $1`, [a.id]);
        return { current: n, best, totalRead: days.length, readToday: set.has(lagosToday()), reminder: r[0] || { enabled: false, hour: 6 } };
    }

    async setReminder(a: Actor, body: any) {
        const hour = Math.max(0, Math.min(23, Number(body.hour ?? 6)));
        await pool.query(
            `INSERT INTO devotional_reminders (user_id, church_id, enabled, hour) VALUES ($1, $2, $3, $4) ON CONFLICT (user_id) DO UPDATE SET enabled = EXCLUDED.enabled, hour = EXCLUDED.hour`,
            [a.id, a.churchId, body.enabled !== false, hour]
        );
        return this.streak(a);
    }

    /** Runs every few minutes; reminds people at their chosen hour (Lagos time). */
    async sendReminders() {
        const hour = new Date(Date.now() + 3600000).getUTCHours();
        const today = lagosToday();
        const { rows } = await pool.query(
            `SELECT r.user_id, r.church_id, v.id AS devotional_id, v.title FROM devotional_reminders r
               JOIN devotionals v ON v.church_id = r.church_id AND v.devotional_date = $1 AND v.is_published
              WHERE r.enabled AND r.hour <= $2 AND (r.last_sent_on IS NULL OR r.last_sent_on < $1)
                AND NOT EXISTS (SELECT 1 FROM devotional_reads d WHERE d.devotional_id = v.id AND d.user_id = r.user_id) LIMIT 1000`,
            [today, hour]
        );
        for (const r of rows) {
            try {
                await messaging.sendInApp(r.church_id, r.user_id, "Today's devotional", r.title, { type: 'devotional', actionUrl: '/devotionals' });
                await pool.query(`UPDATE devotional_reminders SET last_sent_on = $1 WHERE user_id = $2`, [today, r.user_id]);
            } catch (e: any) {
                logger.warn(`devotional reminder failed: ${e.message}`);
            }
        }
    }

    // ---- Reading plans -------------------------------------------------------------------
    templates() {
        return Object.entries(PLAN_TEMPLATES).map(([key, t]) => ({ key, name: t.name, description: t.description, days: t.days.length }));
    }

    async plans(a: Actor) {
        const { rows } = await pool.query(
            `SELECT p.id, p.name, p.description, jsonb_array_length(p.days) AS day_count, p.is_published,
                    pr.started_on, COALESCE(jsonb_array_length(pr.completed_days), 0) AS done
               FROM reading_plans p LEFT JOIN reading_plan_progress pr ON pr.plan_id = p.id AND pr.user_id = $2
              WHERE p.church_id = $1 AND (p.is_published OR $3::boolean) ORDER BY pr.started_on DESC NULLS LAST, p.created_at DESC`,
            [a.churchId, a.id, await can(a, 'devotionals', 'edit')]
        );
        return { plans: rows, templates: (await can(a, 'devotionals', 'create')) ? this.templates() : [] };
    }

    async createPlan(a: Actor, body: any) {
        await requireCan(a, 'devotionals', 'create');
        const t = body.template ? PLAN_TEMPLATES[String(body.template)] : null;
        const days = t ? t.days : Array.isArray(body.days) ? body.days.slice(0, 366).map((d: any, i: number) => ({ title: text(d?.title, 120) || `Day ${i + 1}`, passages: requiredText(d?.passages, 200, `Day ${i + 1} passages`) })) : [];
        if (!days.length) throw new AppError('Add at least one day', 400);
        const { rows } = await pool.query(
            `INSERT INTO reading_plans (church_id, name, description, days) VALUES ($1, $2, $3, $4) RETURNING *`,
            [a.churchId, t?.name || requiredText(body.name, 150, 'Name'), t?.description || text(body.description, 1000), JSON.stringify(days)]
        );
        return rows[0];
    }

    async plan(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM reading_plans WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0]) throw new AppError('Plan not found', 404);
        const { rows: pr } = await pool.query(`SELECT * FROM reading_plan_progress WHERE plan_id = $1 AND user_id = $2`, [id, a.id]);
        return { plan: rows[0], progress: pr[0] || null };
    }

    async startPlan(a: Actor, id: string) {
        await this.plan(a, id);
        await pool.query(`INSERT INTO reading_plan_progress (plan_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, a.id]);
        return this.plan(a, id);
    }

    async toggleDay(a: Actor, id: string, day: number, done: boolean) {
        const { plan } = await this.plan(a, id);
        if (!(day >= 1 && day <= plan.days.length)) throw new AppError('Day out of range', 400);
        await pool.query(`INSERT INTO reading_plan_progress (plan_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, a.id]);
        await pool.query(
            `UPDATE reading_plan_progress SET completed_days = (
                SELECT COALESCE(jsonb_agg(DISTINCT x ORDER BY x), '[]') FROM (
                    SELECT value::int AS x FROM jsonb_array_elements_text(completed_days) WHERE value::int <> $3
                    UNION SELECT $3 WHERE $4
                ) s), updated_at = NOW() WHERE plan_id = $1 AND user_id = $2`,
            [id, a.id, day, done]
        );
        return this.plan(a, id);
    }
}

export const devotionals = new DevotionalService();
