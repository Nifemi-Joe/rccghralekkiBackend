// src/services/CareAutomationService.ts
// Pastoral-care automations:
//  • First-timer check-up reminders on a Day 1 / 3 / 7 / 14 / 30 cadence to the
//    assigned follow-up person (or follow-up leaders/pastor if unassigned).
//  • Absence flags: a member who regularly attends an event but has missed the
//    last N occurrences is flagged for follow-up and their group leader told.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { messaging } from '@services/MessagingService';
import { claimOnce, getChurch, getLeadersForMembers, getUsersByRoles, localNow, uniqueContacts } from '@services/PeopleDirectory';

const CHECKPOINTS = [1, 3, 7, 14, 30];

export class CareAutomationService {
    // ------------------------------------------------------------------
    // First-timer reminders
    // ------------------------------------------------------------------
    async firstTimerReminders(churchId: string) {
        const church = await getChurch(churchId);
        const now = localNow(church.timezone || 'Africa/Lagos');
        if (now.hour < 8) return { reminders: 0 };

        const { rows } = await pool.query(
            `SELECT ft.id, ft.first_name, ft.last_name, ft.phone, ft.first_visit_date, ft.last_contacted_at, ft.contact_attempts,
                    ft.follow_up_status, ft.follow_up_assigned_to, ft.visit_count,
                    (CURRENT_DATE - ft.first_visit_date::date) AS days_since,
                    u.first_name AS a_first, u.last_name AS a_last, u.email AS a_email, u.phone AS a_phone
             FROM first_timers ft
             LEFT JOIN users u ON u.id = ft.follow_up_assigned_to
             WHERE ft.church_id = $1 AND ft.deleted_at IS NULL
               AND COALESCE(ft.status, 'new') NOT IN ('converted', 'inactive')
               AND COALESCE(ft.follow_up_status, 'pending') <> 'completed'
               AND COALESCE(ft.wants_follow_up, true) = true
               AND ft.first_visit_date >= CURRENT_DATE - 45`,
            [churchId]
        );

        let reminders = 0;
        const unassigned: any[] = [];
        for (const ft of rows) {
            const days = Number(ft.days_since);
            const idx = CHECKPOINTS.indexOf(days);
            if (idx === -1) continue;
            const previous = idx === 0 ? 0 : CHECKPOINTS[idx - 1];
            const contactedSincePrevious = ft.last_contacted_at && new Date(ft.last_contacted_at) >= new Date(new Date(ft.first_visit_date).getTime() + previous * 86400000);
            if (contactedSincePrevious) continue;

            if (!ft.follow_up_assigned_to) {
                unassigned.push(ft);
                continue;
            }
            if (!(await claimOnce(churchId, 'first_timer_checkup', ft.id, 'multi', ft.follow_up_assigned_to, `D${days}`))) continue;
            const name = `${ft.first_name} ${ft.last_name}`.trim();
            const subject = days === 1 ? `Welcome call due: ${name}` : `Day ${days} check-up: ${name}`;
            const html = `<p>Hello ${ft.a_first || ''},</p>
                <p>Please check up on <strong>${name}</strong>, who first visited on <strong>${new Date(ft.first_visit_date).toDateString()}</strong>
                (${days} day${days === 1 ? '' : 's'} ago).</p>
                <p>Last contact: <strong>${ft.last_contacted_at ? new Date(ft.last_contacted_at).toDateString() : 'not yet contacted'}</strong> · attempts so far: ${ft.contact_attempts || 0}${ft.phone ? ` · phone: ${ft.phone}` : ''}.</p>
                <p>Log the call or message in Follow-up so the team can see progress.</p>`;
            await messaging.multiChannel(churchId, { name: `${ft.a_first || ''} ${ft.a_last || ''}`, email: ft.a_email, userId: ft.follow_up_assigned_to }, ['in_app', 'email'],
                { subject, html, text: `${subject}. First visit ${new Date(ft.first_visit_date).toDateString()}.` },
                { reference: `ftcheck-${ft.id}-${days}`, churchName: church.name, actionUrl: '/follow-up', type: 'follow_up_reminder' });
            await pool.query(`UPDATE first_timers SET last_reminder_at = NOW(), next_checkup_at = $2 WHERE id = $1`,
                [ft.id, CHECKPOINTS[idx + 1] ? new Date(new Date(ft.first_visit_date).getTime() + CHECKPOINTS[idx + 1] * 86400000) : null]).catch(() => undefined);
            reminders++;
        }

        if (unassigned.length && (await claimOnce(churchId, 'first_timer_unassigned_digest', churchId, 'multi', 'leaders', now.date))) {
            const leaders = uniqueContacts(await getUsersByRoles(churchId, ['follow_up_leader', 'pastor', 'admin']));
            const list = unassigned.map((f) => `<li><strong>${f.first_name} ${f.last_name}</strong> — first visit ${new Date(f.first_visit_date).toDateString()} (day ${f.days_since})</li>`).join('');
            for (const l of leaders) {
                await messaging.multiChannel(churchId, { name: l.name, email: l.email, userId: l.userId }, ['in_app', 'email'],
                    { subject: `${unassigned.length} first timer(s) need a follow-up person`, html: `<p>These first timers are due a check-up but nobody is assigned:</p><ul>${list}</ul><p>Assign them in Follow-up → Assignments.</p>`, text: `${unassigned.length} first timers due a check-up have no follow-up person.` },
                    { reference: `ft-unassigned-${now.date}`, churchName: church.name, actionUrl: '/follow-up', type: 'follow_up_reminder' });
                reminders++;
            }
        }
        return { reminders };
    }

    // ------------------------------------------------------------------
    // Absence flags for regular attendees
    // ------------------------------------------------------------------
    async detectAbsences(churchId: string) {
        // Events with at least 4 past occurrences that actually took check-ins
        const { rows: events } = await pool.query(
            `SELECT e.id, e.name, COALESCE(e.absence_threshold, 3) AS threshold
             FROM events e
             WHERE e.church_id = $1 AND e.deleted_at IS NULL AND COALESCE(e.track_absence, true) = true
               AND (SELECT COUNT(*) FROM event_instances ei
                    WHERE ei.event_id = e.id AND ei.instance_date < CURRENT_DATE AND COALESCE(ei.status, '') <> 'cancelled'
                      AND EXISTS (SELECT 1 FROM attendance a WHERE a.event_instance_id = ei.id)) >= 4`,
            [churchId]
        );

        let flagged = 0;
        for (const ev of events) {
            const threshold = Math.min(Math.max(Number(ev.threshold) || 3, 2), 6);
            const { rows: instances } = await pool.query(
                `SELECT ei.id, ei.instance_date FROM event_instances ei
                 WHERE ei.event_id = $1 AND ei.instance_date < CURRENT_DATE AND COALESCE(ei.status, '') <> 'cancelled'
                   AND EXISTS (SELECT 1 FROM attendance a WHERE a.event_instance_id = ei.id)
                 ORDER BY ei.instance_date DESC LIMIT 12`,
                [ev.id]
            );
            const recentIds = instances.slice(0, threshold).map((i) => i.id);
            const baselineIds = instances.slice(threshold).map((i) => i.id);
            if (baselineIds.length < 3) continue;

            // Regulars: attended ≥ 60% of the baseline window, but none of the most recent `threshold`
            const { rows: candidates } = await pool.query(
                `WITH base AS (
                    SELECT a.member_id, COUNT(DISTINCT a.event_instance_id) AS attended, MAX(a.checkin_time) AS last_seen
                    FROM attendance a WHERE a.event_instance_id = ANY($2::uuid[]) AND a.member_id IS NOT NULL
                    GROUP BY a.member_id
                 )
                 SELECT b.member_id, b.attended, b.last_seen, m.first_name, m.last_name, m.phone
                 FROM base b JOIN members m ON m.id = b.member_id
                 WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.status, 'active') = 'active'
                   AND b.attended::numeric / $4 >= 0.6
                   AND NOT EXISTS (SELECT 1 FROM attendance a2 WHERE a2.member_id = b.member_id AND a2.event_instance_id = ANY($3::uuid[]))
                   AND NOT EXISTS (SELECT 1 FROM attendance a3 WHERE a3.member_id = b.member_id AND a3.checkin_time > NOW() - INTERVAL '10 days')
                   AND NOT EXISTS (SELECT 1 FROM event_absence_notices n WHERE n.member_id = b.member_id AND n.event_id = $5
                                   AND n.created_at > NOW() - INTERVAL '21 days')`,
                [churchId, baselineIds, recentIds, baselineIds.length, ev.id]
            );

            for (const c of candidates) {
                const { rowCount } = await pool.query(
                    `INSERT INTO attendance_flags (church_id, member_id, event_id, flag_type, missed_count, usual_rate, last_attended_at)
                     SELECT $1, $2, $3, 'missed_regular', $4, $5, $6
                     WHERE NOT EXISTS (SELECT 1 FROM attendance_flags f WHERE f.church_id = $1 AND f.member_id = $2
                                       AND f.event_id = $3 AND f.status IN ('open', 'contacted'))`,
                    [churchId, c.member_id, ev.id, threshold, Math.round((Number(c.attended) / baselineIds.length) * 100), c.last_seen]
                );
                if (!rowCount) continue;
                flagged++;
                await this.notifyFlag(churchId, c, ev.name, threshold);
            }
        }

        // Auto-resolve flags for people who have come back
        const { rowCount: resolved } = await pool.query(
            `UPDATE attendance_flags f SET status = 'resolved', resolved_at = NOW(), notes = COALESCE(f.notes || E'\\n', '') || 'Auto-resolved: attended again', updated_at = NOW()
             WHERE f.church_id = $1 AND f.status IN ('open', 'contacted')
               AND EXISTS (SELECT 1 FROM attendance a WHERE a.member_id = f.member_id AND a.checkin_time > f.created_at)`,
            [churchId]
        );
        return { flagged, resolved: resolved || 0 };
    }

    private async notifyFlag(churchId: string, member: any, eventName: string, missed: number) {
        const church = await getChurch(churchId);
        const name = `${member.first_name} ${member.last_name}`.trim();
        const leaders = await getLeadersForMembers(churchId, [member.member_id]);
        const staff = await getUsersByRoles(churchId, ['pastor', 'follow_up_leader']);
        const subject = `Follow-up: ${name} has missed ${missed} ${eventName} in a row`;
        const html = `<p><strong>${name}</strong> usually attends <strong>${eventName}</strong> but has missed the last ${missed} occurrences
            (last seen ${member.last_seen ? new Date(member.last_seen).toDateString() : 'a while ago'}).</p>
            <p>A quick call or visit goes a long way. Update the flag in <em>Attendance → Follow-up flags</em> once you have reached out.</p>`;
        for (const l of leaders) {
            await messaging.multiChannel(churchId, { name: l.name, email: l.email, userId: l.userId }, ['in_app', 'email'],
                { subject, html: `<p>Hello ${l.name.split(' ')[0]}, this concerns a member of <strong>${l.groupName}</strong>.</p>${html}` },
                { reference: `absence-flag-${member.member_id}`, churchName: church.name, actionUrl: '/attendance/insights?tab=flags', type: 'attendance_flag' });
        }
        for (const s of staff) {
            if (s.userId) await messaging.sendInApp(churchId, s.userId, subject, `${name} usually attends ${eventName}. Open the follow-up flags to assign someone.`, { type: 'attendance_flag', actionUrl: '/attendance/insights?tab=flags' }).catch(() => undefined);
        }
    }

    async listFlags(churchId: string, status?: string) {
        const { rows } = await pool.query(
            `SELECT f.*, m.first_name, m.last_name, m.phone, m.email, e.name AS event_name,
                    u.first_name AS assignee_first, u.last_name AS assignee_last,
                    (SELECT STRING_AGG(DISTINCT g.name, ', ') FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.member_id = f.member_id AND g.deleted_at IS NULL) AS groups
             FROM attendance_flags f
             JOIN members m ON m.id = f.member_id
             LEFT JOIN events e ON e.id = f.event_id
             LEFT JOIN users u ON u.id = f.assigned_to
             WHERE f.church_id = $1 AND ($2::text IS NULL OR f.status = $2)
             ORDER BY (f.status = 'open') DESC, f.created_at DESC LIMIT 300`,
            [churchId, status || null]
        );
        return rows;
    }

    async updateFlag(churchId: string, id: string, data: { status?: string; assignedTo?: string | null; note?: string }, userId: string) {
        const allowed = ['open', 'contacted', 'resolved', 'dismissed'];
        if (data.status && !allowed.includes(data.status)) throw new AppError('Invalid status', 400);
        const { rows } = await pool.query(
            `UPDATE attendance_flags SET
                status = COALESCE($3, status),
                assigned_to = CASE WHEN $4::boolean THEN $5::uuid ELSE assigned_to END,
                notes = CASE WHEN $6::text IS NOT NULL THEN COALESCE(notes || E'\\n', '') || TO_CHAR(NOW(), 'YYYY-MM-DD') || ': ' || $6 ELSE notes END,
                resolved_by = CASE WHEN $3 IN ('resolved', 'dismissed') THEN $7::uuid ELSE resolved_by END,
                resolved_at = CASE WHEN $3 IN ('resolved', 'dismissed') THEN NOW() ELSE resolved_at END,
                updated_at = NOW()
             WHERE id = $1 AND church_id = $2 RETURNING *`,
            [id, churchId, data.status || null, data.assignedTo !== undefined, data.assignedTo || null, data.note?.slice(0, 1000) || null, userId]
        );
        if (!rows[0]) throw new AppError('Flag not found', 404);
        if (data.assignedTo) {
            await messaging.sendInApp(churchId, data.assignedTo, 'Attendance follow-up assigned to you', 'A regular attendee has been missing — please reach out.', { type: 'attendance_flag', actionUrl: '/attendance/insights?tab=flags' }).catch(() => undefined);
        }
        return rows[0];
    }

    async runAll() {
        const { rows } = await pool.query(`SELECT id FROM churches WHERE COALESCE(is_active, true) = true AND deleted_at IS NULL`);
        for (const { id } of rows) {
            try {
                await this.firstTimerReminders(id);
            } catch (error) {
                logger.error(`First-timer reminders failed for ${id}`, error);
            }
        }
    }

    async runAbsenceDetectionAll() {
        const { rows } = await pool.query(`SELECT id FROM churches WHERE COALESCE(is_active, true) = true AND deleted_at IS NULL`);
        for (const { id } of rows) {
            try {
                await this.detectAbsences(id);
            } catch (error) {
                logger.error(`Absence detection failed for ${id}`, error);
            }
        }
    }
}

export const careAutomation = new CareAutomationService();
