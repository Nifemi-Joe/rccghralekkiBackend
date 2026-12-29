// src/services/ministry/PrayerService.ts
// Prayer wall. Members post requests for everyone (public) or for the prayer team
// only; others tap "I prayed". When God answers, the request can be marked
// answered and turned into a testimony in one step.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { testimonies } from '@services/TestimonyService';
import { actorName, logAction, oneOf, optionalMember, usersWith } from './common';

const CATEGORIES = ['general', 'healing', 'family', 'finances', 'career', 'salvation', 'guidance', 'thanksgiving', 'other'] as const;

class PrayerService {
    async wall(a: Actor, q: { filter?: string; category?: string; page?: number }) {
        const team = await can(a, 'prayer', 'view');
        const size = 30;
        const offset = (Math.max(1, q.page || 1) - 1) * size;
        const filter = q.filter || 'all';
        const { rows } = await pool.query(
            `SELECT p.id, p.body, p.category, p.visibility, p.is_anonymous, p.status, p.answer_note, p.answered_at, p.prayed_count, p.created_at, p.source, p.testimony_id,
                    (p.user_id = $2) AS mine,
                    CASE WHEN p.is_anonymous AND NOT ($3::boolean AND p.visibility = 'team') AND p.user_id IS DISTINCT FROM $2 THEN NULL ELSE COALESCE(p.author_name, TRIM(CONCAT(u.first_name, ' ', u.last_name))) END AS author,
                    CASE WHEN p.is_anonymous AND p.user_id IS DISTINCT FROM $2 THEN NULL ELSE u.profile_image_url END AS avatar,
                    EXISTS (SELECT 1 FROM prayer_prayed x WHERE x.request_id = p.id AND x.user_id = $2) AS i_prayed
               FROM prayer_requests p LEFT JOIN users u ON u.id = p.user_id
              WHERE p.church_id = $1
                AND (p.visibility = 'public' OR p.user_id = $2 OR $3::boolean)
                AND (p.status <> 'hidden' OR p.user_id = $2 OR $3::boolean)
                AND ($4 = 'all' OR ($4 = 'mine' AND p.user_id = $2) OR ($4 = 'answered' AND p.status = 'answered') OR ($4 = 'team' AND p.visibility = 'team') OR ($4 = 'open' AND p.status = 'open'))
                AND ($5::text IS NULL OR p.category = $5)
              ORDER BY CASE WHEN p.status = 'open' THEN 0 ELSE 1 END, p.created_at DESC LIMIT ${size} OFFSET ${offset}`,
            [a.churchId, a.id, team, filter, q.category || null]
        );
        const { rows: stats } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'answered')::int AS answered,
                    COALESCE(SUM(prayed_count), 0)::int AS prayers FROM prayer_requests WHERE church_id = $1 AND (visibility = 'public' OR $2::boolean) AND status <> 'hidden'`,
            [a.churchId, team]
        );
        return { requests: rows, stats: stats[0], isTeam: team, canModerate: await can(a, 'prayer', 'edit') };
    }

    async post(a: Actor, body: any) {
        const visibility = oneOf(body.visibility, ['public', 'team'] as const, 'Visibility', 'public');
        const { rows: recent } = await pool.query(`SELECT COUNT(*)::int AS n FROM prayer_requests WHERE user_id = $1 AND created_at > NOW() - INTERVAL '1 hour'`, [a.id]);
        if (recent[0].n >= 5) throw new AppError('You have posted several requests in the last hour. Please wait a little before posting again.', 429);
        const { rows } = await pool.query(
            `INSERT INTO prayer_requests (church_id, user_id, member_id, author_name, body, category, visibility, is_anonymous) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
            [a.churchId, a.id, await optionalMember(a), await actorName(a), requiredText(body.body, 2000, 'Prayer request'), oneOf(body.category, CATEGORIES, 'Category', 'general'), visibility, body.isAnonymous === true]
        );
        if (visibility === 'team') {
            for (const uid of await usersWith(a.churchId, 'prayer', 'view', 30)) {
                if (uid !== a.id) await notifyUser(a.churchId, uid, 'New prayer request for the team', String(body.body).slice(0, 140), { actionUrl: '/prayer?filter=team', type: 'prayer' });
            }
        }
        return { id: rows[0].id };
    }

    async pray(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT id, user_id, visibility FROM prayer_requests WHERE id = $1 AND church_id = $2 AND status <> 'hidden'`, [id, a.churchId]);
        const p = rows[0];
        if (!p || (p.visibility === 'team' && p.user_id !== a.id && !(await can(a, 'prayer', 'view')))) throw new AppError('Request not found', 404);
        const ins = await pool.query(`INSERT INTO prayer_prayed (request_id, user_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`, [id, a.id]);
        if (ins.rowCount) {
            const { rows: c } = await pool.query(`UPDATE prayer_requests SET prayed_count = prayed_count + 1 WHERE id = $1 RETURNING prayed_count`, [id]);
            // Encourage the person at 1, 5, 10, 25, 50 … prayers
            if (p.user_id && p.user_id !== a.id && [1, 5, 10, 25, 50, 100].includes(c[0].prayed_count)) {
                await notifyUser(a.churchId, p.user_id, 'People are praying for you', `${c[0].prayed_count} ${c[0].prayed_count === 1 ? 'person has' : 'people have'} prayed for your request.`, { actionUrl: '/prayer?filter=mine', type: 'prayer' });
            }
            return { prayed: true, count: c[0].prayed_count };
        }
        const { rows: c } = await pool.query(`SELECT prayed_count FROM prayer_requests WHERE id = $1`, [id]);
        return { prayed: true, count: c[0].prayed_count };
    }

    async answered(a: Actor, id: string, body: any) {
        const { rows } = await pool.query(`SELECT * FROM prayer_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const p = rows[0];
        if (!p || (p.user_id !== a.id && !(await can(a, 'prayer', 'edit')))) throw new AppError('Request not found', 404);
        await pool.query(`UPDATE prayer_requests SET status = 'answered', answer_note = $1, answered_at = NOW(), updated_at = NOW() WHERE id = $2`, [text(body.note, 2000), id]);
        let testimonyId: string | null = null;
        // Sharing is the person's own explicit choice (the "share as a testimony" tick box), so it is their consent
        if (body.shareAsTestimony === true && p.user_id === a.id) {
            const t: any = await testimonies.submitFromApp(a, { consentPublish: true, title: text(body.title, 150) || 'God answered my prayer', body: `${text(body.note, 4000) || ''}\n\nWhat I prayed for: ${p.body}`.trim(), category: p.category === 'healing' ? 'healing' : p.category === 'family' ? 'family' : p.category === 'career' ? 'career' : 'breakthrough' });
            testimonyId = t?.id || null;
            if (testimonyId) await pool.query(`UPDATE prayer_requests SET testimony_id = $1 WHERE id = $2`, [testimonyId, id]);
        }
        // Tell the people who prayed
        const { rows: prayed } = await pool.query(`SELECT user_id FROM prayer_prayed WHERE request_id = $1 AND user_id <> $2 LIMIT 200`, [id, a.id]);
        for (const r of prayed) await notifyUser(a.churchId, r.user_id, 'A prayer you prayed was answered 🙌', String(text(body.note, 140) || p.body).slice(0, 140), { actionUrl: '/prayer?filter=answered', type: 'prayer' });
        return { ok: true, testimonyId };
    }

    async moderate(a: Actor, id: string, action: string) {
        if (!(await can(a, 'prayer', 'edit'))) throw new AppError('Only the prayer team leaders can do this', 403);
        const status = action === 'hide' ? 'hidden' : action === 'restore' ? 'open' : null;
        if (!status) throw new AppError('Unknown action', 400);
        await pool.query(`UPDATE prayer_requests SET status = $1, updated_at = NOW() WHERE id = $2 AND church_id = $3`, [status, id, a.churchId]);
        await logAction(a, 'update', 'prayer_request', id, `Prayer request ${action}`);
        return { ok: true };
    }

    async remove(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT user_id FROM prayer_requests WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0] || (rows[0].user_id !== a.id && !(await can(a, 'prayer', 'delete')))) throw new AppError('Request not found', 404);
        await pool.query(`DELETE FROM prayer_requests WHERE id = $1`, [id]);
        return { ok: true };
    }

    /** Prayer requests sent through the church website arrive here for the team. */
    async fromWebsite(churchId: string, name: string, body: string) {
        await pool.query(
            `INSERT INTO prayer_requests (church_id, author_name, body, category, visibility, source) VALUES ($1, $2, $3, 'general', 'team', 'website')`,
            [churchId, name.slice(0, 150), body.slice(0, 2000)]
        );
    }
}

export const prayerWall = new PrayerService();
