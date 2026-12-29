// src/services/ministry/StructureService.ts
// Church structure reporting. A church (e.g. the Province 88 headquarters parish)
// builds its tree — province → zones → areas → parishes — and gets roll-ups of
// attendance, giving and converts for everything under any node.
//   • Parishes that use ChurchOS are linked to their unit. The parish's admin must
//     accept the link first; after that only totals (never names) flow upward.
//   • Parishes not on ChurchOS send a monthly return (typed in by the area/zone).
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, num, requireCan, requiredText, text } from '@utils/routeHelpers';
import { notifyUser } from '@services/Notify';
import { isoDate, logAction, oneOf, usersWith } from './common';

const LEVELS = ['region', 'province', 'zone', 'area', 'parish'] as const;
const ORDER: Record<string, number> = { region: 0, province: 1, zone: 2, area: 3, parish: 4 };

interface Totals { attendance: number; services: number; avgAttendance: number; giving: number; converts: number; firstTimers: number; reporting: number; parishes: number }
const zero = (): Totals => ({ attendance: 0, services: 0, avgAttendance: 0, giving: 0, converts: 0, firstTimers: 0, reporting: 0, parishes: 0 });

class StructureService {
    async tree(a: Actor) {
        await requireCan(a, 'structure', 'view');
        const { rows } = await pool.query(
            `SELECT u.*, c.name AS linked_church_name FROM church_units u LEFT JOIN churches c ON c.id = u.linked_church_id
              WHERE u.owner_church_id = $1 ORDER BY u.sort_order, u.name`,
            [a.churchId]
        );
        return { units: rows, canEdit: true };
    }

    async save(a: Actor, body: any, id?: string) {
        await requireCan(a, 'structure', id ? 'edit' : 'create');
        const level = oneOf(body.level, LEVELS, 'Level');
        const parentId = body.parentId || null;
        if (parentId) {
            const { rows } = await pool.query(`SELECT level FROM church_units WHERE id = $1 AND owner_church_id = $2`, [parentId, a.churchId]);
            if (!rows[0]) throw new AppError('Parent unit not found', 404);
            if (ORDER[rows[0].level] >= ORDER[level]) throw new AppError(`A ${level} cannot sit under a ${rows[0].level}`, 400);
            if (id && parentId === id) throw new AppError('A unit cannot be its own parent', 400);
        }
        const vals = [parentId, level, requiredText(body.name, 150, 'Name'), text(body.code, 30), text(body.pastorName, 150), text(body.contactPhone, 40), Number(body.sortOrder) || 0];
        if (id) {
            const { rows } = await pool.query(
                `UPDATE church_units SET parent_id=$1, level=$2, name=$3, code=$4, pastor_name=$5, contact_phone=$6, sort_order=$7 WHERE id=$8 AND owner_church_id=$9 RETURNING *`,
                [...vals, id, a.churchId]
            );
            if (!rows[0]) throw new AppError('Unit not found', 404);
            return rows[0];
        }
        const { rows } = await pool.query(
            `INSERT INTO church_units (parent_id, level, name, code, pastor_name, contact_phone, sort_order, owner_church_id, created_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING *`,
            [...vals, a.churchId, a.id]
        );
        await logAction(a, 'create', 'church_unit', rows[0].id, `Added ${level} ${rows[0].name}`);
        return rows[0];
    }

    async remove(a: Actor, id: string) {
        await requireCan(a, 'structure', 'delete');
        const { rowCount } = await pool.query(`DELETE FROM church_units WHERE id = $1 AND owner_church_id = $2`, [id, a.churchId]);
        if (!rowCount) throw new AppError('Unit not found', 404);
        return { ok: true };
    }

    // ---- Linking parishes that use ChurchOS ---------------------------------------------
    async searchChurches(a: Actor, q: string) {
        await requireCan(a, 'structure', 'edit');
        if (q.trim().length < 3) return [];
        const { rows } = await pool.query(
            `SELECT id, name, city, state FROM churches WHERE deleted_at IS NULL AND id <> $1 AND name ILIKE '%' || $2 || '%' ORDER BY name LIMIT 15`,
            [a.churchId, q.trim()]
        );
        return rows;
    }

    async requestLink(a: Actor, unitId: string, churchId: string) {
        await requireCan(a, 'structure', 'edit');
        const { rows } = await pool.query(`SELECT * FROM church_units WHERE id = $1 AND owner_church_id = $2`, [unitId, a.churchId]);
        if (!rows[0]) throw new AppError('Unit not found', 404);
        if (rows[0].level !== 'parish') throw new AppError('Only parishes can be linked to a church on ChurchOS', 400);
        const { rows: ch } = await pool.query(`SELECT id, name FROM churches WHERE id = $1 AND deleted_at IS NULL`, [churchId]);
        if (!ch[0]) throw new AppError('Church not found', 404);
        await pool.query(`UPDATE church_units SET linked_church_id = $1, link_status = 'pending', link_decided_at = NULL, link_decided_by = NULL WHERE id = $2`, [churchId, unitId]);
        const { rows: owner } = await pool.query(`SELECT name FROM churches WHERE id = $1`, [a.churchId]);
        for (const uid of await usersWith(churchId, 'settings', 'edit', 10)) {
            await notifyUser(churchId, uid, 'Reporting link request', `${owner[0].name} would like to include ${ch[0].name} in its ${rows[0].name} reports. Only totals (attendance, giving, converts) are shared — never names.`, { actionUrl: '/structure/links' });
        }
        await logAction(a, 'assign', 'church_unit', unitId, `Asked ${ch[0].name} to link for reporting`);
        return { ok: true };
    }

    /** For the parish being asked: link requests waiting for its decision. */
    async incomingLinks(a: Actor) {
        await requireCan(a, 'settings', 'view');
        const { rows } = await pool.query(
            `SELECT u.id, u.name, u.level, u.link_status, u.link_decided_at, c.name AS requested_by, p.name AS parent_name
               FROM church_units u JOIN churches c ON c.id = u.owner_church_id LEFT JOIN church_units p ON p.id = u.parent_id
              WHERE u.linked_church_id = $1 ORDER BY u.created_at DESC`,
            [a.churchId]
        );
        return rows;
    }

    async decideLink(a: Actor, unitId: string, accept: boolean) {
        await requireCan(a, 'settings', 'edit');
        const { rowCount } = await pool.query(
            `UPDATE church_units SET link_status = $1, link_decided_by = $2, link_decided_at = NOW() WHERE id = $3 AND linked_church_id = $4`,
            [accept ? 'accepted' : 'declined', a.id, unitId, a.churchId]
        );
        if (!rowCount) throw new AppError('Request not found', 404);
        await logAction(a, accept ? 'approve' : 'reject', 'church_unit', unitId, `${accept ? 'Accepted' : 'Declined'} a reporting link`);
        return { ok: true };
    }

    // ---- Returns for parishes not on ChurchOS ---------------------------------------------
    async saveReturn(a: Actor, unitId: string, body: any) {
        await requireCan(a, 'structure', 'create');
        const { rows } = await pool.query(`SELECT id FROM church_units WHERE id = $1 AND owner_church_id = $2`, [unitId, a.churchId]);
        if (!rows[0]) throw new AppError('Unit not found', 404);
        const month = isoDate(`${String(body.month || '').slice(0, 7)}-01`, 'Month');
        await pool.query(
            `INSERT INTO unit_returns (unit_id, period_month, attendance, giving, converts, first_timers, notes, submitted_by) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
             ON CONFLICT (unit_id, period_month) DO UPDATE SET attendance = EXCLUDED.attendance, giving = EXCLUDED.giving, converts = EXCLUDED.converts,
                 first_timers = EXCLUDED.first_timers, notes = EXCLUDED.notes, submitted_by = EXCLUDED.submitted_by, created_at = NOW()`,
            [unitId, month, num(body.attendance || 0, 0, 1e7, 'Attendance'), num(body.giving || 0, 0, 1e12, 'Giving'), num(body.converts || 0, 0, 1e6, 'Converts'), num(body.firstTimers || 0, 0, 1e6, 'First timers'), text(body.notes, 500), a.id]
        );
        return { ok: true };
    }

    // ---- Roll-up -------------------------------------------------------------------------
    private async churchTotals(churchId: string, from: string, to: string): Promise<Totals> {
        const q = async (sql: string) => (await pool.query(sql, [churchId, from, to])).rows[0];
        const att = await q(
            `SELECT COUNT(a.id)::int AS n, COUNT(DISTINCT ei.id)::int AS services FROM event_instances ei JOIN events e ON e.id = ei.event_id
               LEFT JOIN attendance a ON a.event_instance_id = ei.id
              WHERE ei.church_id = $1 AND e.event_type = 'service' AND ei.instance_date BETWEEN $2 AND $3`
        );
        const giving = await q(
            `SELECT (SELECT COALESCE(SUM(amount), 0) FROM transactions WHERE church_id = $1 AND amount > 0 AND transaction_date BETWEEN $2 AND $3 AND COALESCE(approval_status, 'approved') = 'approved')
                  + (SELECT COALESCE(SUM(gift_amount), 0) FROM giving_payments WHERE church_id = $1 AND status = 'success' AND transaction_id IS NULL AND COALESCE(paid_at, created_at)::date BETWEEN $2 AND $3) AS total`
        );
        const ft = await q(
            `SELECT COUNT(*) FILTER (WHERE created_at::date BETWEEN $2 AND $3)::int AS first_timers,
                    COUNT(*) FILTER (WHERE member_type = 'regular' AND membership_date BETWEEN $2 AND $3)::int AS converts
               FROM members WHERE church_id = $1 AND deleted_at IS NULL`
        );
        const services = Number(att.services) || 0;
        return { attendance: Number(att.n) || 0, services, avgAttendance: services ? Math.round(Number(att.n) / services) : 0, giving: Number(giving.total) || 0, converts: Number(ft.converts) || 0, firstTimers: Number(ft.first_timers) || 0, reporting: 1, parishes: 1 };
    }

    private async returnTotals(unitId: string, from: string, to: string): Promise<Totals | null> {
        const { rows } = await pool.query(
            `SELECT COUNT(*)::int AS months, COALESCE(SUM(attendance), 0) AS attendance, COALESCE(SUM(giving), 0) AS giving, COALESCE(SUM(converts), 0) AS converts, COALESCE(SUM(first_timers), 0) AS first_timers
               FROM unit_returns WHERE unit_id = $1 AND period_month BETWEEN date_trunc('month', $2::date) AND $3::date`,
            [unitId, from, to]
        );
        if (!rows[0].months) return null;
        return { attendance: Number(rows[0].attendance), services: 0, avgAttendance: 0, giving: Number(rows[0].giving), converts: Number(rows[0].converts), firstTimers: Number(rows[0].first_timers), reporting: 1, parishes: 1 };
    }

    async rollup(a: Actor, unitId: string | null, fromRaw?: string, toRaw?: string) {
        await requireCan(a, 'structure', 'view');
        const to = toRaw ? isoDate(toRaw, 'To') : new Date().toISOString().slice(0, 10);
        const from = fromRaw ? isoDate(fromRaw, 'From') : new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
        const { rows: units } = await pool.query(`SELECT * FROM church_units WHERE owner_church_id = $1`, [a.churchId]);
        const byParent = new Map<string | null, any[]>();
        for (const u of units) {
            const k = u.parent_id || null;
            byParent.set(k, [...(byParent.get(k) || []), u]);
        }
        const cache = new Map<string, Totals>();
        const totalsFor = async (u: any): Promise<Totals> => {
            if (cache.has(u.id)) return cache.get(u.id)!;
            let t = zero();
            if (u.level === 'parish') {
                if (u.linked_church_id && u.link_status === 'accepted') t = await this.churchTotals(u.linked_church_id, from, to);
                else t = (await this.returnTotals(u.id, from, to)) || { ...zero(), parishes: 1 };
            } else {
                for (const child of byParent.get(u.id) || []) {
                    const c = await totalsFor(child);
                    t = { attendance: t.attendance + c.attendance, services: t.services + c.services, avgAttendance: t.avgAttendance + c.avgAttendance, giving: t.giving + c.giving, converts: t.converts + c.converts, firstTimers: t.firstTimers + c.firstTimers, reporting: t.reporting + c.reporting, parishes: t.parishes + c.parishes };
                }
            }
            cache.set(u.id, t);
            return t;
        };
        const target = unitId ? units.find((u) => u.id === unitId) : null;
        if (unitId && !target) throw new AppError('Unit not found', 404);
        const children = byParent.get(target ? target.id : null) || [];
        const rowsOut = [];
        for (const c of children.sort((x, y) => x.sort_order - y.sort_order || x.name.localeCompare(y.name))) {
            rowsOut.push({ id: c.id, name: c.name, level: c.level, code: c.code, linked: c.link_status === 'accepted', linkStatus: c.link_status, ...(await totalsFor(c)) });
        }
        const total = target ? await totalsFor(target) : rowsOut.reduce((s, r) => ({ attendance: s.attendance + r.attendance, services: s.services + r.services, avgAttendance: s.avgAttendance + r.avgAttendance, giving: s.giving + r.giving, converts: s.converts + r.converts, firstTimers: s.firstTimers + r.firstTimers, reporting: s.reporting + r.reporting, parishes: s.parishes + r.parishes }), zero());
        const path: any[] = [];
        let cur = target;
        while (cur) {
            path.unshift({ id: cur.id, name: cur.name, level: cur.level });
            cur = units.find((u) => u.id === cur.parent_id);
        }
        return { unit: target ? { id: target.id, name: target.name, level: target.level } : null, path, from, to, total, children: rowsOut };
    }
}

export const structure = new StructureService();
