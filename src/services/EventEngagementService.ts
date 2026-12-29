// src/services/EventEngagementService.ts
// • Absence notices: members (signed-in or via a public link) say they can't
//   attend and why; the notice is routed to admin / pastor / their group leaders
//   / the event organiser.
// • Event updates: post an update about an event and deliver it to selected
//   people (all members, registrants, past attendees, workers, groups or
//   specific members) via in-app, email, SMS and/or WhatsApp.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { messaging, MessageChannel, htmlToPlain, smsPages, fillTemplate } from '@services/MessagingService';
import { sanitizeEmailHtml } from '@services/EmailProvider';
import { getChurch, getLeadersForMembers, getUsersByRoles, uniqueContacts, Contact } from '@services/PeopleDirectory';
import { getBalances } from '@services/UnitLedger';

export const ABSENCE_REASONS = [
    { key: 'travel', label: 'Travelling' },
    { key: 'illness', label: 'Unwell' },
    { key: 'work', label: 'Work commitment' },
    { key: 'family', label: 'Family matter' },
    { key: 'bereavement', label: 'Bereavement' },
    { key: 'transport', label: 'Transport / distance' },
    { key: 'exams', label: 'School / exams' },
    { key: 'another_branch', label: 'Attending another branch' },
    { key: 'other', label: 'Other' },
];

export type Audience =
    | { type: 'all_members' }
    | { type: 'registered' }
    | { type: 'past_attendees'; withinDays?: number }
    | { type: 'workers' }
    | { type: 'groups'; groupIds: string[] }
    | { type: 'members'; memberIds: string[] }
    | { type: 'staff'; roles?: string[] };

interface Recipient {
    memberId?: string | null;
    userId?: string | null;
    name: string;
    firstName: string;
    email?: string | null;
    phone?: string | null;
    smsOk: boolean;
    emailOk: boolean;
    waOk: boolean;
}

export class EventEngagementService {
    async getEvent(churchId: string | null, eventId: string) {
        const { rows } = await pool.query(
            `SELECT e.id, e.church_id, e.name, e.description, e.start_date, e.start_time, e.location, e.created_by, e.group_id,
                    c.name AS church_name,
                    (SELECT ei.id FROM event_instances ei WHERE ei.event_id = e.id AND ei.instance_date >= CURRENT_DATE
                       AND COALESCE(ei.status, '') <> 'cancelled' ORDER BY ei.instance_date LIMIT 1) AS next_instance_id,
                    (SELECT ei.instance_date FROM event_instances ei WHERE ei.event_id = e.id AND ei.instance_date >= CURRENT_DATE
                       AND COALESCE(ei.status, '') <> 'cancelled' ORDER BY ei.instance_date LIMIT 1) AS next_date
             FROM events e JOIN churches c ON c.id = e.church_id
             WHERE e.id = $1 AND e.deleted_at IS NULL AND ($2::uuid IS NULL OR e.church_id = $2)`,
            [eventId, churchId]
        );
        if (!rows[0]) throw new AppError('Event not found', 404);
        return rows[0];
    }

    async publicEventInfo(eventId: string) {
        const e = await this.getEvent(null, eventId);
        return {
            id: e.id, name: e.name, churchName: e.church_name, location: e.location,
            nextDate: e.next_date || e.start_date, startTime: e.start_time, reasons: ABSENCE_REASONS,
        };
    }

    // ------------------------------------------------------------------
    // Absence notices
    // ------------------------------------------------------------------
    async submitAbsence(
        eventId: string,
        input: { name?: string; phone?: string; email?: string; reasonCategory: string; reason?: string; instanceId?: string; memberId?: string },
        opts: { churchId?: string; userId?: string } = {}
    ) {
        const event = await this.getEvent(opts.churchId || null, eventId);
        const churchId = event.church_id;
        const category = ABSENCE_REASONS.some((r) => r.key === input.reasonCategory) ? input.reasonCategory : 'other';
        const reason = (input.reason || '').toString().slice(0, 1000).trim();

        // Resolve the member: explicit (staff on behalf), signed-in user, or phone/email match
        let memberId: string | null = input.memberId || null;
        if (!memberId && opts.userId) {
            const { rows } = await pool.query(
                `SELECT COALESCE(u.member_id, m.id) AS id FROM users u LEFT JOIN members m ON m.church_id = u.church_id AND LOWER(m.email) = LOWER(u.email) AND m.deleted_at IS NULL
                 WHERE u.id = $1 LIMIT 1`, [opts.userId]);
            memberId = rows[0]?.id || null;
        }
        if (!memberId && (input.phone || input.email)) {
            const digits = (input.phone || '').replace(/\D/g, '').slice(-10);
            const { rows } = await pool.query(
                `SELECT id FROM members WHERE church_id = $1 AND deleted_at IS NULL
                   AND ((LENGTH($2) >= 10 AND RIGHT(REGEXP_REPLACE(COALESCE(phone, ''), '\\D', '', 'g'), 10) = $2)
                     OR ($3 <> '' AND LOWER(email) = LOWER($3)))
                 LIMIT 1`,
                [churchId, digits, (input.email || '').trim()]
            );
            memberId = rows[0]?.id || null;
        }

        let person = { name: (input.name || '').slice(0, 200), phone: input.phone || null, email: input.email || null };
        if (memberId) {
            const { rows } = await pool.query(`SELECT first_name, last_name, phone, email FROM members WHERE id = $1`, [memberId]);
            if (rows[0]) person = { name: `${rows[0].first_name} ${rows[0].last_name}`.trim(), phone: rows[0].phone, email: rows[0].email };
        }
        if (!person.name) throw new AppError('Please tell us your name', 400);

        const { rows } = await pool.query(
            `INSERT INTO event_absence_notices (church_id, event_id, event_instance_id, member_id, person_name, person_phone, person_email, reason_category, reason)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [churchId, eventId, input.instanceId || event.next_instance_id || null, memberId, person.name, person.phone, person.email, category, reason || null]
        );
        const notice = rows[0];
        this.routeAbsence(churchId, event, notice).catch((e) => logger.error('Absence routing failed', e));
        return { id: notice.id, routedTo: 'admin, pastor and your group leader', memberMatched: !!memberId };
    }

    private async routeAbsence(churchId: string, event: any, notice: any) {
        const label = ABSENCE_REASONS.find((r) => r.key === notice.reason_category)?.label || 'Other';
        const subject = `${notice.person_name} can't attend ${event.name}`;
        const html = `<p><strong>${escapeHtml(notice.person_name)}</strong> has let us know they cannot attend <strong>${escapeHtml(event.name)}</strong>${event.next_date ? ` on ${new Date(event.next_date).toDateString()}` : ''}.</p>
            <p><strong>Reason:</strong> ${escapeHtml(label)}${notice.reason ? ` — “${escapeHtml(notice.reason)}”` : ''}</p>
            ${notice.reason_category === 'illness' || notice.reason_category === 'bereavement' ? '<p>💙 This may need a pastoral call or visit.</p>' : ''}
            <p>Acknowledge it in Events → Absence notices.</p>`;

        const targets: Contact[] = [...(await getUsersByRoles(churchId, ['admin', 'pastor']))];
        if (event.created_by) {
            const { rows } = await pool.query(`SELECT id, first_name, last_name, email FROM users WHERE id = $1`, [event.created_by]);
            if (rows[0]) targets.push({ userId: rows[0].id, name: `${rows[0].first_name} ${rows[0].last_name}`, email: rows[0].email });
        }
        if (notice.member_id) targets.push(...(await getLeadersForMembers(churchId, [notice.member_id])));
        for (const t of uniqueContacts(targets)) {
            const channels: MessageChannel[] = t.userId ? ['in_app', 'email'] : ['email'];
            await messaging.multiChannel(churchId, { name: t.name, email: t.email, userId: t.userId }, channels,
                { subject, html, text: `${subject}. Reason: ${label}${notice.reason ? ` — ${notice.reason}` : ''}` },
                { reference: `absence-${notice.id}`, churchName: event.church_name, actionUrl: '/events/absences', type: 'event_absence' });
        }
    }

    async listAbsences(churchId: string, filters: { eventId?: string; status?: string; days?: number }) {
        const { rows } = await pool.query(
            `SELECT n.*, e.name AS event_name, u.first_name AS ack_first, u.last_name AS ack_last,
                    (SELECT STRING_AGG(DISTINCT g.name, ', ') FROM group_members gm JOIN groups g ON g.id = gm.group_id
                     WHERE gm.member_id = n.member_id AND g.deleted_at IS NULL) AS groups
             FROM event_absence_notices n
             JOIN events e ON e.id = n.event_id
             LEFT JOIN users u ON u.id = n.acknowledged_by
             WHERE n.church_id = $1 AND ($2::uuid IS NULL OR n.event_id = $2) AND ($3::text IS NULL OR n.status = $3)
               AND n.created_at > NOW() - ($4 || ' days')::interval
             ORDER BY n.created_at DESC LIMIT 500`,
            [churchId, filters.eventId || null, filters.status || null, String(Math.min(Math.max(Number(filters.days) || 90, 1), 730))]
        );
        const { rows: summary } = await pool.query(
            `SELECT reason_category, COUNT(*)::int AS count FROM event_absence_notices
             WHERE church_id = $1 AND created_at > NOW() - INTERVAL '90 days' GROUP BY reason_category ORDER BY count DESC`,
            [churchId]
        );
        return { notices: rows, reasons: summary.map((s) => ({ ...s, label: ABSENCE_REASONS.find((r) => r.key === s.reason_category)?.label || s.reason_category })) };
    }

    async updateAbsence(churchId: string, id: string, data: { status?: string; responseNote?: string; notifyMember?: boolean }, user: any) {
        if (data.status && !['new', 'acknowledged', 'followed_up', 'closed'].includes(data.status)) throw new AppError('Invalid status', 400);
        const { rows } = await pool.query(
            `UPDATE event_absence_notices SET status = COALESCE($3, status), response_note = COALESCE($4, response_note),
                    acknowledged_by = COALESCE(acknowledged_by, $5), acknowledged_at = COALESCE(acknowledged_at, NOW()), updated_at = NOW()
             WHERE id = $1 AND church_id = $2 RETURNING *`,
            [id, churchId, data.status || null, data.responseNote?.slice(0, 1000) || null, user.id]
        );
        if (!rows[0]) throw new AppError('Notice not found', 404);
        if (data.notifyMember && data.responseNote && rows[0].person_email) {
            const church = await getChurch(churchId);
            await messaging.sendEmail(churchId, rows[0].person_email, 'Thank you for letting us know', `<p>Dear ${escapeHtml(rows[0].person_name.split(' ')[0])},</p><p>${escapeHtml(data.responseNote)}</p>`, { reference: `absence-reply-${id}`, churchName: church.name });
        }
        return rows[0];
    }

    // ------------------------------------------------------------------
    // Event updates broadcast
    // ------------------------------------------------------------------
    async resolveAudience(churchId: string, eventId: string, audience: Audience): Promise<Recipient[]> {
        const memberCols = `m.id AS member_id, m.first_name, m.last_name, m.email, m.phone,
             COALESCE(m.sms_opt_in, true) AS sms_ok, COALESCE(m.email_opt_in, true) AS email_ok, COALESCE(m.whatsapp_opt_in, true) AS wa_ok,
             (SELECT u.id FROM users u WHERE u.church_id = m.church_id AND (u.member_id = m.id OR LOWER(u.email) = LOWER(m.email)) LIMIT 1) AS user_id`;
        const base = `FROM members m WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.status, 'active') = 'active' AND m.anonymized_at IS NULL`;
        let rows: any[] = [];
        switch (audience?.type) {
            case 'registered':
                rows = (await pool.query(
                    `SELECT DISTINCT ON (COALESCE(m.id::text, r.guest_email, r.guest_phone))
                        m.id AS member_id, COALESCE(m.first_name, SPLIT_PART(r.guest_name, ' ', 1)) AS first_name,
                        COALESCE(m.last_name, '') AS last_name, COALESCE(m.email, r.guest_email) AS email, COALESCE(m.phone, r.guest_phone) AS phone,
                        COALESCE(m.sms_opt_in, true) AS sms_ok, COALESCE(m.email_opt_in, true) AS email_ok, COALESCE(m.whatsapp_opt_in, true) AS wa_ok, NULL::uuid AS user_id
                     FROM event_registrations r LEFT JOIN members m ON m.id = r.member_id
                     WHERE r.event_id = $2 AND COALESCE(r.status, 'confirmed') <> 'cancelled'`, [churchId, eventId])).rows;
                break;
            case 'past_attendees':
                rows = (await pool.query(
                    `SELECT ${memberCols} ${base} AND EXISTS (
                        SELECT 1 FROM attendance a JOIN event_instances ei ON ei.id = a.event_instance_id
                        WHERE a.member_id = m.id AND ei.event_id = $2 AND a.checkin_time > NOW() - ($3 || ' days')::interval)`,
                    [churchId, eventId, String(Math.min((audience as any).withinDays || 90, 730))])).rows;
                break;
            case 'workers':
                rows = (await pool.query(
                    `SELECT ${memberCols} ${base} AND (COALESCE(m.is_worker, false) OR EXISTS (
                        SELECT 1 FROM group_members gm JOIN groups g ON g.id = gm.group_id LEFT JOIN group_types gt ON gt.id = g.group_type_id
                        WHERE gm.member_id = m.id AND g.deleted_at IS NULL AND gt.name ILIKE ANY (ARRAY['%department%', '%unit%', '%worker%', '%workforce%'])))`,
                    [churchId])).rows;
                break;
            case 'groups':
                rows = (await pool.query(
                    `SELECT ${memberCols} ${base} AND EXISTS (SELECT 1 FROM group_members gm WHERE gm.member_id = m.id AND gm.group_id = ANY($2::uuid[]))`,
                    [churchId, (audience as any).groupIds || []])).rows;
                break;
            case 'members':
                rows = (await pool.query(`SELECT ${memberCols} ${base} AND m.id = ANY($2::uuid[])`, [churchId, (audience as any).memberIds || []])).rows;
                break;
            case 'staff': {
                const staff = await getUsersByRoles(churchId, (audience as any).roles?.length ? (audience as any).roles : ['admin', 'pastor', 'staff']);
                return staff.map((s) => ({ userId: s.userId, name: s.name, firstName: s.name.split(' ')[0], email: s.email, phone: s.phone, smsOk: true, emailOk: true, waOk: true }));
            }
            case 'all_members':
            default:
                rows = (await pool.query(`SELECT ${memberCols} ${base}`, [churchId])).rows;
        }
        const seen = new Set<string>();
        return rows
            .map((r) => ({
                memberId: r.member_id, userId: r.user_id, name: `${r.first_name || ''} ${r.last_name || ''}`.trim(), firstName: r.first_name || '',
                email: r.email, phone: r.phone, smsOk: r.sms_ok, emailOk: r.email_ok, waOk: r.wa_ok,
            }))
            .filter((r) => {
                const k = r.memberId || r.email || r.phone || r.name;
                if (!k || seen.has(k)) return false;
                seen.add(k);
                return true;
            });
    }

    async previewUpdate(churchId: string, eventId: string, audience: Audience, channels: MessageChannel[], bodyHtml: string) {
        const recipients = await this.resolveAudience(churchId, eventId, audience);
        const text = htmlToPlain(bodyHtml || '');
        const pages = smsPages(text || ' ');
        const counts = {
            recipients: recipients.length,
            in_app: recipients.filter((r) => r.userId).length,
            email: recipients.filter((r) => r.email && r.emailOk).length,
            sms: recipients.filter((r) => r.phone && r.smsOk).length,
            whatsapp: recipients.filter((r) => r.phone && r.waOk).length,
        };
        const balances = await getBalances(churchId);
        const unitsNeeded = {
            sms: channels.includes('sms') ? counts.sms * pages : 0,
            whatsapp: channels.includes('whatsapp') ? counts.whatsapp : 0,
        };
        return { counts, smsPagesPerMessage: pages, unitsNeeded, balances, sufficient: unitsNeeded.sms <= balances.sms && unitsNeeded.whatsapp <= balances.whatsapp };
    }

    async postUpdate(churchId: string, eventId: string, input: { title: string; bodyHtml: string; channels: MessageChannel[]; audience: Audience }, user: any) {
        const event = await this.getEvent(churchId, eventId);
        const title = (input.title || '').trim().slice(0, 250);
        if (!title) throw new AppError('Title is required', 400);
        const bodyHtml = sanitizeEmailHtml(input.bodyHtml || '');
        if (!htmlToPlain(bodyHtml)) throw new AppError('Message body is required', 400);
        const channels = (input.channels || ['in_app']).filter((c) => ['in_app', 'email', 'sms', 'whatsapp'].includes(c)) as MessageChannel[];
        if (!channels.length) throw new AppError('Choose at least one channel', 400);

        const preview = await this.previewUpdate(churchId, eventId, input.audience, channels, bodyHtml);
        if (!preview.sufficient) {
            throw new AppError(`Not enough units: needs ${preview.unitsNeeded.sms} SMS / ${preview.unitsNeeded.whatsapp} WhatsApp units, you have ${preview.balances.sms} / ${preview.balances.whatsapp}. Buy units or choose fewer channels.`, 402);
        }
        const authorName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email;
        const { rows } = await pool.query(
            `INSERT INTO event_updates (church_id, event_id, title, body_html, body_text, channels, audience, recipients_count, status, created_by, created_by_name)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'sending',$9,$10) RETURNING *`,
            [churchId, eventId, title, bodyHtml, htmlToPlain(bodyHtml), channels, JSON.stringify(input.audience || { type: 'all_members' }), preview.counts.recipients, user.id, authorName]
        );
        const update = rows[0];
        // Deliver in the background so large audiences don't time out the request
        this.deliver(churchId, event, update, input.audience, channels, user.id).catch((e) => logger.error('Event update delivery failed', e));
        return { ...update, preview };
    }

    private async deliver(churchId: string, event: any, update: any, audience: Audience, channels: MessageChannel[], userId: string) {
        const recipients = await this.resolveAudience(churchId, event.id, audience);
        const delivery: Record<string, { sent: number; failed: number; skipped: number }> = {};
        for (const c of channels) delivery[c] = { sent: 0, failed: 0, skipped: 0 };
        let lastError = '';
        for (const r of recipients) {
            const allowed = channels.filter((c) => (c === 'sms' ? r.smsOk : c === 'email' ? r.emailOk : c === 'whatsapp' ? r.waOk : true));
            for (const c of channels) if (!allowed.includes(c)) delivery[c].skipped++;
            const html = fillTemplate(update.body_html, { first_name: r.firstName, name: r.name, event_name: event.name, church_name: event.church_name });
            const results = await messaging.multiChannel(churchId, { name: r.name, email: r.email, phone: r.phone, userId: r.userId, memberId: r.memberId || undefined }, allowed,
                { subject: `${event.name}: ${update.title}`, html: `<h3 style="margin-top:0">${escapeHtml(update.title)}</h3>${html}`, text: `${event.name} — ${update.title}: ${htmlToPlain(html)}` },
                { reference: `evupd-${update.id}-${r.memberId || r.userId || r.email}`, churchName: event.church_name, userId, actionUrl: '/events', type: 'event_updated' });
            for (const c of allowed) {
                const res = results.find((x) => x.channel === c);
                if (!res) delivery[c].skipped++;
                else if (res.success) delivery[c].sent++;
                else {
                    delivery[c].failed++;
                    lastError = res.error || lastError;
                }
            }
        }
        await pool.query(`UPDATE event_updates SET delivery = $2, status = $3 WHERE id = $1`,
            [update.id, JSON.stringify({ ...delivery, lastError: lastError || undefined }), Object.values(delivery).some((d) => d.sent > 0) || recipients.length === 0 ? 'sent' : 'failed']);
    }

    async listUpdates(churchId: string, eventId?: string) {
        const { rows } = await pool.query(
            `SELECT u.*, e.name AS event_name FROM event_updates u JOIN events e ON e.id = u.event_id
             WHERE u.church_id = $1 AND ($2::uuid IS NULL OR u.event_id = $2) ORDER BY u.created_at DESC LIMIT 200`,
            [churchId, eventId || null]
        );
        return rows;
    }
}

function escapeHtml(s: string) {
    return String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

export const eventEngagement = new EventEngagementService();
