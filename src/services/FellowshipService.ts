// src/services/FellowshipService.ts
// House fellowships (home cells): members find one near them and ask to join;
// the leader approves, schedules meetings (in person, online or both), takes
// attendance, and can go live on their own Zoom in one tap.
//
// Privacy: a host's home address is shown only to approved members, leaders and
// admins. Everyone else (and the public website) sees the area only.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor, bool, can, memberIdForUser, requiredText, text, url } from '@utils/routeHelpers';
import { mediaService, mediaUrl } from '@services/MediaService';
import { notifyUser } from '@services/Notify';
import { zoom } from '@services/ZoomService';
import { isValidTimeZone } from '@utils/timezone';

const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const PROVIDERS = ['zoom', 'google_meet', 'teams', 'youtube', 'other'];

const providerFromUrl = (u: string | null): string | null => {
    if (!u) return null;
    if (/zoom\.us\//i.test(u)) return 'zoom';
    if (/meet\.google\.com/i.test(u)) return 'google_meet';
    if (/teams\.(microsoft|live)\.com/i.test(u)) return 'teams';
    if (/youtu(\.be|be\.com)/i.test(u)) return 'youtube';
    return 'other';
};

interface Access {
    f: any;
    isAdmin: boolean;
    isLeader: boolean;
    membership: any | null;
    memberId: string | null;
}

class FellowshipService {
    private async tz(churchId: string) {
        const { rows } = await pool.query(`SELECT timezone FROM churches WHERE id = $1`, [churchId]);
        return rows[0]?.timezone && isValidTimeZone(rows[0].timezone) ? rows[0].timezone : 'Africa/Lagos';
    }

    private async access(a: Actor, fellowshipId: string): Promise<Access> {
        const { rows } = await pool.query(`SELECT * FROM house_fellowships WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [fellowshipId, a.churchId]);
        const f = rows[0];
        if (!f) throw new AppError('House fellowship not found', 404);
        const memberId = await memberIdForUser(a.id);
        const m = memberId
            ? (await pool.query(`SELECT * FROM fellowship_members WHERE fellowship_id = $1 AND member_id = $2`, [f.id, memberId])).rows[0] || null
            : null;
        const isAdmin = await can(a, 'fellowships', 'edit');
        const isLeader = f.leader_user_id === a.id || (!!memberId && f.leader_member_id === memberId) ||
            (!!m && m.status === 'approved' && ['assistant', 'host'].includes(m.role));
        return { f, isAdmin, isLeader, membership: m, memberId };
    }

    private requireManage(x: Access) {
        if (!x.isAdmin && !x.isLeader) throw new AppError('Only the fellowship leader or the church office can do this', 403);
    }

    private shape(f: any, x: { canSeeAddress: boolean; membership?: any; isLeader?: boolean; isAdmin?: boolean }) {
        return {
            id: f.id,
            name: f.name,
            description: f.description,
            area: f.area,
            city: f.city,
            address: x.canSeeAddress ? f.address : null,
            latitude: x.canSeeAddress ? f.latitude : null,
            longitude: x.canSeeAddress ? f.longitude : null,
            meeting_day: f.meeting_day,
            meeting_day_label: f.meeting_day !== null && f.meeting_day !== undefined ? DAYS[f.meeting_day] : null,
            meeting_time: f.meeting_time ? String(f.meeting_time).slice(0, 5) : null,
            meeting_frequency: f.meeting_frequency,
            capacity: f.capacity,
            photo_url: mediaUrl(f.photo_media_id),
            photo_media_id: f.photo_media_id,
            join_mode: f.join_mode,
            default_meeting_link: x.canSeeAddress ? f.default_meeting_link : null,
            status: f.status,
            leader: f.leader_first_name ? { name: `${f.leader_first_name} ${f.leader_last_name || ''}`.trim(), phone: x.canSeeAddress ? f.leader_phone : null, member_id: f.leader_member_id, user_id: f.leader_user_id } : null,
            assistant: f.assistant_first_name ? { name: `${f.assistant_first_name} ${f.assistant_last_name || ''}`.trim(), member_id: f.assistant_member_id } : null,
            member_count: Number(f.member_count || 0),
            pending_count: x.isLeader || x.isAdmin ? Number(f.pending_count || 0) : undefined,
            next_meeting: f.next_meeting_at ? { id: f.next_meeting_id, scheduled_at: f.next_meeting_at, mode: f.next_meeting_mode, status: f.next_meeting_status, title: f.next_meeting_title } : null,
            my_status: x.membership?.status || null,
            my_role: x.membership?.role || null,
            is_leader: !!x.isLeader,
            can_manage: !!(x.isLeader || x.isAdmin),
        };
    }

    private baseSelect = `
        SELECT f.*, lm.first_name AS leader_first_name, lm.last_name AS leader_last_name, lm.phone AS leader_phone,
               am.first_name AS assistant_first_name, am.last_name AS assistant_last_name,
               (SELECT COUNT(*) FROM fellowship_members x WHERE x.fellowship_id = f.id AND x.status = 'approved') AS member_count,
               (SELECT COUNT(*) FROM fellowship_members x WHERE x.fellowship_id = f.id AND x.status = 'pending') AS pending_count,
               nm.id AS next_meeting_id, nm.scheduled_at AS next_meeting_at, nm.mode AS next_meeting_mode, nm.status AS next_meeting_status, nm.title AS next_meeting_title
          FROM house_fellowships f
          LEFT JOIN members lm ON lm.id = f.leader_member_id
          LEFT JOIN members am ON am.id = f.assistant_member_id
          LEFT JOIN LATERAL (
              SELECT id, scheduled_at, mode, status, title FROM fellowship_meetings mm
               WHERE mm.fellowship_id = f.id AND mm.status IN ('scheduled','live') AND mm.scheduled_at > NOW() - (mm.duration_minutes || ' minutes')::interval
               ORDER BY mm.status = 'live' DESC, mm.scheduled_at ASC LIMIT 1) nm ON true`;

    async list(a: Actor, q?: string) {
        const memberId = await memberIdForUser(a.id);
        const isAdmin = await can(a, 'fellowships', 'edit');
        const params: any[] = [a.churchId];
        let where = `f.church_id = $1 AND f.deleted_at IS NULL`;
        if (!isAdmin) where += ` AND f.status = 'active'`;
        if (q) {
            params.push(`%${q.toLowerCase()}%`);
            where += ` AND (LOWER(f.name) LIKE $${params.length} OR LOWER(COALESCE(f.area,'')) LIKE $${params.length} OR LOWER(COALESCE(f.city,'')) LIKE $${params.length})`;
        }
        const { rows } = await pool.query(`${this.baseSelect} WHERE ${where} ORDER BY f.name LIMIT 500`, params);
        const mine = memberId
            ? (await pool.query(`SELECT fellowship_id, status, role FROM fellowship_members WHERE member_id = $1`, [memberId])).rows
            : [];
        const byF = new Map(mine.map((m) => [m.fellowship_id, m]));
        return rows.map((f) => {
            const m = byF.get(f.id);
            const isLeader = f.leader_user_id === a.id || (!!memberId && f.leader_member_id === memberId) || (!!m && m.status === 'approved' && ['assistant', 'host'].includes(m.role));
            return this.shape(f, { canSeeAddress: isAdmin || isLeader || m?.status === 'approved', membership: m, isLeader, isAdmin });
        });
    }

    async get(a: Actor, id: string) {
        const x = await this.access(a, id);
        const { rows } = await pool.query(`${this.baseSelect} WHERE f.id = $1`, [id]);
        const approved = x.membership?.status === 'approved';
        const out: any = this.shape(rows[0], { canSeeAddress: x.isAdmin || x.isLeader || approved, membership: x.membership, isLeader: x.isLeader, isAdmin: x.isAdmin });
        if (x.isAdmin || x.isLeader || approved) {
            out.members = (await pool.query(
                `SELECT fm.id, fm.member_id, fm.role, fm.status, fm.joined_at, fm.message, fm.created_at, m.first_name, m.last_name,
                        ${x.isAdmin || x.isLeader ? 'm.phone, m.email,' : ''} m.profile_image_url
                   FROM fellowship_members fm JOIN members m ON m.id = fm.member_id
                  WHERE fm.fellowship_id = $1 AND fm.status ${x.isAdmin || x.isLeader ? "IN ('approved','pending')" : "= 'approved'"}
                  ORDER BY fm.status = 'pending' DESC, fm.role <> 'member' DESC, m.first_name`,
                [id]
            )).rows;
            out.meetings = await this.meetings(a, id, x);
        }
        if (x.isAdmin || x.isLeader) out.stats = await this.stats(id);
        out.zoom = x.isLeader || x.isAdmin ? await zoom.status(a.id) : undefined;
        return out;
    }

    private async clean(a: Actor, input: any, existing?: any) {
        const pick = <T>(k: string, fn: (v: any) => T, d: T): T => (input[k] !== undefined ? fn(input[k]) : d);
        const day = pick('meetingDay', (v) => (v === null || v === '' ? null : Math.floor(Number(v))), existing?.meeting_day ?? null);
        if (day !== null && !(day >= 0 && day <= 6)) throw new AppError('Choose a meeting day', 400);
        const time = pick('meetingTime', (v) => (v ? String(v).slice(0, 5) : null), existing?.meeting_time ? String(existing.meeting_time).slice(0, 5) : null);
        if (time && !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new AppError('Meeting time must look like 18:30', 400);
        const memberOf = async (v: any) => {
            if (!v) return null;
            const r = await pool.query(`SELECT id FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [v, a.churchId]);
            if (!r.rowCount) throw new AppError('Choose a member of this church', 400);
            return String(v);
        };
        const leaderMemberId = input.leaderMemberId !== undefined ? await memberOf(input.leaderMemberId) : existing?.leader_member_id ?? null;
        const assistantMemberId = input.assistantMemberId !== undefined ? await memberOf(input.assistantMemberId) : existing?.assistant_member_id ?? null;
        const photo = input.photoMediaId !== undefined ? (input.photoMediaId ? (await mediaService.assertOwned([input.photoMediaId], a.churchId, 1, ['image']))[0] : null) : existing?.photo_media_id ?? null;
        const lat = pick('latitude', (v) => (v === null || v === '' ? null : Number(v)), existing?.latitude ?? null);
        const lng = pick('longitude', (v) => (v === null || v === '' ? null : Number(v)), existing?.longitude ?? null);
        if (lat !== null && !(lat >= -90 && lat <= 90)) throw new AppError('Latitude is not valid', 400);
        if (lng !== null && !(lng >= -180 && lng <= 180)) throw new AppError('Longitude is not valid', 400);
        return {
            name: pick('name', (v) => requiredText(v, 120, 'Name'), existing?.name),
            description: pick('description', (v) => text(v, 2000), existing?.description ?? null),
            address: pick('address', (v) => text(v, 255), existing?.address ?? null),
            area: pick('area', (v) => text(v, 120), existing?.area ?? null),
            city: pick('city', (v) => text(v, 80), existing?.city ?? null),
            lat, lng, day, time,
            frequency: pick('meetingFrequency', (v) => (['weekly', 'biweekly', 'monthly'].includes(v) ? v : 'weekly'), existing?.meeting_frequency ?? 'weekly'),
            capacity: pick('capacity', (v) => (v === null || v === '' ? null : Math.max(1, Math.min(1000, Math.floor(Number(v)) || 1))), existing?.capacity ?? null),
            joinMode: pick('joinMode', (v) => (['approval', 'open', 'closed'].includes(v) ? v : 'approval'), existing?.join_mode ?? 'approval'),
            link: pick('defaultMeetingLink', (v) => url(v, 500), existing?.default_meeting_link ?? null),
            status: pick('status', (v) => (v === 'inactive' ? 'inactive' : 'active'), existing?.status ?? 'active'),
            leaderMemberId, assistantMemberId, photo,
        };
    }

    private async leaderUser(memberId: string | null): Promise<string | null> {
        if (!memberId) return null;
        const { rows } = await pool.query(`SELECT COALESCE(m.user_id, (SELECT id FROM users WHERE member_id = m.id AND deleted_at IS NULL LIMIT 1)) AS uid FROM members m WHERE m.id = $1`, [memberId]);
        return rows[0]?.uid || null;
    }

    async create(a: Actor, input: any) {
        if (!(await can(a, 'fellowships', 'create'))) throw new AppError('Only the church office can create house fellowships', 403);
        const c = await this.clean(a, input);
        const leaderUserId = await this.leaderUser(c.leaderMemberId);
        const { rows } = await pool.query(
            `INSERT INTO house_fellowships (church_id, name, description, leader_member_id, leader_user_id, assistant_member_id, address, area, city, latitude, longitude,
                                            meeting_day, meeting_time, meeting_frequency, capacity, photo_media_id, join_mode, default_meeting_link, status, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20) RETURNING id`,
            [a.churchId, c.name, c.description, c.leaderMemberId, leaderUserId, c.assistantMemberId, c.address, c.area, c.city, c.lat, c.lng,
                c.day, c.time, c.frequency, c.capacity, c.photo, c.joinMode, c.link, c.status, a.id]
        );
        const id = rows[0].id;
        await this.ensureLeadersAreMembers(a.churchId, id, c.leaderMemberId, c.assistantMemberId, a.id);
        if (leaderUserId) await notifyUser(a.churchId, leaderUserId, 'You lead a house fellowship', `You are the leader of ${c.name}. Approve members, schedule meetings and take attendance from the app.`, { actionUrl: `/fellowships/${id}` });
        return this.get(a, id);
    }

    private async ensureLeadersAreMembers(churchId: string, fellowshipId: string, leader: string | null, assistant: string | null, by: string) {
        for (const [memberId, role] of [[leader, 'host'], [assistant, 'assistant']] as Array<[string | null, string]>) {
            if (!memberId) continue;
            await pool.query(
                `INSERT INTO fellowship_members (fellowship_id, church_id, member_id, user_id, role, status, decided_by, decided_at, joined_at)
                 VALUES ($1,$2,$3,(SELECT COALESCE(m.user_id,(SELECT id FROM users WHERE member_id = m.id LIMIT 1)) FROM members m WHERE m.id = $3),$4,'approved',$5,NOW(),NOW())
                 ON CONFLICT (fellowship_id, member_id) DO UPDATE SET role = $4, status = 'approved', joined_at = COALESCE(fellowship_members.joined_at, NOW())`,
                [fellowshipId, churchId, memberId, role, by]
            );
        }
    }

    async update(a: Actor, id: string, input: any) {
        const x = await this.access(a, id);
        this.requireManage(x);
        if (!x.isAdmin && (input.leaderMemberId !== undefined || input.status !== undefined)) {
            delete input.leaderMemberId;
            delete input.status;
        }
        const c = await this.clean(a, input, x.f);
        const leaderUserId = c.leaderMemberId !== x.f.leader_member_id ? await this.leaderUser(c.leaderMemberId) : x.f.leader_user_id;
        await pool.query(
            `UPDATE house_fellowships SET name=$2, description=$3, leader_member_id=$4, leader_user_id=$5, assistant_member_id=$6, address=$7, area=$8, city=$9,
                    latitude=$10, longitude=$11, meeting_day=$12, meeting_time=$13, meeting_frequency=$14, capacity=$15, photo_media_id=$16, join_mode=$17,
                    default_meeting_link=$18, status=$19, updated_at=NOW() WHERE id=$1`,
            [id, c.name, c.description, c.leaderMemberId, leaderUserId, c.assistantMemberId, c.address, c.area, c.city, c.lat, c.lng, c.day, c.time, c.frequency,
                c.capacity, c.photo, c.joinMode, c.link, c.status]
        );
        await this.ensureLeadersAreMembers(a.churchId, id, c.leaderMemberId, c.assistantMemberId, a.id);
        if (leaderUserId && leaderUserId !== x.f.leader_user_id) {
            await notifyUser(a.churchId, leaderUserId, 'You lead a house fellowship', `You are now the leader of ${c.name}.`, { actionUrl: `/fellowships/${id}` });
        }
        return this.get(a, id);
    }

    async remove(a: Actor, id: string) {
        if (!(await can(a, 'fellowships', 'delete'))) throw new AppError('Only the church office can delete house fellowships', 403);
        const r = await pool.query(`UPDATE house_fellowships SET deleted_at = NOW(), status = 'inactive' WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [id, a.churchId]);
        if (!r.rowCount) throw new AppError('House fellowship not found', 404);
        return { deleted: true };
    }

    // ---- Membership -------------------------------------------------------
    async join(a: Actor, id: string, message?: string) {
        const x = await this.access(a, id);
        if (!x.memberId) throw new AppError('Your login is not linked to a member record yet — ask the church office', 400);
        if (x.f.status !== 'active' || x.f.join_mode === 'closed') throw new AppError('This fellowship is not taking new members right now', 400);
        if (x.membership?.status === 'approved') throw new AppError('You are already a member', 400);
        if (x.membership?.status === 'pending') throw new AppError('Your request is waiting for the leader', 400);
        if (x.f.capacity) {
            const n = (await pool.query(`SELECT COUNT(*)::int AS n FROM fellowship_members WHERE fellowship_id = $1 AND status = 'approved'`, [id])).rows[0].n;
            if (n >= x.f.capacity) throw new AppError('This fellowship is full — try another one nearby', 400);
        }
        const status = x.f.join_mode === 'open' ? 'approved' : 'pending';
        await pool.query(
            `INSERT INTO fellowship_members (fellowship_id, church_id, member_id, user_id, status, message, joined_at)
             VALUES ($1,$2,$3,$4,$5::varchar,$6, CASE WHEN $5::varchar = 'approved' THEN NOW() ELSE NULL END)
             ON CONFLICT (fellowship_id, member_id) DO UPDATE SET status = $5::varchar, message = $6, user_id = $4, decided_by = NULL, decided_at = NULL,
                    joined_at = CASE WHEN $5::varchar = 'approved' THEN NOW() ELSE NULL END, created_at = NOW()`,
            [id, a.churchId, x.memberId, a.id, status, text(message, 300)]
        );
        const me = (await pool.query(`SELECT first_name, last_name FROM members WHERE id = $1`, [x.memberId])).rows[0];
        const leaders = await this.leaderUserIds(id, x.f);
        for (const uid of leaders) {
            await notifyUser(a.churchId, uid, status === 'pending' ? `Request to join ${x.f.name}` : `New member in ${x.f.name}`,
                `${me?.first_name || 'A member'} ${me?.last_name || ''} ${status === 'pending' ? 'wants to join.' : 'joined.'}`, { actionUrl: `/fellowships/${id}?tab=members` });
        }
        return { status };
    }

    private async leaderUserIds(id: string, f: any): Promise<string[]> {
        const { rows } = await pool.query(
            `SELECT DISTINCT user_id FROM fellowship_members WHERE fellowship_id = $1 AND status = 'approved' AND role IN ('host','assistant') AND user_id IS NOT NULL`,
            [id]
        );
        const ids = new Set<string>(rows.map((r) => r.user_id));
        if (f.leader_user_id) ids.add(f.leader_user_id);
        return Array.from(ids);
    }

    async leave(a: Actor, id: string) {
        const x = await this.access(a, id);
        if (!x.membership || !['approved', 'pending'].includes(x.membership.status)) throw new AppError('You are not in this fellowship', 400);
        await pool.query(`UPDATE fellowship_members SET status = 'left', decided_at = NOW() WHERE id = $1`, [x.membership.id]);
        return { left: true };
    }

    async decide(a: Actor, id: string, rowId: string, decision: 'approve' | 'reject') {
        const x = await this.access(a, id);
        this.requireManage(x);
        const { rows } = await pool.query(
            `UPDATE fellowship_members SET status = $3::varchar, decided_by = $4, decided_at = NOW(), joined_at = CASE WHEN $3::varchar = 'approved' THEN NOW() ELSE joined_at END
              WHERE id = $1 AND fellowship_id = $2 AND status = 'pending' RETURNING user_id`,
            [rowId, id, decision === 'approve' ? 'approved' : 'rejected', a.id]
        );
        if (!rows[0]) throw new AppError('Request not found or already handled', 404);
        if (rows[0].user_id) {
            await notifyUser(a.churchId, rows[0].user_id, decision === 'approve' ? `Welcome to ${x.f.name}` : `About ${x.f.name}`,
                decision === 'approve' ? `Your request was approved. You can now see meeting details and join online meetings.` : `The leader could not add you to this fellowship. Try another one near you.`,
                { actionUrl: `/fellowships/${id}` });
        }
        return { ok: true };
    }

    async addMembers(a: Actor, id: string, memberIds: string[]) {
        const x = await this.access(a, id);
        this.requireManage(x);
        let added = 0;
        for (const mid of memberIds.slice(0, 200)) {
            const ok = await pool.query(`SELECT 1 FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [mid, a.churchId]);
            if (!ok.rowCount) continue;
            await pool.query(
                `INSERT INTO fellowship_members (fellowship_id, church_id, member_id, user_id, status, decided_by, decided_at, joined_at)
                 VALUES ($1,$2,$3,(SELECT COALESCE(m.user_id,(SELECT id FROM users WHERE member_id = m.id LIMIT 1)) FROM members m WHERE m.id = $3),'approved',$4,NOW(),NOW())
                 ON CONFLICT (fellowship_id, member_id) DO UPDATE SET status = 'approved', decided_by = $4, decided_at = NOW(), joined_at = COALESCE(fellowship_members.joined_at, NOW())`,
                [id, a.churchId, mid, a.id]
            );
            added++;
        }
        return { added };
    }

    async setMemberRole(a: Actor, id: string, memberId: string, role: string) {
        const x = await this.access(a, id);
        this.requireManage(x);
        if (!['member', 'assistant', 'host'].includes(role)) throw new AppError('Role must be member, assistant or host', 400);
        const r = await pool.query(`UPDATE fellowship_members SET role = $3 WHERE fellowship_id = $1 AND member_id = $2 AND status = 'approved'`, [id, memberId, role]);
        if (!r.rowCount) throw new AppError('Member not found in this fellowship', 404);
        return { ok: true };
    }

    async removeMember(a: Actor, id: string, memberId: string) {
        const x = await this.access(a, id);
        this.requireManage(x);
        if (memberId === x.f.leader_member_id) throw new AppError('Change the leader first', 400);
        await pool.query(`UPDATE fellowship_members SET status = 'left', decided_by = $3, decided_at = NOW() WHERE fellowship_id = $1 AND member_id = $2`, [id, memberId, a.id]);
        return { removed: true };
    }

    // ---- Meetings ---------------------------------------------------------
    private async meetings(a: Actor, id: string, x: Access) {
        const { rows } = await pool.query(
            `SELECT mt.*, (SELECT status FROM fellowship_attendance fa WHERE fa.meeting_id = mt.id AND fa.member_id = $2) AS my_attendance
               FROM fellowship_meetings mt WHERE mt.fellowship_id = $1
              ORDER BY CASE WHEN mt.status IN ('scheduled','live') AND mt.scheduled_at > NOW() - INTERVAL '6 hours' THEN 0 ELSE 1 END,
                       CASE WHEN mt.status IN ('scheduled','live') THEN mt.scheduled_at END ASC, mt.scheduled_at DESC
              LIMIT 60`,
            [id, x.memberId]
        );
        return rows.map((m) => this.shapeMeeting(m, x));
    }

    private shapeMeeting(m: any, x: { isLeader: boolean; isAdmin: boolean }) {
        const start = new Date(m.scheduled_at).getTime();
        const now = Date.now();
        const joinable = m.join_url && ['scheduled', 'live'].includes(m.status) && now >= start - 30 * 60_000 && now <= start + (m.duration_minutes + 90) * 60_000;
        return {
            id: m.id, fellowship_id: m.fellowship_id, title: m.title, topic: m.topic, scheduled_at: m.scheduled_at, duration_minutes: m.duration_minutes,
            mode: m.mode, location: m.location, provider: m.provider, join_url: m.join_url, passcode: m.passcode, is_zoom: !!m.zoom_meeting_id,
            status: m.status, notes: m.notes, attendance_count: m.attendance_count, my_attendance: m.my_attendance || null,
            joinable: !!joinable || m.status === 'live',
            can_start: (x.isLeader || x.isAdmin) && ['scheduled', 'live'].includes(m.status),
        };
    }

    async createMeeting(a: Actor, id: string, input: any) {
        const x = await this.access(a, id);
        this.requireManage(x);
        const tz = await this.tz(a.churchId);
        const when = new Date(String(input.scheduledAt || ''));
        if (Number.isNaN(when.getTime())) throw new AppError('Choose the date and time', 400);
        if (when.getTime() < Date.now() - 6 * 3600_000) throw new AppError('That time is in the past', 400);
        const mode = ['physical', 'online', 'hybrid'].includes(input.mode) ? input.mode : 'physical';
        const duration = Math.min(600, Math.max(15, Math.floor(Number(input.durationMinutes) || 60)));
        const title = text(input.title, 150) || `${x.f.name} meeting`;
        let joinUrl = url(input.joinUrl, 1000);
        let provider: string | null = PROVIDERS.includes(input.provider) ? input.provider : providerFromUrl(joinUrl);
        let zoomId: string | null = null;
        let passcode = text(input.passcode, 40);
        if (mode !== 'physical' && bool(input.createZoom)) {
            const z = await zoom.createMeeting(a.id, { topic: `${x.f.name}: ${title}`, startTime: when, durationMinutes: duration, timezone: tz, agenda: text(input.topic, 500) });
            joinUrl = z.join_url;
            zoomId = z.id;
            passcode = z.password || null;
            provider = 'zoom';
        } else if (mode !== 'physical' && !joinUrl && x.f.default_meeting_link) {
            joinUrl = x.f.default_meeting_link;
            provider = providerFromUrl(joinUrl);
        }
        if (mode !== 'physical' && !joinUrl) throw new AppError('Add a meeting link or create a Zoom meeting', 400);
        const { rows } = await pool.query(
            `INSERT INTO fellowship_meetings (fellowship_id, church_id, title, topic, scheduled_at, duration_minutes, mode, location, provider, join_url, passcode,
                                              zoom_meeting_id, host_user_id, notes, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING *`,
            [id, a.churchId, title, text(input.topic, 300), when, duration, mode, mode === 'online' ? null : text(input.location, 255) || x.f.address,
                mode === 'physical' ? null : provider, mode === 'physical' ? null : joinUrl, mode === 'physical' ? null : passcode, zoomId, zoomId ? a.id : null, text(input.notes, 2000), a.id]
        );
        if (bool(input.notifyMembers, true)) {
            await this.notifyMembers(a.churchId, id, `${x.f.name}: ${title}`, `${when.toLocaleString('en-GB', { timeZone: tz, weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })}${mode !== 'physical' ? ' — online link in the app' : ''}`, `/fellowships/${id}`, a.id);
        }
        return this.shapeMeeting(rows[0], x);
    }

    /** One tap: create a Zoom meeting for right now, mark it live, tell everyone, return the host link. */
    async goLive(a: Actor, id: string, input: any) {
        const x = await this.access(a, id);
        this.requireManage(x);
        const tz = await this.tz(a.churchId);
        const title = text(input?.title, 150) || `${x.f.name} — live now`;
        const z = await zoom.createMeeting(a.id, { topic: title, durationMinutes: Math.min(600, Math.max(15, Number(input?.durationMinutes) || 90)), timezone: tz, instant: true });
        const { rows } = await pool.query(
            `INSERT INTO fellowship_meetings (fellowship_id, church_id, title, scheduled_at, duration_minutes, mode, provider, join_url, passcode, zoom_meeting_id, host_user_id, status, created_by)
             VALUES ($1,$2,$3,NOW(),$4,'online','zoom',$5,$6,$7,$8,'live',$8) RETURNING *`,
            [id, a.churchId, title, Math.min(600, Math.max(15, Number(input?.durationMinutes) || 90)), z.join_url, z.password || null, z.id, a.id]
        );
        const startUrl = await zoom.startUrl(a.id, z.id);
        await this.notifyMembers(a.churchId, id, `${x.f.name} is live now`, 'Tap to join the meeting.', `/fellowships/${id}?join=${rows[0].id}`, a.id);
        return { meeting: this.shapeMeeting(rows[0], x), startUrl };
    }

    private async meetingAccess(a: Actor, meetingId: string) {
        const { rows } = await pool.query(`SELECT * FROM fellowship_meetings WHERE id = $1 AND church_id = $2`, [meetingId, a.churchId]);
        const m = rows[0];
        if (!m) throw new AppError('Meeting not found', 404);
        const x = await this.access(a, m.fellowship_id);
        return { m, x };
    }

    async updateMeeting(a: Actor, meetingId: string, input: any) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        if (!['scheduled', 'live'].includes(m.status)) throw new AppError('This meeting has finished', 400);
        const when = input.scheduledAt ? new Date(String(input.scheduledAt)) : new Date(m.scheduled_at);
        if (Number.isNaN(when.getTime())) throw new AppError('Choose the date and time', 400);
        const duration = input.durationMinutes ? Math.min(600, Math.max(15, Math.floor(Number(input.durationMinutes)))) : m.duration_minutes;
        const title = input.title !== undefined ? text(input.title, 150) || m.title : m.title;
        const joinUrl = m.zoom_meeting_id ? m.join_url : input.joinUrl !== undefined ? url(input.joinUrl, 1000) : m.join_url;
        if (m.zoom_meeting_id && m.host_user_id === a.id && (input.scheduledAt || input.durationMinutes || input.title)) {
            await zoom.updateMeeting(a.id, m.zoom_meeting_id, { topic: `${x.f.name}: ${title}`, startTime: when, durationMinutes: duration, timezone: await this.tz(a.churchId) });
        }
        const { rows } = await pool.query(
            `UPDATE fellowship_meetings SET title=$2, topic=$3, scheduled_at=$4, duration_minutes=$5, location=$6, join_url=$7, provider=$8, notes=$9, reminder_sent_at = CASE WHEN scheduled_at <> $4 THEN NULL ELSE reminder_sent_at END, updated_at=NOW()
              WHERE id=$1 RETURNING *`,
            [m.id, title, input.topic !== undefined ? text(input.topic, 300) : m.topic, when, duration, input.location !== undefined ? text(input.location, 255) : m.location,
                joinUrl, m.zoom_meeting_id ? 'zoom' : providerFromUrl(joinUrl) || m.provider, input.notes !== undefined ? text(input.notes, 2000) : m.notes]
        );
        return this.shapeMeeting(rows[0], x);
    }

    async cancelMeeting(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        if (m.zoom_meeting_id && m.host_user_id === a.id) await zoom.deleteMeeting(a.id, m.zoom_meeting_id).catch((e) => logger.warn(`Zoom delete failed: ${e.message}`));
        await pool.query(`UPDATE fellowship_meetings SET status = 'cancelled', updated_at = NOW() WHERE id = $1`, [m.id]);
        if (['scheduled', 'live'].includes(m.status)) await this.notifyMembers(a.churchId, m.fellowship_id, `${x.f.name}: meeting cancelled`, `"${m.title}" on ${new Date(m.scheduled_at).toDateString()} is cancelled.`, `/fellowships/${m.fellowship_id}`, a.id);
        return { cancelled: true };
    }

    /** Leader starts the meeting. For their own Zoom meeting, returns a fresh host link. */
    async startMeeting(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        if (!['scheduled', 'live'].includes(m.status)) throw new AppError('This meeting has finished', 400);
        let startUrl: string | null = null;
        if (m.zoom_meeting_id) {
            if (m.host_user_id !== a.id) {
                startUrl = m.join_url; // someone else's Zoom: join as a participant
            } else {
                startUrl = await zoom.startUrl(a.id, m.zoom_meeting_id);
            }
        } else {
            startUrl = m.join_url;
        }
        if (m.status !== 'live') {
            await pool.query(`UPDATE fellowship_meetings SET status = 'live', updated_at = NOW() WHERE id = $1`, [m.id]);
            if (m.mode !== 'physical') await this.notifyMembers(a.churchId, m.fellowship_id, `${x.f.name} is live now`, `"${m.title}" has started — tap to join.`, `/fellowships/${m.fellowship_id}?join=${m.id}`, a.id);
        }
        return { startUrl };
    }

    async endMeeting(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        await pool.query(`UPDATE fellowship_meetings SET status = 'ended', updated_at = NOW() WHERE id = $1 AND status IN ('scheduled','live')`, [m.id]);
        return { ended: true };
    }

    /** Member taps "Join": we mark them present (online) and return the link. */
    async joinMeeting(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        const approved = x.membership?.status === 'approved';
        if (!approved && !x.isLeader && !x.isAdmin) throw new AppError('Join the fellowship first to attend its meetings', 403);
        if (!m.join_url) throw new AppError('This meeting is in person only', 400);
        if (m.status === 'cancelled') throw new AppError('This meeting was cancelled', 400);
        const start = new Date(m.scheduled_at).getTime();
        const inWindow = m.status === 'live' || (Date.now() >= start - 30 * 60_000 && Date.now() <= start + (m.duration_minutes + 90) * 60_000);
        if (inWindow && x.memberId) {
            await pool.query(
                `INSERT INTO fellowship_attendance (meeting_id, fellowship_id, church_id, member_id, status, method, marked_by)
                 VALUES ($1,$2,$3,$4,'present','online',$5) ON CONFLICT (meeting_id, member_id) WHERE member_id IS NOT NULL DO NOTHING`,
                [m.id, m.fellowship_id, a.churchId, x.memberId, a.id]
            );
            await this.refreshCount(m.id);
        }
        return { joinUrl: m.join_url, passcode: m.passcode, attendanceRecorded: inWindow && !!x.memberId };
    }

    async selfCheckIn(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        if (x.membership?.status !== 'approved' || !x.memberId) throw new AppError('Join the fellowship first', 403);
        const start = new Date(m.scheduled_at).getTime();
        if (Date.now() < start - 60 * 60_000 || Date.now() > start + (m.duration_minutes + 180) * 60_000) throw new AppError('Check-in opens an hour before the meeting', 400);
        await pool.query(
            `INSERT INTO fellowship_attendance (meeting_id, fellowship_id, church_id, member_id, status, method, marked_by)
             VALUES ($1,$2,$3,$4,'present','self',$5) ON CONFLICT (meeting_id, member_id) WHERE member_id IS NOT NULL DO UPDATE SET status = 'present'`,
            [m.id, m.fellowship_id, a.churchId, x.memberId, a.id]
        );
        await this.refreshCount(m.id);
        return { checkedIn: true };
    }

    async attendance(a: Actor, meetingId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        const { rows } = await pool.query(
            `SELECT fm.member_id, m.first_name, m.last_name, m.phone, fm.role, fa.status, fa.method, fa.checked_in_at
               FROM fellowship_members fm JOIN members m ON m.id = fm.member_id
               LEFT JOIN fellowship_attendance fa ON fa.meeting_id = $1 AND fa.member_id = fm.member_id
              WHERE fm.fellowship_id = $2 AND fm.status = 'approved' ORDER BY m.first_name, m.last_name`,
            [m.id, m.fellowship_id]
        );
        const guests = await pool.query(`SELECT id, guest_name, guest_phone, checked_in_at FROM fellowship_attendance WHERE meeting_id = $1 AND member_id IS NULL ORDER BY checked_in_at`, [m.id]);
        return { meeting: this.shapeMeeting(m, x), roster: rows, guests: guests.rows };
    }

    async saveAttendance(a: Actor, meetingId: string, input: any) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        const entries = Array.isArray(input?.entries) ? input.entries.slice(0, 500) : [];
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            for (const e of entries) {
                if (!/^[0-9a-f-]{36}$/i.test(String(e.memberId))) continue;
                const status = ['present', 'absent', 'excused'].includes(e.status) ? e.status : null;
                if (!status) {
                    await client.query(`DELETE FROM fellowship_attendance WHERE meeting_id = $1 AND member_id = $2`, [m.id, e.memberId]);
                    continue;
                }
                await client.query(
                    `INSERT INTO fellowship_attendance (meeting_id, fellowship_id, church_id, member_id, status, method, marked_by)
                     SELECT $1,$2,$3,$4,$5,'leader',$6 WHERE EXISTS (SELECT 1 FROM fellowship_members WHERE fellowship_id = $2 AND member_id = $4)
                     ON CONFLICT (meeting_id, member_id) WHERE member_id IS NOT NULL DO UPDATE SET status = $5, marked_by = $6`,
                    [m.id, m.fellowship_id, a.churchId, e.memberId, status, a.id]
                );
            }
            for (const g of (Array.isArray(input?.guests) ? input.guests : []).slice(0, 100)) {
                const name = text(g.name, 120);
                if (!name) continue;
                await client.query(
                    `INSERT INTO fellowship_attendance (meeting_id, fellowship_id, church_id, guest_name, guest_phone, status, method, marked_by) VALUES ($1,$2,$3,$4,$5,'present','leader',$6)`,
                    [m.id, m.fellowship_id, a.churchId, name, text(g.phone, 30), a.id]
                );
            }
            if (m.status === 'scheduled' && new Date(m.scheduled_at).getTime() < Date.now()) {
                await client.query(`UPDATE fellowship_meetings SET status = 'ended' WHERE id = $1`, [m.id]);
            }
            await client.query('COMMIT');
        } catch (e) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw e;
        } finally {
            client.release();
        }
        await this.refreshCount(m.id);
        return this.attendance(a, meetingId);
    }

    async removeGuest(a: Actor, meetingId: string, rowId: string) {
        const { m, x } = await this.meetingAccess(a, meetingId);
        this.requireManage(x);
        await pool.query(`DELETE FROM fellowship_attendance WHERE id = $1 AND meeting_id = $2 AND member_id IS NULL`, [rowId, m.id]);
        await this.refreshCount(m.id);
        return { removed: true };
    }

    private async refreshCount(meetingId: string) {
        await pool.query(
            `UPDATE fellowship_meetings SET attendance_count = (SELECT COUNT(*) FROM fellowship_attendance WHERE meeting_id = $1 AND status = 'present') WHERE id = $1`,
            [meetingId]
        );
    }

    async stats(id: string) {
        const { rows } = await pool.query(
            `SELECT id, title, scheduled_at, attendance_count, mode FROM fellowship_meetings
              WHERE fellowship_id = $1 AND status IN ('ended','live','scheduled') AND scheduled_at < NOW() ORDER BY scheduled_at DESC LIMIT 12`,
            [id]
        );
        const members = (await pool.query(`SELECT COUNT(*)::int AS n FROM fellowship_members WHERE fellowship_id = $1 AND status = 'approved'`, [id])).rows[0].n;
        const avg = rows.length ? Math.round(rows.reduce((s, r) => s + Number(r.attendance_count), 0) / rows.length) : 0;
        const regulars = await pool.query(
            `SELECT m.first_name || ' ' || m.last_name AS name, COUNT(*)::int AS times FROM fellowship_attendance fa JOIN members m ON m.id = fa.member_id
              WHERE fa.fellowship_id = $1 AND fa.status = 'present' AND fa.checked_in_at > NOW() - INTERVAL '90 days'
              GROUP BY 1 ORDER BY 2 DESC LIMIT 5`,
            [id]
        );
        const missing = await pool.query(
            `SELECT m.id, m.first_name || ' ' || m.last_name AS name, m.phone FROM fellowship_members fm JOIN members m ON m.id = fm.member_id
              WHERE fm.fellowship_id = $1 AND fm.status = 'approved'
                AND NOT EXISTS (SELECT 1 FROM fellowship_attendance fa JOIN fellowship_meetings mt ON mt.id = fa.meeting_id
                                 WHERE fa.member_id = fm.member_id AND fa.fellowship_id = $1 AND fa.status = 'present' AND mt.scheduled_at > NOW() - INTERVAL '30 days')
                AND fm.joined_at < NOW() - INTERVAL '30 days' LIMIT 20`,
            [id]
        );
        return { members, average_attendance: avg, attendance_rate: members ? Math.round((avg / members) * 100) : 0, recent: rows.reverse(), regulars: regulars.rows, missing_30_days: missing.rows };
    }

    /** Upcoming and live meetings across my fellowships (dashboard "Join now" card). */
    async myUpcoming(a: Actor) {
        const memberId = await memberIdForUser(a.id);
        if (!memberId) return [];
        const { rows } = await pool.query(
            `SELECT mt.*, f.name AS fellowship_name FROM fellowship_meetings mt JOIN house_fellowships f ON f.id = mt.fellowship_id
              WHERE mt.church_id = $1 AND mt.status IN ('scheduled','live') AND mt.scheduled_at > NOW() - (mt.duration_minutes + 60 || ' minutes')::interval
                AND mt.scheduled_at < NOW() + INTERVAL '14 days'
                AND (EXISTS (SELECT 1 FROM fellowship_members fm WHERE fm.fellowship_id = f.id AND fm.member_id = $2 AND fm.status = 'approved') OR f.leader_user_id = $3)
              ORDER BY mt.status = 'live' DESC, mt.scheduled_at LIMIT 20`,
            [a.churchId, memberId, a.id]
        );
        return rows.map((m) => ({ ...this.shapeMeeting(m, { isLeader: false, isAdmin: false }), fellowship_name: m.fellowship_name }));
    }

    async overview(a: Actor) {
        if (!(await can(a, 'fellowships', 'view'))) throw new AppError('Not allowed', 403);
        const { rows } = await pool.query(
            `SELECT
                (SELECT COUNT(*)::int FROM house_fellowships WHERE church_id = $1 AND deleted_at IS NULL AND status = 'active') AS fellowships,
                (SELECT COUNT(DISTINCT member_id)::int FROM fellowship_members WHERE church_id = $1 AND status = 'approved') AS members_in_fellowships,
                (SELECT COUNT(*)::int FROM members WHERE church_id = $1 AND deleted_at IS NULL) AS total_members,
                (SELECT COUNT(*)::int FROM fellowship_members WHERE church_id = $1 AND status = 'pending') AS pending_requests,
                (SELECT COUNT(*)::int FROM fellowship_meetings WHERE church_id = $1 AND scheduled_at > NOW() - INTERVAL '7 days' AND scheduled_at < NOW()) AS meetings_last_7_days,
                (SELECT COALESCE(SUM(attendance_count),0)::int FROM fellowship_meetings WHERE church_id = $1 AND scheduled_at > NOW() - INTERVAL '7 days' AND scheduled_at < NOW()) AS attendance_last_7_days`,
            [a.churchId]
        );
        return rows[0];
    }

    /** Public list for the website: no addresses, no leader phone numbers. */
    async publicList(churchId: string) {
        const { rows } = await pool.query(`${this.baseSelect} WHERE f.church_id = $1 AND f.deleted_at IS NULL AND f.status = 'active' ORDER BY f.name`, [churchId]);
        return rows.map((f) => {
            const s = this.shape(f, { canSeeAddress: false });
            delete (s as any).pending_count;
            delete (s as any).photo_media_id;
            if (s.leader) s.leader = { name: s.leader.name } as any;
            return s;
        });
    }

    private async notifyMembers(churchId: string, fellowshipId: string, title: string, message: string, actionUrl: string, exceptUserId?: string) {
        const { rows } = await pool.query(
            `SELECT DISTINCT COALESCE(fm.user_id, m.user_id) AS uid FROM fellowship_members fm JOIN members m ON m.id = fm.member_id
              WHERE fm.fellowship_id = $1 AND fm.status = 'approved'`,
            [fellowshipId]
        );
        for (const r of rows) {
            if (r.uid && r.uid !== exceptUserId) await notifyUser(churchId, r.uid, title, message, { actionUrl, type: 'fellowship' });
        }
    }

    /** Job: remind members an hour before each meeting. */
    async sendReminders(): Promise<number> {
        const { rows } = await pool.query(
            `UPDATE fellowship_meetings mt SET reminder_sent_at = NOW() FROM house_fellowships f
              WHERE f.id = mt.fellowship_id AND mt.status = 'scheduled' AND mt.reminder_sent_at IS NULL
                AND mt.scheduled_at BETWEEN NOW() AND NOW() + INTERVAL '60 minutes'
              RETURNING mt.id, mt.church_id, mt.fellowship_id, mt.title, mt.mode, f.name`
        );
        for (const m of rows) {
            await this.notifyMembers(m.church_id, m.fellowship_id, `${m.name} starts within the hour`, `"${m.title}"${m.mode !== 'physical' ? ' — the join link is ready in the app' : ''}.`, `/fellowships/${m.fellowship_id}?join=${m.id}`);
        }
        // Close meetings nobody ended
        await pool.query(`UPDATE fellowship_meetings SET status = 'ended' WHERE status IN ('scheduled','live') AND scheduled_at + ((duration_minutes + 240) || ' minutes')::interval < NOW()`);
        return rows.length;
    }
}

export const fellowships = new FellowshipService();
