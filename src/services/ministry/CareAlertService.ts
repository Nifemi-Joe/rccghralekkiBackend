// src/services/ministry/CareAlertService.ts
// Absence alerts. Every night this looks for people who may be drifting:
//   • missed_services  — a regular who has missed the last few services (from the
//                        existing absence detector's attendance_flags)
//   • fellowship_drop  — a regular at house fellowship who has missed the last 3 meetings
//   • giving_drop      — someone who gave regularly but has not given in ~2 months
// Each alert becomes a gentle follow-up task for the person's fellowship leader or
// group leader. Giving alerts are private: they go only to people who can see the
// church's finances and care alerts, never to group leaders.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor, can, requireCan, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { churchSettings, logAction, oneOf, saveSetting } from './common';

const KIND_LABEL: Record<string, string> = { missed_services: 'Missed services', fellowship_drop: 'Missing house fellowship', giving_drop: 'Giving has stopped' };

class CareAlertService {
    async settings(churchId: string) {
        const s = (await churchSettings(churchId)).careAlerts || {};
        return { enabled: s.enabled !== false, missedServices: s.missedServices !== false, fellowship: s.fellowship !== false, giving: s.giving === true, followUpDays: Number(s.followUpDays) || 5 };
    }

    async saveSettings(a: Actor, body: any) {
        await requireCan(a, 'care_alerts', 'edit');
        const v = { enabled: body.enabled !== false, missedServices: body.missedServices !== false, fellowship: body.fellowship !== false, giving: body.giving === true, followUpDays: Math.max(1, Math.min(30, Number(body.followUpDays) || 5)) };
        await saveSetting(a.churchId, 'careAlerts', v);
        return v;
    }

    /** Who should follow this person up: fellowship leader → group leader → nobody (pastoral team sees it). */
    private async assignee(churchId: string, memberId: string, kind: string): Promise<{ userId: string | null; reason: string | null }> {
        if (kind === 'giving_drop') return { userId: null, reason: 'Pastoral team (private)' };
        const { rows: f } = await pool.query(
            `SELECT hf.leader_user_id, hf.name FROM fellowship_members fm JOIN house_fellowships hf ON hf.id = fm.fellowship_id
              WHERE fm.member_id = $1 AND fm.status = 'approved' AND hf.deleted_at IS NULL AND hf.leader_user_id IS NOT NULL LIMIT 1`,
            [memberId]
        );
        if (f[0]) return { userId: f[0].leader_user_id, reason: `Fellowship leader · ${f[0].name}` };
        const { rows: g } = await pool.query(
            `SELECT g.name, COALESCE(u.id, u2.id) AS user_id FROM group_members gm JOIN groups g ON g.id = gm.group_id
               LEFT JOIN users u ON u.member_id = g.leader_id LEFT JOIN members lm ON lm.id = g.leader_id LEFT JOIN users u2 ON u2.id = lm.user_id
              WHERE gm.member_id = $1 AND g.church_id = $2 AND g.leader_id IS NOT NULL AND g.leader_id <> $1 LIMIT 1`,
            [memberId, churchId]
        ).catch(() => ({ rows: [] as any[] }));
        if (g[0]?.user_id) return { userId: g[0].user_id, reason: `Group leader · ${g[0].name}` };
        return { userId: null, reason: null };
    }

    private async raise(churchId: string, memberId: string, kind: string, detail: Record<string, any>, followUpDays: number): Promise<boolean> {
        // Not again if the same alert was closed in the last 30 days
        const { rowCount: recent } = await pool.query(
            `SELECT 1 FROM care_alerts WHERE member_id = $1 AND kind = $2 AND (status IN ('open', 'contacted') OR resolved_at > NOW() - INTERVAL '30 days') LIMIT 1`,
            [memberId, kind]
        );
        if (recent) return false;
        const who = await this.assignee(churchId, memberId, kind);
        const { rows } = await pool.query(
            `INSERT INTO care_alerts (church_id, member_id, kind, detail, assigned_user_id, assigned_reason, due_at)
             VALUES ($1, $2, $3, $4, $5, $6, NOW() + ($7 || ' days')::interval) ON CONFLICT DO NOTHING RETURNING id`,
            [churchId, memberId, kind, JSON.stringify(detail), who.userId, who.reason, String(followUpDays)]
        );
        if (rows[0] && who.userId) {
            const { rows: m } = await pool.query(`SELECT first_name, last_name FROM members WHERE id = $1`, [memberId]);
            await notifyUser(churchId, who.userId, 'A gentle check-in', `${m[0]?.first_name} ${m[0]?.last_name} — ${KIND_LABEL[kind]}. A quick call or message to say "we missed you" goes a long way.`, { actionUrl: `/care-alerts?id=${rows[0].id}`, type: 'care_alert' });
        }
        return !!rows[0];
    }

    async runChurch(churchId: string) {
        const s = await this.settings(churchId);
        if (!s.enabled) return { raised: 0 };
        let raised = 0;

        if (s.missedServices) {
            const { rows } = await pool.query(
                `SELECT f.member_id, f.missed_count, f.last_attended_at, e.name AS event_name FROM attendance_flags f LEFT JOIN events e ON e.id = f.event_id
                  WHERE f.church_id = $1 AND f.status = 'open' AND f.created_at > NOW() - INTERVAL '14 days'`,
                [churchId]
            ).catch(() => ({ rows: [] as any[] }));
            for (const r of rows) if (await this.raise(churchId, r.member_id, 'missed_services', { service: r.event_name, missed: r.missed_count, lastSeen: r.last_attended_at }, s.followUpDays)) raised++;
        }

        if (s.fellowship) {
            const { rows } = await pool.query(
                `WITH meetings AS (
                    SELECT id, fellowship_id, scheduled_at, ROW_NUMBER() OVER (PARTITION BY fellowship_id ORDER BY scheduled_at DESC) AS rn
                      FROM fellowship_meetings WHERE church_id = $1 AND status IN ('ended', 'scheduled') AND scheduled_at < NOW() AND attendance_count > 0
                 ), recent AS (SELECT * FROM meetings WHERE rn <= 3), base AS (SELECT * FROM meetings WHERE rn BETWEEN 4 AND 12)
                 SELECT fm.member_id, hf.name,
                        (SELECT COUNT(*) FROM base b JOIN fellowship_attendance fa ON fa.meeting_id = b.id AND fa.member_id = fm.member_id AND fa.status = 'present' WHERE b.fellowship_id = fm.fellowship_id) AS base_present,
                        (SELECT COUNT(*) FROM base b WHERE b.fellowship_id = fm.fellowship_id) AS base_total,
                        (SELECT COUNT(*) FROM recent r WHERE r.fellowship_id = fm.fellowship_id) AS recent_total,
                        (SELECT COUNT(*) FROM recent r JOIN fellowship_attendance fa ON fa.meeting_id = r.id AND fa.member_id = fm.member_id AND fa.status = 'present' WHERE r.fellowship_id = fm.fellowship_id) AS recent_present
                   FROM fellowship_members fm JOIN house_fellowships hf ON hf.id = fm.fellowship_id
                  WHERE fm.church_id = $1 AND fm.status = 'approved'`,
                [churchId]
            );
            for (const r of rows) {
                if (Number(r.recent_total) >= 3 && Number(r.recent_present) === 0 && Number(r.base_total) >= 3 && Number(r.base_present) / Number(r.base_total) >= 0.6) {
                    if (await this.raise(churchId, r.member_id, 'fellowship_drop', { fellowship: r.name, missed: 3 }, s.followUpDays)) raised++;
                }
            }
        }

        if (s.giving) {
            const { rows } = await pool.query(
                `WITH g AS (
                    SELECT member_id, COALESCE(paid_at, created_at) AS at FROM giving_payments WHERE church_id = $1 AND status = 'success' AND member_id IS NOT NULL
                    UNION ALL
                    SELECT member_id, transaction_date::timestamp FROM transactions WHERE church_id = $1 AND member_id IS NOT NULL AND amount > 0
                 )
                 SELECT member_id, COUNT(*) FILTER (WHERE at BETWEEN NOW() - INTERVAL '8 months' AND NOW() - INTERVAL '2 months') AS base_gifts,
                        COUNT(DISTINCT date_trunc('month', at)) FILTER (WHERE at BETWEEN NOW() - INTERVAL '8 months' AND NOW() - INTERVAL '2 months') AS base_months,
                        COUNT(*) FILTER (WHERE at > NOW() - INTERVAL '2 months') AS recent_gifts, MAX(at) AS last_gift
                   FROM g GROUP BY member_id`,
                [churchId]
            );
            for (const r of rows) {
                if (Number(r.base_months) >= 4 && Number(r.recent_gifts) === 0) {
                    if (await this.raise(churchId, r.member_id, 'giving_drop', { lastGift: r.last_gift, regularMonths: Number(r.base_months) }, s.followUpDays)) raised++;
                }
            }
        }
        return { raised };
    }

    async runAll() {
        const { rows } = await pool.query(`SELECT id FROM churches WHERE COALESCE(is_active, true) = true AND deleted_at IS NULL`);
        for (const { id } of rows) {
            try {
                await this.runChurch(id);
            } catch (e) {
                logger.error(`care alerts failed for ${id}`, e);
            }
        }
    }

    async list(a: Actor, q: { status?: string; kind?: string; mine?: boolean }) {
        const all = (await can(a, 'care_alerts', 'view')) && !q.mine;
        const seesGiving = all && (await can(a, 'financials', 'view'));
        const { rows } = await pool.query(
            `SELECT c.*, m.first_name, m.last_name, m.phone, m.profile_image_url, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS assigned_name
               FROM care_alerts c JOIN members m ON m.id = c.member_id LEFT JOIN users u ON u.id = c.assigned_user_id
              WHERE c.church_id = $1 AND ($2::boolean OR c.assigned_user_id = $3)
                AND ($4::boolean OR c.kind <> 'giving_drop')
                AND ($5::text IS NULL OR c.status = $5) AND ($6::text IS NULL OR c.kind = $6)
              ORDER BY CASE c.status WHEN 'open' THEN 0 WHEN 'contacted' THEN 1 ELSE 2 END, c.created_at DESC LIMIT 300`,
            [a.churchId, all, a.id, seesGiving, q.status || null, q.kind || null]
        );
        const { rows: stats } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE status = 'open')::int AS open, COUNT(*) FILTER (WHERE status = 'contacted')::int AS contacted,
                    COUNT(*) FILTER (WHERE status = 'resolved' AND resolved_at > NOW() - INTERVAL '30 days')::int AS resolved_30d,
                    COUNT(*) FILTER (WHERE status IN ('open', 'contacted') AND due_at < NOW())::int AS overdue
               FROM care_alerts WHERE church_id = $1 AND ($2::boolean OR assigned_user_id = $3) AND ($4::boolean OR kind <> 'giving_drop')`,
            [a.churchId, all, a.id, seesGiving]
        );
        return { alerts: rows.map((r) => ({ ...r, kindLabel: KIND_LABEL[r.kind] })), stats: stats[0], canManage: await can(a, 'care_alerts', 'edit'), settings: all ? await this.settings(a.churchId) : null };
    }

    async update(a: Actor, id: string, body: any) {
        const { rows } = await pool.query(`SELECT * FROM care_alerts WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        const c = rows[0];
        if (!c) throw new AppError('Alert not found', 404);
        const manager = await can(a, 'care_alerts', 'edit');
        if (!manager && c.assigned_user_id !== a.id) throw new AppError('Alert not found', 404);
        if (c.kind === 'giving_drop' && !(await can(a, 'financials', 'view'))) throw new AppError('Alert not found', 404);
        const status = body.status ? oneOf(body.status, ['open', 'contacted', 'resolved', 'dismissed'] as const, 'Status') : c.status;
        let assigned = c.assigned_user_id;
        if (body.assignedUserId !== undefined && manager) assigned = body.assignedUserId || null;
        await pool.query(
            `UPDATE care_alerts SET status = $1, note = COALESCE($2, note), assigned_user_id = $3,
                    resolved_at = CASE WHEN $1 IN ('resolved', 'dismissed') THEN NOW() ELSE NULL END,
                    resolved_by = CASE WHEN $1 IN ('resolved', 'dismissed') THEN $4::uuid ELSE NULL END, updated_at = NOW() WHERE id = $5`,
            [status, text(body.note, 2000), assigned, a.id, id]
        );
        if (assigned && assigned !== c.assigned_user_id) await notifyUser(a.churchId, assigned, 'A follow-up was passed to you', 'Someone in the church could do with a call. Open Care alerts to see who.', { actionUrl: `/care-alerts?id=${id}` });
        await logAction(a, 'update', 'care_alert', id, `Care alert → ${status}`);
        return { ok: true };
    }
}

export const careAlerts = new CareAlertService();
