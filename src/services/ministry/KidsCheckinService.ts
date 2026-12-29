// src/services/ministry/KidsCheckinService.ts
// Children's check-in. A parent (or an usher on a kiosk tablet) checks children in;
// each check-in batch gets one security code printed on every child's label and on
// the parent's tag. A child can only be checked out with the matching code.
// Allergy and medical notes are shown to the teachers in the room.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, requireCan, requiredText, text } from '@utils/routeHelpers';
import { esc } from '@services/Notify';
import { logAction, tx } from './common';
import crypto from 'crypto';

const CODE_ABC = 'ACDEFHJKLMNPRTUVWXY3479';
const newCode = () => Array.from(crypto.randomBytes(4), (b) => CODE_ABC[b % CODE_ABC.length]).join('');

const ageOf = (dob: string | null) => {
    if (!dob) return null;
    const d = new Date(dob);
    const now = new Date();
    let a = now.getFullYear() - d.getFullYear();
    if (now < new Date(now.getFullYear(), d.getMonth(), d.getDate())) a--;
    return a;
};

class KidsCheckinService {
    // ---- Rooms ---------------------------------------------------------------------------
    async rooms(a: Actor) {
        const { rows } = await pool.query(
            `SELECT r.*, (SELECT COUNT(*)::int FROM kids_checkins k WHERE k.room_id = r.id AND k.status = 'in') AS checked_in
               FROM kids_rooms r WHERE r.church_id = $1 ORDER BY r.is_active DESC, r.sort_order, r.min_age NULLS LAST, r.name`,
            [a.churchId]
        );
        return rows;
    }

    async saveRoom(a: Actor, body: any, id?: string) {
        await requireCan(a, 'kids_checkin', id ? 'edit' : 'create');
        const vals = [
            requiredText(body.name, 100, 'Room name'),
            body.minAge === '' || body.minAge == null ? null : Math.max(0, Math.min(18, Number(body.minAge) || 0)),
            body.maxAge === '' || body.maxAge == null ? null : Math.max(0, Math.min(18, Number(body.maxAge) || 0)),
            body.capacity ? Math.max(1, Number(body.capacity) || 1) : null,
            text(body.location, 150),
            body.isActive === false ? false : true,
            Number(body.sortOrder) || 0,
        ];
        if (id) {
            const { rows } = await pool.query(
                `UPDATE kids_rooms SET name=$1, min_age=$2, max_age=$3, capacity=$4, location=$5, is_active=$6, sort_order=$7 WHERE id=$8 AND church_id=$9 RETURNING *`,
                [...vals, id, a.churchId]
            );
            if (!rows[0]) throw new AppError('Room not found', 404);
            return rows[0];
        }
        const { rows } = await pool.query(
            `INSERT INTO kids_rooms (name, min_age, max_age, capacity, location, is_active, sort_order, church_id) VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING *`,
            [...vals, a.churchId]
        );
        return rows[0];
    }

    // ---- Finding a family -----------------------------------------------------------------
    /** Search parents by phone, name or family name; returns households with their children. */
    async findFamilies(a: Actor, q: string) {
        await requireCan(a, 'kids_checkin', 'view');
        const term = q.trim();
        if (term.length < 2) return [];
        const digits = term.replace(/\D/g, '');
        const { rows: adults } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.phone, m.family_id, f.name AS family_name
               FROM members m LEFT JOIN families f ON f.id = m.family_id
              WHERE m.church_id = $1 AND m.deleted_at IS NULL
                AND (m.date_of_birth IS NULL OR m.date_of_birth <= CURRENT_DATE - INTERVAL '16 years')
                AND (
                    ($2 <> '' AND length($2) >= 4 AND regexp_replace(COALESCE(m.phone, ''), '\\D', '', 'g') LIKE '%' || $2 || '%')
                    OR (m.first_name || ' ' || m.last_name) ILIKE '%' || $3 || '%'
                    OR f.name ILIKE '%' || $3 || '%'
                )
              ORDER BY m.last_name, m.first_name LIMIT 15`,
            [a.churchId, digits, term]
        );
        const out: any[] = [];
        for (const adult of adults) {
            out.push({ guardian: { id: adult.id, name: `${adult.first_name} ${adult.last_name}`, phone: adult.phone, familyName: adult.family_name }, children: await this.childrenOf(a.churchId, adult.id, adult.family_id) });
        }
        return out;
    }

    async childrenOf(churchId: string, guardianId: string, familyId: string | null) {
        const { rows } = await pool.query(
            `SELECT m.id, m.first_name, m.last_name, m.date_of_birth, m.gender, m.allergies, m.medical_notes, m.pickup_notes, m.profile_image_url,
                    k.id AS open_checkin_id, k.room_id AS open_room_id, k.security_code AS open_code
               FROM members m
               LEFT JOIN kids_checkins k ON k.child_member_id = m.id AND k.status = 'in'
              WHERE m.church_id = $1 AND m.deleted_at IS NULL AND m.id <> $2
                AND (m.guardian_member_id = $2 OR ($3::uuid IS NOT NULL AND m.family_id = $3 AND (m.family_role = 'child' OR m.date_of_birth > CURRENT_DATE - INTERVAL '16 years')))
              ORDER BY m.date_of_birth DESC NULLS LAST`,
            [churchId, guardianId, familyId]
        );
        const rooms = await pool.query(`SELECT id, name, min_age, max_age FROM kids_rooms WHERE church_id = $1 AND is_active ORDER BY sort_order, min_age NULLS LAST`, [churchId]);
        return rows.map((c) => {
            const age = ageOf(c.date_of_birth);
            const room = age === null ? null : rooms.rows.find((r) => (r.min_age === null || age >= r.min_age) && (r.max_age === null || age <= r.max_age));
            return {
                id: c.id, firstName: c.first_name, lastName: c.last_name, age, gender: c.gender, photo: c.profile_image_url,
                allergies: c.allergies, medicalNotes: c.medical_notes, pickupNotes: c.pickup_notes,
                suggestedRoomId: room?.id || null, checkedIn: c.open_checkin_id ? { id: c.open_checkin_id, roomId: c.open_room_id } : null,
            };
        });
    }

    /** Quick-add a child to a family at the kiosk. */
    async addChild(a: Actor, body: any) {
        await requireCan(a, 'kids_checkin', 'create');
        const guardianId = String(body.guardianId || '');
        const { rows: g } = await pool.query(`SELECT id, family_id, last_name, phone FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [guardianId, a.churchId]);
        if (!g[0]) throw new AppError('Parent not found', 404);
        const dob = body.dateOfBirth ? String(body.dateOfBirth).slice(0, 10) : null;
        if (dob && Number.isNaN(Date.parse(dob))) throw new AppError('Date of birth is not a valid date', 400);
        const { rows } = await pool.query(
            `INSERT INTO members (church_id, first_name, last_name, date_of_birth, gender, family_id, family_role, guardian_member_id, guardian_phone,
                                  allergies, medical_notes, pickup_notes, member_type, status)
             VALUES ($1, $2, $3, $4, $5, $6, 'child', $7, $8, $9, $10, $11, 'regular', 'active') RETURNING id`,
            [a.churchId, requiredText(body.firstName, 100, 'First name'), text(body.lastName, 100) || g[0].last_name, dob, text(body.gender, 20),
             g[0].family_id, guardianId, g[0].phone, text(body.allergies, 500), text(body.medicalNotes, 1000), text(body.pickupNotes, 500)]
        );
        await logAction(a, 'create', 'kids_child', rows[0].id, 'Added a child at check-in', undefined, 'member');
        return (await this.childrenOf(a.churchId, guardianId, g[0].family_id)).find((c) => c.id === rows[0].id);
    }

    async updateChildNotes(a: Actor, childId: string, body: any) {
        await requireCan(a, 'kids_checkin', 'edit');
        const { rowCount } = await pool.query(
            `UPDATE members SET allergies = $1, medical_notes = $2, pickup_notes = $3, updated_at = NOW() WHERE id = $4 AND church_id = $5`,
            [text(body.allergies, 500), text(body.medicalNotes, 1000), text(body.pickupNotes, 500), childId, a.churchId]
        );
        if (!rowCount) throw new AppError('Child not found', 404);
        await logAction(a, 'update', 'kids_child', childId, 'Updated allergy / pickup notes', undefined, 'member');
        return { ok: true };
    }

    // ---- Check in / out ------------------------------------------------------------------
    async checkin(a: Actor, body: any) {
        await requireCan(a, 'kids_checkin', 'create');
        const kids: Array<{ memberId: string; roomId?: string }> = Array.isArray(body.children) ? body.children.slice(0, 12) : [];
        if (!kids.length) throw new AppError('Choose at least one child', 400);
        let guardianName = text(body.guardianName, 150);
        let guardianPhone = text(body.guardianPhone, 40);
        const guardianId = body.guardianId ? String(body.guardianId) : null;
        if (guardianId) {
            const { rows } = await pool.query(`SELECT first_name, last_name, phone FROM members WHERE id = $1 AND church_id = $2`, [guardianId, a.churchId]);
            if (!rows[0]) throw new AppError('Parent not found', 404);
            guardianName = guardianName || `${rows[0].first_name} ${rows[0].last_name}`;
            guardianPhone = guardianPhone || rows[0].phone;
        }
        if (!guardianName) throw new AppError('Parent or guardian name is required', 400);

        return tx(async (c) => {
            const batchId = crypto.randomUUID();
            const code = newCode();
            const out: any[] = [];
            for (const k of kids) {
                const { rows: ch } = await c.query(`SELECT id, first_name, last_name FROM members WHERE id = $1 AND church_id = $2 AND deleted_at IS NULL`, [k.memberId, a.churchId]);
                if (!ch[0]) throw new AppError('A child was not found', 404);
                const { rows: open } = await c.query(`SELECT id FROM kids_checkins WHERE child_member_id = $1 AND status = 'in'`, [k.memberId]);
                if (open[0]) throw new AppError(`${ch[0].first_name} is already checked in. Check them out first.`, 409);
                let roomId = k.roomId || null;
                if (roomId) {
                    const { rows: r } = await c.query(`SELECT id, capacity, (SELECT COUNT(*) FROM kids_checkins WHERE room_id = $1 AND status = 'in')::int AS n FROM kids_rooms WHERE id = $1 AND church_id = $2`, [roomId, a.churchId]);
                    if (!r[0]) roomId = null;
                    else if (r[0].capacity && r[0].n >= r[0].capacity) throw new AppError('That room is full. Choose another room.', 409);
                }
                const { rows } = await c.query(
                    `INSERT INTO kids_checkins (church_id, child_member_id, room_id, event_instance_id, batch_id, security_code, guardian_member_id, guardian_name, guardian_phone, checked_in_by)
                     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING id`,
                    [a.churchId, k.memberId, roomId, body.eventInstanceId || null, batchId, code, guardianId, guardianName, guardianPhone, a.id]
                );
                out.push({ id: rows[0].id, childName: `${ch[0].first_name} ${ch[0].last_name}` });
            }
            await logAction(a, 'checkin', 'kids_checkin', batchId, `Checked in ${out.map((o) => o.childName).join(', ')}`, undefined, 'attendance');
            return { batchId, securityCode: code, checkins: out, labelsUrl: `/kids/labels/${batchId}` };
        });
    }

    /** Children currently checked in under a code (for pickup). */
    async lookupCode(a: Actor, code: string) {
        await requireCan(a, 'kids_checkin', 'view');
        const { rows } = await pool.query(
            `SELECT k.id, k.security_code, k.guardian_name, k.guardian_phone, k.checked_in_at, r.name AS room_name,
                    m.first_name, m.last_name, m.pickup_notes
               FROM kids_checkins k JOIN members m ON m.id = k.child_member_id LEFT JOIN kids_rooms r ON r.id = k.room_id
              WHERE k.church_id = $1 AND k.status = 'in' AND k.security_code = $2`,
            [a.churchId, code.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8)]
        );
        return rows;
    }

    async checkout(a: Actor, body: any) {
        await requireCan(a, 'kids_checkin', 'edit');
        const code = String(body.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
        const ids: string[] = Array.isArray(body.checkinIds) ? body.checkinIds.slice(0, 12) : body.checkinId ? [body.checkinId] : [];
        if (!ids.length) throw new AppError('Choose the child to check out', 400);
        const { rows } = await pool.query(
            `SELECT k.id, k.security_code, m.first_name FROM kids_checkins k JOIN members m ON m.id = k.child_member_id
              WHERE k.church_id = $1 AND k.status = 'in' AND k.id = ANY($2::uuid[])`,
            [a.churchId, ids]
        );
        if (rows.length !== ids.length) throw new AppError('One of these children is no longer checked in', 409);
        const wrong = rows.filter((r) => r.security_code !== code);
        if (wrong.length) {
            await logAction(a, 'checkout', 'kids_checkin', wrong[0].id, `Pickup refused: code did not match for ${wrong.map((w) => w.first_name).join(', ')}`, undefined, 'attendance');
            throw new AppError('The code does not match this child. Do not release the child — ask for the parent tag or call the parent.', 403);
        }
        await pool.query(
            `UPDATE kids_checkins SET status = 'out', checked_out_at = NOW(), checked_out_by = $1, picked_up_by = $2 WHERE id = ANY($3::uuid[]) AND church_id = $4`,
            [a.id, text(body.pickedUpBy, 150), ids, a.churchId]
        );
        await logAction(a, 'checkout', 'kids_checkin', ids[0], `Checked out ${rows.map((r) => r.first_name).join(', ')}`, undefined, 'attendance');
        return { checkedOut: rows.length };
    }

    /** Teacher view: children in a room right now, with allergy and medical notes. */
    async active(a: Actor, roomId?: string) {
        await requireCan(a, 'kids_checkin', 'view');
        const { rows } = await pool.query(
            `SELECT k.id, k.batch_id, k.security_code, k.guardian_name, k.guardian_phone, k.checked_in_at, k.room_id, r.name AS room_name,
                    m.id AS child_id, m.first_name, m.last_name, m.date_of_birth, m.allergies, m.medical_notes, m.pickup_notes, m.profile_image_url
               FROM kids_checkins k JOIN members m ON m.id = k.child_member_id LEFT JOIN kids_rooms r ON r.id = k.room_id
              WHERE k.church_id = $1 AND k.status = 'in' AND ($2::uuid IS NULL OR k.room_id = $2)
              ORDER BY r.sort_order NULLS LAST, m.first_name`,
            [a.churchId, roomId || null]
        );
        return rows.map((r) => ({ ...r, age: ageOf(r.date_of_birth) }));
    }

    async today(a: Actor) {
        await requireCan(a, 'kids_checkin', 'view');
        const { rows } = await pool.query(
            `SELECT COUNT(*) FILTER (WHERE status = 'in')::int AS in_now, COUNT(*)::int AS total_today,
                    COUNT(*) FILTER (WHERE status = 'out')::int AS picked_up,
                    COUNT(DISTINCT batch_id)::int AS families
               FROM kids_checkins WHERE church_id = $1 AND service_date = CURRENT_DATE`,
            [a.churchId]
        );
        return rows[0];
    }

    async history(a: Actor, childId: string) {
        await requireCan(a, 'kids_checkin', 'view');
        const { rows } = await pool.query(
            `SELECT k.*, r.name AS room_name FROM kids_checkins k LEFT JOIN kids_rooms r ON r.id = k.room_id
              WHERE k.church_id = $1 AND k.child_member_id = $2 ORDER BY k.checked_in_at DESC LIMIT 100`,
            [a.churchId, childId]
        );
        return rows;
    }

    // ---- Labels --------------------------------------------------------------------------
    /** Printable labels (89 × 36 mm, e.g. Dymo 99012 / Brother DK). One per child plus a parent tag. */
    async labelsHtml(a: Actor, batchId: string): Promise<string> {
        await requireCan(a, 'kids_checkin', 'view');
        const { rows } = await pool.query(
            `SELECT k.security_code, k.guardian_name, k.checked_in_at, r.name AS room_name, m.first_name, m.last_name, m.allergies, m.medical_notes, c.name AS church_name
               FROM kids_checkins k JOIN members m ON m.id = k.child_member_id LEFT JOIN kids_rooms r ON r.id = k.room_id JOIN churches c ON c.id = k.church_id
              WHERE k.church_id = $1 AND k.batch_id = $2 ORDER BY m.first_name`,
            [a.churchId, batchId]
        );
        if (!rows.length) throw new AppError('Check-in not found', 404);
        await pool.query(`UPDATE kids_checkins SET label_prints = label_prints + 1 WHERE batch_id = $1 AND church_id = $2`, [batchId, a.churchId]);
        const d = new Date(rows[0].checked_in_at).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
        const code = esc(rows[0].security_code);
        const child = rows.map((r) => `
<section class="label">
  <div class="top"><span class="church">${esc(r.church_name)}</span><span class="date">${esc(d)}</span></div>
  <div class="name">${esc(r.first_name)} <span>${esc(r.last_name)}</span></div>
  <div class="row"><span class="room">${esc(r.room_name || 'Children')}</span><span class="code">${code}</span></div>
  ${r.allergies || r.medical_notes ? `<div class="alert">⚠ ${esc([r.allergies && `Allergy: ${r.allergies}`, r.medical_notes].filter(Boolean).join(' · ')).slice(0, 140)}</div>` : ''}
</section>`).join('');
        const parent = `
<section class="label parent">
  <div class="top"><span class="church">PARENT PICK-UP TAG</span><span class="date">${esc(d)}</span></div>
  <div class="row"><span class="big">${code}</span></div>
  <div class="kids">${rows.map((r) => esc(r.first_name)).join(', ')} · ${esc(rows[0].guardian_name)}</div>
  <div class="small">Show this tag to collect your child${rows.length > 1 ? 'ren' : ''}.</div>
</section>`;
        return `<!doctype html><html><head><meta charset="utf-8"><title>Labels ${code}</title><style>
@page { size: 89mm 36mm; margin: 0; }
* { box-sizing: border-box; } body { margin: 0; font-family: Arial, Helvetica, sans-serif; color: #000; }
.label { width: 89mm; height: 36mm; padding: 2.5mm 3.5mm; page-break-after: always; overflow: hidden; display: flex; flex-direction: column; gap: 1mm; }
.top { display: flex; justify-content: space-between; font-size: 7pt; text-transform: uppercase; letter-spacing: .04em; }
.name { font-size: 19pt; font-weight: 800; line-height: 1.05; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; } .name span { font-weight: 400; font-size: 12pt; }
.row { display: flex; justify-content: space-between; align-items: center; }
.room { font-size: 10pt; font-weight: 700; } .code { font-size: 16pt; font-weight: 900; letter-spacing: .12em; border: 1.5px solid #000; border-radius: 2mm; padding: 0 2mm; }
.alert { margin-top: auto; background: #000; color: #fff; font-size: 8pt; font-weight: 700; padding: .8mm 1.5mm; border-radius: 1mm; }
.parent .big { font-size: 34pt; font-weight: 900; letter-spacing: .2em; margin: 0 auto; } .kids { font-size: 9pt; text-align: center; font-weight: 700; } .small { font-size: 7pt; text-align: center; }
@media screen { body { background: #e5e7eb; padding: 16px; } .label { background: #fff; margin: 0 auto 12px; box-shadow: 0 1px 4px rgba(0,0,0,.2); } }
</style></head><body>${child}${parent}</body></html>`;
    }
}

export const kidsCheckin = new KidsCheckinService();
