// src/services/ministry/HouseholdService.ts
// Family accounts: one parent manages the whole household — everyone's details,
// children's allergy notes, check-in history and the family's giving — from a
// single login. Managers are the family head and spouse.
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, requiredText, text } from '@utils/routeHelpers';
import { kidsCheckin } from './KidsCheckinService';
import { logAction, requireMember } from './common';

const ROLES = ['head', 'spouse', 'child', 'relative'] as const;

class HouseholdService {
    private async context(a: Actor) {
        const memberId = await requireMember(a);
        const { rows } = await pool.query(
            `SELECT m.id, m.family_id, m.family_role, f.name AS family_name, f.head_id FROM members m LEFT JOIN families f ON f.id = m.family_id
              WHERE m.id = $1 AND m.church_id = $2`,
            [memberId, a.churchId]
        );
        const me = rows[0];
        if (!me) throw new AppError('Member record not found', 404);
        const canManage = !!me.family_id && (me.head_id === me.id || ['head', 'spouse'].includes(me.family_role || ''));
        return { me, canManage };
    }

    async get(a: Actor) {
        const { me, canManage } = await this.context(a);
        if (!me.family_id) {
            // Children they are guardian of, even without a family record
            const kids = await kidsCheckin.childrenOf(a.churchId, me.id, null);
            return { family: null, canManage: false, members: [], children: kids, giving: null, checkins: [] };
        }
        const { rows: members } = await pool.query(
            `SELECT id, first_name, last_name, email, phone, gender, date_of_birth, family_role, profile_image_url, allergies, medical_notes, pickup_notes, is_worker
               FROM members WHERE church_id = $1 AND deleted_at IS NULL AND (family_id = $2 OR guardian_member_id = $3)
              ORDER BY CASE family_role WHEN 'head' THEN 0 WHEN 'spouse' THEN 1 WHEN 'child' THEN 2 ELSE 3 END, date_of_birth NULLS LAST`,
            [a.churchId, me.family_id, me.id]
        );
        const ids = members.map((m) => m.id);
        const { rows: g } = await pool.query(
            `WITH online AS (
                SELECT gift_amount AS amount, COALESCE(paid_at, created_at) AS at, purpose AS kind FROM giving_payments
                 WHERE church_id = $1 AND status = 'success' AND member_id = ANY($2::uuid[])
             ), recorded AS (
                SELECT amount, transaction_date::timestamp AS at, transaction_type AS kind FROM transactions
                 WHERE church_id = $1 AND member_id = ANY($2::uuid[]) AND amount > 0 AND COALESCE(approval_status, 'approved') = 'approved'
             ), allg AS (SELECT * FROM online UNION ALL SELECT * FROM recorded)
             SELECT COALESCE(SUM(amount) FILTER (WHERE at >= date_trunc('year', NOW())), 0) AS this_year,
                    COALESCE(SUM(amount) FILTER (WHERE at >= date_trunc('year', NOW()) - INTERVAL '1 year' AND at < date_trunc('year', NOW())), 0) AS last_year,
                    COUNT(*) FILTER (WHERE at >= date_trunc('year', NOW()))::int AS gifts,
                    COALESCE(json_agg(json_build_object('amount', amount, 'at', at, 'kind', kind) ORDER BY at DESC) FILTER (WHERE at >= NOW() - INTERVAL '120 days'), '[]') AS recent
               FROM allg`,
            [a.churchId, ids]
        );
        const { rows: checkins } = await pool.query(
            `SELECT k.id, k.checked_in_at, k.checked_out_at, k.status, k.picked_up_by, r.name AS room_name, m.first_name
               FROM kids_checkins k JOIN members m ON m.id = k.child_member_id LEFT JOIN kids_rooms r ON r.id = k.room_id
              WHERE k.church_id = $1 AND k.child_member_id = ANY($2::uuid[]) ORDER BY k.checked_in_at DESC LIMIT 20`,
            [a.churchId, ids]
        );
        return {
            family: { id: me.family_id, name: me.family_name }, canManage, meId: me.id,
            members, giving: { ...g[0], recent: (g[0].recent || []).slice(0, 15) }, checkins,
        };
    }

    async create(a: Actor, body: any) {
        const { me } = await this.context(a);
        if (me.family_id) throw new AppError('You already belong to a household', 409);
        const { rows: m } = await pool.query(`SELECT last_name FROM members WHERE id = $1`, [me.id]);
        const { rows } = await pool.query(`INSERT INTO families (church_id, name, head_id) VALUES ($1, $2, $3) RETURNING id`, [a.churchId, text(body.name, 200) || `${m[0].last_name} Family`, me.id]);
        await pool.query(`UPDATE members SET family_id = $1, family_role = 'head' WHERE id = $2`, [rows[0].id, me.id]);
        await pool.query(`UPDATE members SET family_id = $1, family_role = COALESCE(family_role, 'child') WHERE guardian_member_id = $2 AND family_id IS NULL`, [rows[0].id, me.id]);
        await logAction(a, 'create', 'family', rows[0].id, 'Created a household', undefined, 'family');
        return this.get(a);
    }

    private async requireManager(a: Actor) {
        const ctx = await this.context(a);
        if (!ctx.canManage) throw new AppError('Only the head of the family or their spouse can change household details', 403);
        return ctx;
    }

    async addMember(a: Actor, body: any) {
        const { me } = await this.requireManager(a);
        const role = ROLES.includes(body.familyRole) ? body.familyRole : 'child';
        const dob = body.dateOfBirth ? String(body.dateOfBirth).slice(0, 10) : null;
        if (dob && Number.isNaN(Date.parse(dob))) throw new AppError('Date of birth is not valid', 400);
        const { rows: g } = await pool.query(`SELECT last_name, phone FROM members WHERE id = $1`, [me.id]);
        const { rows } = await pool.query(
            `INSERT INTO members (church_id, first_name, last_name, email, phone, gender, date_of_birth, family_id, family_role, guardian_member_id, guardian_phone, allergies, medical_notes, pickup_notes, member_type, status)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,'regular','active') RETURNING id`,
            [a.churchId, requiredText(body.firstName, 100, 'First name'), text(body.lastName, 100) || g[0].last_name, text(body.email, 255), text(body.phone, 50), text(body.gender, 20), dob,
             me.family_id, role, role === 'child' ? me.id : null, role === 'child' ? g[0].phone : null, text(body.allergies, 500), text(body.medicalNotes, 1000), text(body.pickupNotes, 500)]
        );
        await logAction(a, 'create', 'member', rows[0].id, 'Added a household member', undefined, 'family');
        return this.get(a);
    }

    async updateMember(a: Actor, memberId: string, body: any) {
        const { me } = await this.requireManager(a);
        const { rows } = await pool.query(`SELECT * FROM members WHERE id = $1 AND church_id = $2 AND (family_id = $3 OR guardian_member_id = $4)`, [memberId, a.churchId, me.family_id, me.id]);
        const cur = rows[0];
        if (!cur) throw new AppError('This person is not in your household', 404);
        const pick = (k: string, max: number) => (body[k] === undefined ? cur[k.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)] : text(body[k], max));
        const dob = body.dateOfBirth === undefined ? cur.date_of_birth : body.dateOfBirth ? String(body.dateOfBirth).slice(0, 10) : null;
        await pool.query(
            `UPDATE members SET first_name = $1, last_name = $2, email = $3, phone = $4, gender = $5, date_of_birth = $6, allergies = $7, medical_notes = $8, pickup_notes = $9,
                    family_role = $10, updated_at = NOW() WHERE id = $11`,
            [requiredText(pick('firstName', 100), 100, 'First name'), requiredText(pick('lastName', 100), 100, 'Last name'), pick('email', 255), pick('phone', 50), pick('gender', 20), dob,
             pick('allergies', 500), pick('medicalNotes', 1000), pick('pickupNotes', 500), ROLES.includes(body.familyRole) ? body.familyRole : cur.family_role, memberId]
        );
        await logAction(a, 'update', 'member', memberId, 'Updated household member details', undefined, 'family');
        return this.get(a);
    }
}

export const household = new HouseholdService();
