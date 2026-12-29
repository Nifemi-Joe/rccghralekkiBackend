// src/services/ministry/RotaService.ts
// Volunteer rotas for ushers, choir, media, protocol, Sunday School teachers …
// Leaders build teams and shifts and assign people; volunteers confirm or decline,
// ask for a swap (anyone else on the team can take it), and get a reminder before
// their shift. Leaders see which shifts are short-staffed.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, requireCan, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import logger from '@config/logger';
import { isoTime, logAction, optionalMember, requireMember, tx, userForMember } from './common';

class RotaService {
    /** Rota admins, or the leader of this team. */
    private async canLead(a: Actor, teamId: string): Promise<boolean> {
        if (await can(a, 'rotas', 'edit')) return true;
        const me = await optionalMember(a);
        if (!me) return false;
        const { rowCount } = await pool.query(`SELECT 1 FROM rota_team_members WHERE team_id = $1 AND member_id = $2 AND is_leader`, [teamId, me]);
        return !!rowCount;
    }

    private async requireLead(a: Actor, teamId: string) {
        if (!(await this.canLead(a, teamId))) throw new AppError('Only the team leader or a rota administrator can do this', 403);
    }

    // ---- Teams ---------------------------------------------------------------------------
    async teams(a: Actor) {
        const me = await optionalMember(a);
        const admin = await can(a, 'rotas', 'view');
        const { rows } = await pool.query(
            `SELECT t.*, (SELECT COUNT(*)::int FROM rota_team_members x WHERE x.team_id = t.id) AS member_count,
                    EXISTS (SELECT 1 FROM rota_team_members x WHERE x.team_id = t.id AND x.member_id = $2 AND x.is_leader) AS i_lead,
                    EXISTS (SELECT 1 FROM rota_team_members x WHERE x.team_id = t.id AND x.member_id = $2) AS i_am_member,
                    (SELECT COUNT(*)::int FROM rota_shifts s WHERE s.team_id = t.id AND s.starts_at > NOW() AND s.starts_at < NOW() + INTERVAL '30 days'
                        AND (SELECT COUNT(*) FROM rota_assignments ra WHERE ra.shift_id = s.id AND ra.status IN ('assigned', 'confirmed')) < s.needed) AS short_shifts
               FROM rota_teams t WHERE t.church_id = $1 AND t.is_active
                AND ($3::boolean OR EXISTS (SELECT 1 FROM rota_team_members x WHERE x.team_id = t.id AND x.member_id = $2))
              ORDER BY t.name`,
            [a.churchId, me, admin]
        );
        return { teams: rows, canCreate: await can(a, 'rotas', 'create') };
    }

    async saveTeam(a: Actor, body: any, id?: string) {
        if (id) await this.requireLead(a, id);
        else await requireCan(a, 'rotas', 'create');
        const roles = Array.isArray(body.roles) ? body.roles.map((r: any) => text(r, 60)).filter(Boolean).slice(0, 20) : [];
        const vals = [requiredText(body.name, 100, 'Team name'), text(body.description, 300), body.groupId || null, /^#[0-9a-f]{6}$/i.test(body.color) ? body.color : '#2563eb', JSON.stringify(roles), Math.max(1, Math.min(168, Number(body.reminderHours) || 24))];
        if (id) {
            const { rows } = await pool.query(`UPDATE rota_teams SET name=$1, description=$2, group_id=$3, color=$4, roles=$5, reminder_hours=$6 WHERE id=$7 AND church_id=$8 RETURNING *`, [...vals, id, a.churchId]);
            return rows[0];
        }
        const { rows } = await pool.query(`INSERT INTO rota_teams (name, description, group_id, color, roles, reminder_hours, church_id) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`, [...vals, a.churchId]);
        // Bring in the group's members when a group is linked
        if (body.groupId) {
            await pool.query(
                `INSERT INTO rota_team_members (team_id, member_id, church_id) SELECT $1, gm.member_id, $2 FROM group_members gm JOIN members m ON m.id = gm.member_id
                  WHERE gm.group_id = $3 AND m.deleted_at IS NULL ON CONFLICT DO NOTHING`, [rows[0].id, a.churchId, body.groupId]
            ).catch(() => undefined);
        }
        await logAction(a, 'create', 'rota_team', rows[0].id, `Created rota team ${rows[0].name}`);
        return rows[0];
    }

    async archiveTeam(a: Actor, id: string) {
        await requireCan(a, 'rotas', 'delete');
        await pool.query(`UPDATE rota_teams SET is_active = false WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        return { ok: true };
    }

    async team(a: Actor, id: string, from?: string) {
        const { rows } = await pool.query(`SELECT * FROM rota_teams WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0]) throw new AppError('Team not found', 404);
        const lead = await this.canLead(a, id);
        const me = await optionalMember(a);
        if (!lead && !(await can(a, 'rotas', 'view'))) {
            const { rowCount } = await pool.query(`SELECT 1 FROM rota_team_members WHERE team_id = $1 AND member_id = $2`, [id, me]);
            if (!rowCount) throw new AppError('Team not found', 404);
        }
        const { rows: members } = await pool.query(
            `SELECT x.member_id, x.is_leader, x.roles, m.first_name, m.last_name, m.phone, m.profile_image_url,
                    (SELECT COUNT(*)::int FROM rota_assignments ra JOIN rota_shifts s ON s.id = ra.shift_id WHERE ra.member_id = x.member_id AND s.team_id = x.team_id AND s.starts_at > NOW() - INTERVAL '90 days' AND ra.status IN ('assigned','confirmed')) AS recent_shifts
               FROM rota_team_members x JOIN members m ON m.id = x.member_id WHERE x.team_id = $1 ORDER BY x.is_leader DESC, m.first_name`,
            [id]
        );
        const start = from && !Number.isNaN(Date.parse(from)) ? new Date(from) : new Date(Date.now() - 86400000);
        const { rows: shifts } = await pool.query(
            `SELECT s.*, COALESCE(json_agg(json_build_object('id', ra.id, 'memberId', ra.member_id, 'status', ra.status, 'name', m.first_name || ' ' || m.last_name, 'swapNote', ra.swap_note) ORDER BY m.first_name) FILTER (WHERE ra.id IS NOT NULL), '[]') AS assignments
               FROM rota_shifts s LEFT JOIN rota_assignments ra ON ra.shift_id = s.id LEFT JOIN members m ON m.id = ra.member_id
              WHERE s.team_id = $1 AND s.starts_at >= $2 GROUP BY s.id ORDER BY s.starts_at LIMIT 200`,
            [id, start]
        );
        return { team: rows[0], members, shifts: shifts.map((s) => ({ ...s, filled: s.assignments.filter((x: any) => ['assigned', 'confirmed'].includes(x.status)).length })), canLead: lead, meId: me };
    }

    async setMembers(a: Actor, teamId: string, body: any) {
        await this.requireLead(a, teamId);
        const add: string[] = Array.isArray(body.add) ? body.add.slice(0, 200) : [];
        const remove: string[] = Array.isArray(body.remove) ? body.remove.slice(0, 200) : [];
        for (const m of add) await pool.query(`INSERT INTO rota_team_members (team_id, member_id, church_id) SELECT $1, id, $3 FROM members WHERE id = $2 AND church_id = $3 ON CONFLICT DO NOTHING`, [teamId, m, a.churchId]);
        if (remove.length) await pool.query(`DELETE FROM rota_team_members WHERE team_id = $1 AND member_id = ANY($2::uuid[])`, [teamId, remove]);
        if (body.leader && body.leader.memberId) {
            if (!(await can(a, 'rotas', 'edit'))) throw new AppError('Only a rota administrator can change team leaders', 403);
            await pool.query(`UPDATE rota_team_members SET is_leader = $1 WHERE team_id = $2 AND member_id = $3`, [!!body.leader.isLeader, teamId, body.leader.memberId]);
        }
        return this.team(a, teamId);
    }

    // ---- Shifts --------------------------------------------------------------------------
    /** Create one shift, or the same shift every week for N weeks. */
    async createShifts(a: Actor, teamId: string, body: any) {
        await this.requireLead(a, teamId);
        const start = isoTime(body.startsAt, 'Start');
        const end = isoTime(body.endsAt, 'End');
        if (end <= start) throw new AppError('The shift must end after it starts', 400);
        const weeks = Math.max(1, Math.min(26, Number(body.repeatWeeks) || 1));
        const ids: string[] = [];
        for (let w = 0; w < weeks; w++) {
            const s = new Date(start.getTime() + w * 7 * 86400000);
            const e = new Date(end.getTime() + w * 7 * 86400000);
            const { rows } = await pool.query(
                `INSERT INTO rota_shifts (church_id, team_id, title, role, starts_at, ends_at, needed, notes, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
                [a.churchId, teamId, requiredText(body.title, 120, 'Shift name'), text(body.role, 60), s, e, Math.max(1, Math.min(200, Number(body.needed) || 1)), text(body.notes, 500), a.id]
            );
            ids.push(rows[0].id);
        }
        return { created: ids.length, ids };
    }

    async deleteShift(a: Actor, shiftId: string) {
        const s = await this.shift(a, shiftId);
        await this.requireLead(a, s.team_id);
        const { rows } = await pool.query(`SELECT member_id FROM rota_assignments WHERE shift_id = $1 AND status IN ('assigned', 'confirmed')`, [shiftId]);
        await pool.query(`DELETE FROM rota_shifts WHERE id = $1`, [shiftId]);
        for (const r of rows) {
            const uid = await userForMember(r.member_id);
            if (uid) await notifyUser(a.churchId, uid, 'Shift cancelled', `${s.title} on ${new Date(s.starts_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })} has been cancelled.`, { actionUrl: '/rotas/my' });
        }
        return { ok: true };
    }

    private async shift(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT s.*, t.name AS team_name FROM rota_shifts s JOIN rota_teams t ON t.id = s.team_id WHERE s.id = $1 AND s.church_id = $2`, [id, a.churchId]);
        if (!rows[0]) throw new AppError('Shift not found', 404);
        return rows[0];
    }

    async assign(a: Actor, shiftId: string, body: any) {
        const s = await this.shift(a, shiftId);
        await this.requireLead(a, s.team_id);
        const memberIds: string[] = Array.isArray(body.memberIds) ? body.memberIds.slice(0, 50) : [];
        const when = new Date(s.starts_at).toLocaleString('en-GB', { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Lagos' });
        for (const m of memberIds) {
            // Same person, overlapping shift on another team?
            const { rows: clash } = await pool.query(
                `SELECT t.name FROM rota_assignments ra JOIN rota_shifts s2 ON s2.id = ra.shift_id JOIN rota_teams t ON t.id = s2.team_id
                  WHERE ra.member_id = $1 AND ra.status IN ('assigned', 'confirmed') AND s2.id <> $2 AND s2.starts_at < $4 AND s2.ends_at > $3 LIMIT 1`,
                [m, shiftId, s.starts_at, s.ends_at]
            );
            if (clash[0] && !body.allowClash) throw new AppError(`One of these people is already serving with ${clash[0].name} at that time`, 409);
            const { rowCount } = await pool.query(
                `INSERT INTO rota_assignments (shift_id, church_id, member_id) SELECT $1, $2, id FROM members WHERE id = $3 AND church_id = $2
                 ON CONFLICT (shift_id, member_id) DO UPDATE SET status = 'assigned', swap_note = NULL WHERE rota_assignments.status = 'declined'`,
                [shiftId, a.churchId, m]
            );
            if (rowCount) {
                const uid = await userForMember(m);
                if (uid) await notifyUser(a.churchId, uid, `You're on the ${s.team_name} rota`, `${s.title} · ${when}. Please confirm you can make it.`, { actionUrl: '/rotas/my', type: 'rota' });
            }
        }
        if (Array.isArray(body.removeIds) && body.removeIds.length) await pool.query(`DELETE FROM rota_assignments WHERE shift_id = $1 AND member_id = ANY($2::uuid[])`, [shiftId, body.removeIds]);
        return this.team(a, s.team_id, new Date(Date.now() - 86400000).toISOString());
    }

    // ---- Volunteers ----------------------------------------------------------------------
    async my(a: Actor) {
        const me = await optionalMember(a);
        if (!me) return { shifts: [], openSwaps: [] };
        const { rows } = await pool.query(
            `SELECT ra.id AS assignment_id, ra.status, ra.swap_note, s.id AS shift_id, s.title, s.role, s.starts_at, s.ends_at, s.notes, t.name AS team_name, t.color,
                    (SELECT json_agg(m.first_name ORDER BY m.first_name) FROM rota_assignments r2 JOIN members m ON m.id = r2.member_id WHERE r2.shift_id = s.id AND r2.member_id <> $1 AND r2.status IN ('assigned', 'confirmed')) AS serving_with
               FROM rota_assignments ra JOIN rota_shifts s ON s.id = ra.shift_id JOIN rota_teams t ON t.id = s.team_id
              WHERE ra.member_id = $1 AND s.ends_at > NOW() - INTERVAL '1 day' AND ra.status <> 'declined' ORDER BY s.starts_at LIMIT 60`,
            [me]
        );
        // Swaps other team-mates have asked for, that I could take
        const { rows: swaps } = await pool.query(
            `SELECT ra.id AS assignment_id, ra.swap_note, s.title, s.starts_at, s.ends_at, t.name AS team_name, t.color, m.first_name || ' ' || m.last_name AS requested_by
               FROM rota_assignments ra JOIN rota_shifts s ON s.id = ra.shift_id JOIN rota_teams t ON t.id = s.team_id JOIN members m ON m.id = ra.member_id
              WHERE ra.status = 'swap_requested' AND ra.member_id <> $1 AND s.starts_at > NOW()
                AND EXISTS (SELECT 1 FROM rota_team_members x WHERE x.team_id = s.team_id AND x.member_id = $1)
                AND NOT EXISTS (SELECT 1 FROM rota_assignments r3 WHERE r3.shift_id = s.id AND r3.member_id = $1)
              ORDER BY s.starts_at LIMIT 30`,
            [me]
        );
        return { shifts: rows, openSwaps: swaps };
    }

    async respond(a: Actor, assignmentId: string, body: any) {
        const me = await requireMember(a);
        const { rows } = await pool.query(
            `SELECT ra.*, s.title, s.starts_at, s.team_id, t.name AS team_name FROM rota_assignments ra JOIN rota_shifts s ON s.id = ra.shift_id JOIN rota_teams t ON t.id = s.team_id
              WHERE ra.id = $1 AND ra.church_id = $2`,
            [assignmentId, a.churchId]
        );
        const r = rows[0];
        if (!r || r.member_id !== me) throw new AppError('Shift not found', 404);
        const action = String(body.action);
        if (!['confirm', 'decline', 'swap', 'cancel_swap'].includes(action)) throw new AppError('Unknown action', 400);
        const status = action === 'confirm' || action === 'cancel_swap' ? 'confirmed' : action === 'decline' ? 'declined' : 'swap_requested';
        await pool.query(`UPDATE rota_assignments SET status = $1, swap_note = $2, responded_at = NOW() WHERE id = $3`, [status, action === 'swap' ? text(body.note, 300) : null, assignmentId]);
        if (action === 'decline' || action === 'swap') {
            const { rows: leaders } = await pool.query(`SELECT x.member_id FROM rota_team_members x WHERE x.team_id = $1 AND x.is_leader`, [r.team_id]);
            const { rows: m } = await pool.query(`SELECT first_name FROM members WHERE id = $1`, [me]);
            for (const l of leaders) {
                const uid = await userForMember(l.member_id);
                if (uid && uid !== a.id) await notifyUser(a.churchId, uid, action === 'swap' ? 'Swap requested' : 'Volunteer can’t make it', `${m[0]?.first_name} — ${r.title}, ${new Date(r.starts_at).toLocaleDateString('en-GB', { weekday: 'short', day: 'numeric', month: 'short' })}`, { actionUrl: `/rotas/${r.team_id}` });
            }
        }
        return this.my(a);
    }

    /** A team-mate takes over a shift someone asked to swap. */
    async takeSwap(a: Actor, assignmentId: string) {
        const me = await requireMember(a);
        return tx(async (c) => {
            const { rows } = await c.query(
                `SELECT ra.*, s.team_id, s.title, s.starts_at FROM rota_assignments ra JOIN rota_shifts s ON s.id = ra.shift_id WHERE ra.id = $1 AND ra.church_id = $2 FOR UPDATE`,
                [assignmentId, a.churchId]
            );
            const r = rows[0];
            if (!r || r.status !== 'swap_requested') throw new AppError('This swap has already been taken', 409);
            const { rowCount } = await c.query(`SELECT 1 FROM rota_team_members WHERE team_id = $1 AND member_id = $2`, [r.team_id, me]);
            if (!rowCount) throw new AppError('You are not on this team', 403);
            await c.query(`UPDATE rota_assignments SET member_id = $1, status = 'confirmed', swap_note = NULL, responded_at = NOW(), reminded_at = NULL WHERE id = $2`, [me, assignmentId]);
            const uid = await userForMember(r.member_id);
            const { rows: m } = await c.query(`SELECT first_name FROM members WHERE id = $1`, [me]);
            if (uid) await notifyUser(a.churchId, uid, 'Your swap was taken', `${m[0]?.first_name} will cover ${r.title}. Thank you for letting the team know.`, { actionUrl: '/rotas/my' });
            return { ok: true };
        }).then(() => this.my(a));
    }

    /** Leaders: shifts in the next N days that still need people. */
    async shortStaffed(a: Actor, days = 21) {
        const admin = await can(a, 'rotas', 'view');
        const me = await optionalMember(a);
        const { rows } = await pool.query(
            `SELECT s.id, s.title, s.role, s.starts_at, s.needed, t.id AS team_id, t.name AS team_name, t.color,
                    (SELECT COUNT(*)::int FROM rota_assignments ra WHERE ra.shift_id = s.id AND ra.status IN ('assigned', 'confirmed')) AS filled,
                    (SELECT COUNT(*)::int FROM rota_assignments ra WHERE ra.shift_id = s.id AND ra.status = 'confirmed') AS confirmed
               FROM rota_shifts s JOIN rota_teams t ON t.id = s.team_id
              WHERE s.church_id = $1 AND s.starts_at BETWEEN NOW() AND NOW() + ($2 || ' days')::interval AND t.is_active
                AND ($3::boolean OR EXISTS (SELECT 1 FROM rota_team_members x WHERE x.team_id = t.id AND x.member_id = $4 AND x.is_leader))
              ORDER BY s.starts_at`,
            [a.churchId, String(Math.max(1, Math.min(90, days))), admin, me]
        );
        return rows.filter((r) => r.filled < r.needed || r.confirmed < r.needed);
    }

    /** Reminder before each shift (team's reminder_hours, default 24h). */
    async sendReminders() {
        const { rows } = await pool.query(
            `SELECT ra.id, ra.member_id, ra.church_id, s.title, s.starts_at, t.name AS team_name FROM rota_assignments ra
               JOIN rota_shifts s ON s.id = ra.shift_id JOIN rota_teams t ON t.id = s.team_id
              WHERE ra.status IN ('assigned', 'confirmed') AND ra.reminded_at IS NULL
                AND s.starts_at > NOW() AND s.starts_at <= NOW() + (t.reminder_hours || ' hours')::interval LIMIT 500`
        );
        for (const r of rows) {
            try {
                const uid = await userForMember(r.member_id);
                if (uid) await notifyUser(r.church_id, uid, `Reminder: ${r.team_name}`, `${r.title} · ${new Date(r.starts_at).toLocaleString('en-GB', { weekday: 'long', hour: 'numeric', minute: '2-digit', timeZone: 'Africa/Lagos' })}. Thank you for serving!`, { actionUrl: '/rotas/my', type: 'rota' });
                await pool.query(`UPDATE rota_assignments SET reminded_at = NOW() WHERE id = $1`, [r.id]);
            } catch (e: any) {
                logger.warn(`rota reminder failed: ${e.message}`);
            }
        }
    }
}

export const rotas = new RotaService();
