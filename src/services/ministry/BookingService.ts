// src/services/ministry/BookingService.ts
// Room and equipment booking: the hall, the projector, the church bus. Every
// booking is checked for clashes (including a set-up/clean-up buffer); bookings
// can need approval; visiting groups are charged by the hour or day, and members
// can get a discount.
import { PoolClient } from 'pg';
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, can, money, requireCan, requiredText, text, url } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { isoTime, logAction, oneOf, reference, tx, usersWith } from './common';

class BookingService {
    async resources(a: Actor, all = false) {
        const manager = await can(a, 'bookings', 'edit');
        const { rows } = await pool.query(`SELECT * FROM bookable_resources WHERE church_id = $1 AND ($2::boolean OR is_active) ORDER BY kind, name`, [a.churchId, all && manager]);
        return { resources: rows, canManage: manager };
    }

    async saveResource(a: Actor, body: any, id?: string) {
        await requireCan(a, 'bookings', id ? 'edit' : 'create');
        const vals = [requiredText(body.name, 120, 'Name'), oneOf(body.kind, ['room', 'equipment', 'vehicle', 'other'] as const, 'Kind', 'room'), text(body.description, 500),
            body.capacity ? Math.max(1, Number(body.capacity) || 1) : null, body.photoUrl?.startsWith?.('/api/v1/media/') ? body.photoUrl.slice(0, 200) : url(body.photoUrl, 1000),
            money(Math.max(0, Number(body.hourlyRate) || 0)), money(Math.max(0, Number(body.dailyRate) || 0)), Math.max(0, Math.min(100, Number(body.memberRatePercent) || 0)),
            body.requiresApproval !== false, Math.max(0, Math.min(240, Number(body.bufferMinutes) || 0)), body.isActive !== false];
        if (id) {
            const { rows } = await pool.query(
                `UPDATE bookable_resources SET name=$1, kind=$2, description=$3, capacity=$4, photo_url=$5, hourly_rate=$6, daily_rate=$7, member_rate_percent=$8, requires_approval=$9, buffer_minutes=$10, is_active=$11
                  WHERE id=$12 AND church_id=$13 RETURNING *`, [...vals, id, a.churchId]);
            if (!rows[0]) throw new AppError('Not found', 404);
            return rows[0];
        }
        const { rows } = await pool.query(
            `INSERT INTO bookable_resources (name, kind, description, capacity, photo_url, hourly_rate, daily_rate, member_rate_percent, requires_approval, buffer_minutes, is_active, church_id)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`, [...vals, a.churchId]);
        return rows[0];
    }

    /** Price: whichever is cheaper of hourly or daily rates; members get their discount. */
    quote(r: any, start: Date, end: Date, external: boolean) {
        const hours = (end.getTime() - start.getTime()) / 3600000;
        const byHour = Number(r.hourly_rate) * Math.ceil(hours * 2) / 2;
        const byDay = Number(r.daily_rate) * Math.ceil(hours / 24);
        let price = [byHour, byDay].filter((x) => x > 0).sort((x, y) => x - y)[0] || 0;
        if (!external && r.member_rate_percent) price = price * (r.member_rate_percent / 100);
        if (!external && !r.member_rate_percent) price = 0;
        return { hours: Math.round(hours * 10) / 10, amount: money(price) };
    }

    private async clashes(db: PoolClient | typeof pool, resourceId: string, start: Date, end: Date, buffer: number, exceptId?: string) {
        const { rows } = await db.query(
            `SELECT id, title, starts_at, ends_at, status FROM resource_bookings
              WHERE resource_id = $1 AND status IN ('pending', 'approved') AND ($4::uuid IS NULL OR id <> $4)
                AND starts_at < $3::timestamptz + ($5 || ' minutes')::interval AND ends_at > $2::timestamptz - ($5 || ' minutes')::interval
              ORDER BY starts_at`,
            [resourceId, start, end, exceptId || null, String(buffer)]
        );
        return rows;
    }

    async availability(a: Actor, resourceId: string, from: string, to: string) {
        const start = isoTime(from, 'From');
        const end = isoTime(to, 'To');
        const { rows } = await pool.query(
            `SELECT b.id, b.title, b.starts_at, b.ends_at, b.status, (b.booked_by = $4) AS mine FROM resource_bookings b
              WHERE b.resource_id = $1 AND b.church_id = $5 AND b.status IN ('pending', 'approved') AND b.starts_at < $3 AND b.ends_at > $2 ORDER BY b.starts_at`,
            [resourceId, start, end, a.id, a.churchId]
        );
        return rows;
    }

    async check(a: Actor, body: any) {
        const { rows } = await pool.query(`SELECT * FROM bookable_resources WHERE id = $1 AND church_id = $2`, [body.resourceId, a.churchId]);
        const r = rows[0];
        if (!r) throw new AppError('Not found', 404);
        const start = isoTime(body.startsAt, 'Start');
        const end = isoTime(body.endsAt, 'End');
        if (end <= start) throw new AppError('The booking must end after it starts', 400);
        return { clashes: await this.clashes(pool, r.id, start, end, r.buffer_minutes), quote: this.quote(r, start, end, body.isExternal === true) };
    }

    async book(a: Actor, body: any) {
        const external = body.isExternal === true;
        if (external) await requireCan(a, 'bookings', 'create');
        const start = isoTime(body.startsAt, 'Start');
        const end = isoTime(body.endsAt, 'End');
        if (end <= start) throw new AppError('The booking must end after it starts', 400);
        if (start.getTime() < Date.now() - 3600000) throw new AppError('That time has already passed', 400);
        if (end.getTime() - start.getTime() > 14 * 86400000) throw new AppError('Bookings can be at most 14 days long', 400);
        const out = await tx(async (c) => {
            const { rows } = await c.query(`SELECT * FROM bookable_resources WHERE id = $1 AND church_id = $2 AND is_active FOR UPDATE`, [body.resourceId, a.churchId]);
            const r = rows[0];
            if (!r) throw new AppError('This room or item is not available for booking', 404);
            const clash = await this.clashes(c, r.id, start, end, r.buffer_minutes);
            if (clash.length) {
                const first = clash[0];
                throw new AppError(`${r.name} is already booked: "${first.title}" ${new Date(first.starts_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })} – ${new Date(first.ends_at).toLocaleTimeString('en-GB', { timeStyle: 'short', timeZone: 'Africa/Lagos' })}${r.buffer_minutes ? ` (plus ${r.buffer_minutes} min set-up time)` : ''}`, 409);
            }
            const manager = await can(a, 'bookings', 'approve');
            const status = !r.requires_approval || (manager && body.autoApprove !== false) ? 'approved' : 'pending';
            const charge = body.chargeAmount !== undefined && manager ? money(Math.max(0, Number(body.chargeAmount) || 0)) : this.quote(r, start, end, external).amount;
            const { rows: b } = await c.query(
                `INSERT INTO resource_bookings (church_id, resource_id, reference, title, starts_at, ends_at, booked_by, group_id, is_external, organisation, contact_name, contact_phone, contact_email, attendees, notes, status, charge_amount, decided_by, decided_at)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19) RETURNING *`,
                [a.churchId, r.id, reference('BKG'), requiredText(body.title, 200, 'What is it for'), start, end, a.id, body.groupId || null, external, text(body.organisation, 150), text(body.contactName, 150),
                 text(body.contactPhone, 40), text(body.contactEmail, 200), body.attendees ? Math.max(1, Number(body.attendees) || 1) : null, text(body.notes, 1000), status, charge,
                 status === 'approved' ? a.id : null, status === 'approved' ? new Date() : null]
            );
            return { booking: b[0], resource: r };
        });
        if (out.booking.status === 'pending') {
            for (const uid of await usersWith(a.churchId, 'bookings', 'approve', 10)) {
                await notifyUser(a.churchId, uid, 'Booking request', `${out.resource.name}: ${out.booking.title} · ${new Date(out.booking.starts_at).toLocaleString('en-GB', { dateStyle: 'medium', timeStyle: 'short', timeZone: 'Africa/Lagos' })}`, { actionUrl: '/bookings?tab=requests', type: 'booking' });
            }
        }
        await logAction(a, 'create', 'booking', out.booking.id, `Booked ${out.resource.name}: ${out.booking.title}`);
        return out.booking;
    }

    async list(a: Actor, q: { from?: string; to?: string; status?: string; mine?: boolean; resourceId?: string }) {
        const manager = await can(a, 'bookings', 'view');
        const from = q.from ? isoTime(q.from) : new Date(Date.now() - 86400000);
        const to = q.to ? isoTime(q.to) : new Date(Date.now() + 60 * 86400000);
        const { rows } = await pool.query(
            `SELECT b.*, r.name AS resource_name, r.kind AS resource_kind, g.name AS group_name, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS booked_by_name, (b.booked_by = $2) AS mine
               FROM resource_bookings b JOIN bookable_resources r ON r.id = b.resource_id LEFT JOIN groups g ON g.id = b.group_id LEFT JOIN users u ON u.id = b.booked_by
              WHERE b.church_id = $1 AND b.starts_at < $4 AND b.ends_at > $3
                AND ($5::boolean OR b.booked_by = $2 OR b.status = 'approved')
                AND ($6::boolean = false OR b.booked_by = $2)
                AND ($7::text IS NULL OR b.status = $7) AND ($8::uuid IS NULL OR b.resource_id = $8)
              ORDER BY b.starts_at LIMIT 500`,
            [a.churchId, a.id, from, to, manager, !!q.mine, q.status || null, q.resourceId || null]
        );
        // Non-managers see other people's bookings only as "Booked"
        return {
            bookings: rows.map((b) => (manager || b.mine ? b : { id: b.id, resource_id: b.resource_id, resource_name: b.resource_name, starts_at: b.starts_at, ends_at: b.ends_at, status: b.status, title: 'Booked', mine: false })),
            canApprove: await can(a, 'bookings', 'approve'), canManage: await can(a, 'bookings', 'edit'),
        };
    }

    async decide(a: Actor, id: string, body: any) {
        await requireCan(a, 'bookings', 'approve');
        const approve = body.decision === 'approve';
        const out = await tx(async (c) => {
            const { rows } = await c.query(`SELECT b.*, r.name AS resource_name, r.buffer_minutes FROM resource_bookings b JOIN bookable_resources r ON r.id = b.resource_id WHERE b.id = $1 AND b.church_id = $2 FOR UPDATE`, [id, a.churchId]);
            const b = rows[0];
            if (!b) throw new AppError('Booking not found', 404);
            if (b.status !== 'pending') throw new AppError('This booking has already been decided', 409);
            if (approve) {
                const clash = (await this.clashes(c, b.resource_id, new Date(b.starts_at), new Date(b.ends_at), b.buffer_minutes, b.id)).filter((x) => x.status === 'approved');
                if (clash.length) throw new AppError(`It now clashes with "${clash[0].title}"`, 409);
            }
            const charge = body.chargeAmount !== undefined ? money(Math.max(0, Number(body.chargeAmount) || 0)) : b.charge_amount;
            await c.query(`UPDATE resource_bookings SET status = $1, decided_by = $2, decided_at = NOW(), decision_note = $3, charge_amount = $4 WHERE id = $5`, [approve ? 'approved' : 'rejected', a.id, text(body.note, 500), charge, id]);
            return { ...b, charge_amount: charge };
        });
        if (out.booked_by) await notifyUser(a.churchId, out.booked_by, approve ? 'Booking confirmed' : 'Booking not approved', `${out.resource_name}: ${out.title}${Number(out.charge_amount) ? ` · Charge ${Number(out.charge_amount).toLocaleString()}` : ''}${body.note ? ` — ${String(body.note).slice(0, 120)}` : ''}`, { actionUrl: '/bookings?tab=mine' });
        await logAction(a, approve ? 'approve' : 'reject', 'booking', id, `${approve ? 'Approved' : 'Rejected'} booking ${out.reference}`);
        return { ok: true };
    }

    async cancel(a: Actor, id: string) {
        const { rows } = await pool.query(`SELECT * FROM resource_bookings WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
        if (!rows[0] || (rows[0].booked_by !== a.id && !(await can(a, 'bookings', 'edit')))) throw new AppError('Booking not found', 404);
        await pool.query(`UPDATE resource_bookings SET status = 'cancelled' WHERE id = $1`, [id]);
        await logAction(a, 'update', 'booking', id, `Cancelled booking ${rows[0].reference}`);
        return { ok: true };
    }

    async markPaid(a: Actor, id: string, body: any) {
        await requireCan(a, 'bookings', 'edit');
        const { rowCount } = await pool.query(`UPDATE resource_bookings SET is_paid = true, paid_at = NOW(), payment_reference = $1 WHERE id = $2 AND church_id = $3`, [text(body.reference, 120), id, a.churchId]);
        if (!rowCount) throw new AppError('Booking not found', 404);
        await logAction(a, 'update', 'booking', id, 'Booking marked as paid', undefined, 'financial');
        return { ok: true };
    }
}

export const bookings = new BookingService();
