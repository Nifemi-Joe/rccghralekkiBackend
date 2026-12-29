// src/services/ministry/RecordsService.ts
// Church registers: baby dedications, baptisms, weddings, membership and class
// completion. Each record gets a certificate number and a secret verification
// token. The printable certificate carries a QR code linking to a public page
// that confirms the certificate is genuine (and not revoked) — showing only the
// names, date and type, never contact details.
import QRCode from 'qrcode';
import { pool } from '@config/database';
import { AppError } from '@utils/AppError';
import { Actor, appUrl, requireCan, requiredText, text } from '@utils/routeHelpers';
import { esc } from '@services/Notify';
import { isoDate, logAction, oneOf, token } from './common';

export const RECORD_TYPES = ['dedication', 'baptism', 'wedding', 'membership', 'class_completion', 'other'] as const;
const TYPE_LABEL: Record<string, string> = {
    dedication: 'Certificate of Child Dedication', baptism: 'Certificate of Baptism', wedding: 'Certificate of Holy Matrimony',
    membership: 'Certificate of Membership', class_completion: 'Certificate of Completion', other: 'Certificate',
};
const PREFIX: Record<string, string> = { dedication: 'DED', baptism: 'BAP', wedding: 'WED', membership: 'MEM', class_completion: 'CLS', other: 'REC' };
const SCRIPTURE: Record<string, string> = {
    dedication: '“For this child I prayed; and the LORD hath given me my petition.” — 1 Samuel 1:27',
    baptism: '“He that believeth and is baptized shall be saved.” — Mark 16:16',
    wedding: '“What therefore God hath joined together, let not man put asunder.” — Mark 10:9',
    membership: '“So we, being many, are one body in Christ.” — Romans 12:5',
    class_completion: '“Study to shew thyself approved unto God.” — 2 Timothy 2:15',
    other: '',
};

class RecordsService {
    private async nextNumber(churchId: string, type: string, year: number, db: { query: typeof pool.query } = pool): Promise<string> {
        const prefix = `${PREFIX[type]}/${year}/`;
        const { rows } = await db.query(
            `SELECT certificate_no FROM church_records WHERE church_id = $1 AND certificate_no LIKE $2 ORDER BY certificate_no DESC LIMIT 1`,
            [churchId, `${prefix}%`]
        );
        const last = rows[0] ? Number(String(rows[0].certificate_no).split('/').pop()) || 0 : 0;
        return `${prefix}${String(last + 1).padStart(4, '0')}`;
    }

    async create(a: Actor, body: any, opts: { skipPermission?: boolean; db?: { query: typeof pool.query } } = {}) {
        if (!opts.skipPermission) await requireCan(a, 'records', 'create');
        const db = opts.db || pool;
        const type = oneOf(body.recordType, RECORD_TYPES, 'Record type');
        const date = isoDate(body.eventDate, 'Date');
        const memberId = body.memberId || null;
        const secondId = body.secondMemberId || null;
        for (const m of [memberId, secondId].filter(Boolean)) {
            const { rowCount } = await db.query(`SELECT 1 FROM members WHERE id = $1 AND church_id = $2`, [m, a.churchId]);
            if (!rowCount) throw new AppError('Member not found', 404);
        }
        const details: Record<string, string> = {};
        for (const k of ['fatherName', 'motherName', 'childDob', 'witness1', 'witness2', 'brideName', 'groomName', 'className', 'grade', 'sponsor']) {
            const v = text(body.details?.[k], 200);
            if (v) details[k] = v;
        }
        // Retry once if two records race for the same number
        for (let attempt = 0; attempt < 3; attempt++) {
            const certNo = text(body.certificateNo, 30) || (await this.nextNumber(a.churchId, type, Number(date.slice(0, 4)), db));
            try {
                const { rows } = await db.query(
                    `INSERT INTO church_records (church_id, record_type, certificate_no, verify_token, member_id, second_member_id, title, primary_name, secondary_name,
                                                details, event_date, place, officiant, notes, class_enrollment_id, created_by)
                     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
                    [a.churchId, type, certNo, token(15), memberId, secondId, text(body.title, 200), requiredText(body.primaryName, 200, 'Name'), text(body.secondaryName, 200),
                     JSON.stringify(details), date, text(body.place, 200), text(body.officiant, 150), text(body.notes, 2000), body.classEnrollmentId || null, a.id]
                );
                await logAction(a, 'create', 'church_record', rows[0].id, `Registered ${type}: ${rows[0].primary_name} (${certNo})`);
                return rows[0];
            } catch (e: any) {
                if (e.code === '23505' && !body.certificateNo && attempt < 2) continue;
                if (e.code === '23505') throw new AppError('That certificate number is already used', 409);
                throw e;
            }
        }
        throw new AppError('Could not allocate a certificate number', 500);
    }

    async update(a: Actor, id: string, body: any) {
        await requireCan(a, 'records', 'edit');
        const cur = await this.getRaw(a.churchId, id);
        const details = { ...(cur.details || {}), ...(typeof body.details === 'object' && body.details ? Object.fromEntries(Object.entries(body.details).map(([k, v]) => [k, text(v, 200)]).filter(([, v]) => v)) : {}) };
        const { rows } = await pool.query(
            `UPDATE church_records SET primary_name = $1, secondary_name = $2, title = $3, event_date = $4, place = $5, officiant = $6, notes = $7, details = $8, updated_at = NOW()
              WHERE id = $9 AND church_id = $10 RETURNING *`,
            [requiredText(body.primaryName ?? cur.primary_name, 200, 'Name'), text(body.secondaryName ?? cur.secondary_name, 200), text(body.title ?? cur.title, 200),
             body.eventDate ? isoDate(body.eventDate) : cur.event_date, text(body.place ?? cur.place, 200), text(body.officiant ?? cur.officiant, 150), text(body.notes ?? cur.notes, 2000), JSON.stringify(details), id, a.churchId]
        );
        await logAction(a, 'update', 'church_record', id, `Edited record ${cur.certificate_no}`);
        return rows[0];
    }

    async revoke(a: Actor, id: string, reason: string) {
        await requireCan(a, 'records', 'delete');
        const cur = await this.getRaw(a.churchId, id);
        await pool.query(`UPDATE church_records SET revoked_at = NOW(), revoked_reason = $1, updated_at = NOW() WHERE id = $2`, [requiredText(reason, 300, 'Reason'), id]);
        await logAction(a, 'delete', 'church_record', id, `Revoked certificate ${cur.certificate_no}: ${reason}`);
        return { ok: true };
    }

    private async getRaw(churchId: string, id: string) {
        const { rows } = await pool.query(`SELECT * FROM church_records WHERE id = $1 AND church_id = $2`, [id, churchId]);
        if (!rows[0]) throw new AppError('Record not found', 404);
        return rows[0];
    }

    async get(a: Actor, id: string) {
        await requireCan(a, 'records', 'view');
        const r = await this.getRaw(a.churchId, id);
        return { ...r, verifyUrl: appUrl(`/verify/${r.verify_token}`) };
    }

    async list(a: Actor, q: { type?: string; q?: string; year?: string }) {
        await requireCan(a, 'records', 'view');
        const { rows } = await pool.query(
            `SELECT id, record_type, certificate_no, primary_name, secondary_name, event_date, place, officiant, revoked_at, created_at
               FROM church_records WHERE church_id = $1 AND ($2::text IS NULL OR record_type = $2)
                AND ($3::text IS NULL OR primary_name ILIKE '%' || $3 || '%' OR secondary_name ILIKE '%' || $3 || '%' OR certificate_no ILIKE '%' || $3 || '%')
                AND ($4::int IS NULL OR EXTRACT(YEAR FROM event_date) = $4)
              ORDER BY event_date DESC, certificate_no DESC LIMIT 500`,
            [a.churchId, q.type || null, q.q || null, q.year ? Number(q.year) : null]
        );
        const { rows: counts } = await pool.query(`SELECT record_type, COUNT(*)::int AS n FROM church_records WHERE church_id = $1 AND revoked_at IS NULL GROUP BY 1`, [a.churchId]);
        return { records: rows, counts: Object.fromEntries(counts.map((c) => [c.record_type, c.n])) };
    }

    /** Records belonging to the signed-in member (their own certificates). */
    async mine(a: Actor, memberId: string) {
        const { rows } = await pool.query(
            `SELECT id, record_type, certificate_no, primary_name, secondary_name, event_date, verify_token FROM church_records
              WHERE church_id = $1 AND revoked_at IS NULL AND (member_id = $2 OR second_member_id = $2) ORDER BY event_date DESC`,
            [a.churchId, memberId]
        );
        return rows.map((r) => ({ ...r, verifyUrl: appUrl(`/verify/${r.verify_token}`) }));
    }

    /** Public check — anyone scanning the QR code. Minimal information only. */
    async verify(tokenValue: string) {
        const { rows } = await pool.query(
            `SELECT r.record_type, r.certificate_no, r.primary_name, r.secondary_name, r.event_date, r.officiant, r.revoked_at, c.name AS church_name, c.logo_url
               FROM church_records r JOIN churches c ON c.id = r.church_id WHERE r.verify_token = $1`,
            [String(tokenValue).slice(0, 40)]
        );
        const r = rows[0];
        if (!r) return { valid: false, reason: 'No certificate matches this code.' };
        return {
            valid: !r.revoked_at, reason: r.revoked_at ? 'This certificate has been withdrawn by the church.' : null,
            type: TYPE_LABEL[r.record_type], certificateNo: r.certificate_no, name: r.primary_name, secondName: r.secondary_name,
            date: r.event_date, officiant: r.officiant, church: r.church_name, logoUrl: r.logo_url,
        };
    }

    async certificateHtml(a: Actor, id: string, allowOwner = false): Promise<string> {
        if (!allowOwner) await requireCan(a, 'records', 'view');
        const r = await this.getRaw(a.churchId, id);
        const { rows: ch } = await pool.query(`SELECT name, logo_url, address_line1, city, state FROM churches WHERE id = $1`, [a.churchId]);
        const church = ch[0];
        const verifyUrl = appUrl(`/verify/${r.verify_token}`);
        const qr = await QRCode.toDataURL(verifyUrl, { margin: 1, width: 220, color: { dark: '#0b1a36', light: '#ffffff' } });
        const d = new Date(r.event_date).toLocaleDateString('en-GB', { day: 'numeric', month: 'long', year: 'numeric' });
        const det = r.details || {};
        const line = (() => {
            switch (r.record_type) {
                case 'dedication': return `was dedicated to the Lord${det.fatherName || det.motherName ? `, child of ${esc([det.fatherName, det.motherName].filter(Boolean).join(' and '))}` : ''},`;
                case 'baptism': return 'was baptised by immersion in the name of the Father, the Son and the Holy Spirit,';
                case 'wedding': return `and <strong>${esc(r.secondary_name || '')}</strong> were joined together in Holy Matrimony`;
                case 'membership': return 'is a recognised member of this parish, received into fellowship';
                case 'class_completion': return `has successfully completed <strong>${esc(det.className || r.title || 'the course')}</strong>${det.grade ? ` (${esc(det.grade)})` : ''}`;
                default: return esc(r.title || '');
            }
        })();
        const logo = church.logo_url ? `<img class="logo" src="${esc(church.logo_url.startsWith('/') ? `${process.env.API_PUBLIC_URL || ''}${church.logo_url}` : church.logo_url)}" alt="">` : '';
        return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(r.certificate_no)}</title>
<link rel="preconnect" href="https://fonts.googleapis.com"><link href="https://fonts.googleapis.com/css2?family=Cormorant+Garamond:ital,wght@0,500;0,700;1,500&family=Great+Vibes&display=swap" rel="stylesheet">
<style>
@page { size: A4 landscape; margin: 0; }
* { box-sizing: border-box; } body { margin: 0; font-family: 'Cormorant Garamond', Georgia, serif; color: #0b1a36; }
.page { width: 297mm; height: 210mm; padding: 12mm; background: #fff; position: relative; }
.frame { height: 100%; border: 2.5mm double #b8860b; padding: 10mm 16mm; position: relative; text-align: center; display: flex; flex-direction: column; align-items: center;
  background: radial-gradient(circle at 50% 0%, rgba(251,191,36,.12), transparent 60%); }
.frame:before { content: ''; position: absolute; inset: 3mm; border: .4mm solid #1e40af; pointer-events: none; }
.logo { height: 22mm; } .church { font-size: 15pt; letter-spacing: .25em; text-transform: uppercase; font-weight: 700; margin-top: 2mm; color: #1e3a8a; }
.addr { font-size: 10pt; color: #475569; } .title { font-family: 'Great Vibes', cursive; font-size: 46pt; color: #b8860b; margin: 4mm 0 1mm; line-height: 1; }
.certify { font-size: 14pt; font-style: italic; color: #334155; } .name { font-size: 34pt; font-weight: 700; margin: 2mm 0; border-bottom: .4mm solid #b8860b; padding: 0 12mm 1mm; }
.line { font-size: 15pt; max-width: 210mm; line-height: 1.45; } .date { font-size: 15pt; margin-top: 2mm; }
.verse { font-style: italic; font-size: 12pt; color: #475569; margin-top: 4mm; }
.foot { margin-top: auto; width: 100%; display: flex; justify-content: space-between; align-items: flex-end; }
.sig { width: 70mm; border-top: .3mm solid #0b1a36; padding-top: 1mm; font-size: 11pt; }
.qr { text-align: center; font-size: 8pt; font-family: Arial, sans-serif; color: #475569; } .qr img { width: 26mm; height: 26mm; display: block; margin: 0 auto 1mm; }
.no { position: absolute; top: 6mm; right: 10mm; font-family: Arial, sans-serif; font-size: 9pt; color: #64748b; }
.void { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; font: 900 60pt Arial; color: rgba(220,38,38,.25); transform: rotate(-18deg); }
@media screen { body { background: #e2e8f0; padding: 20px; } .page { margin: 0 auto; box-shadow: 0 10px 40px rgba(0,0,0,.2); } }
</style></head><body><div class="page"><div class="frame">
<div class="no">No. ${esc(r.certificate_no)}</div>
${logo}<div class="church">${esc(church.name)}</div><div class="addr">${esc([church.address_line1, church.city, church.state].filter(Boolean).join(', '))}</div>
<div class="title">${esc(TYPE_LABEL[r.record_type])}</div>
<div class="certify">This is to certify that</div>
<div class="name">${esc(r.primary_name)}</div>
<div class="line">${line}</div>
<div class="date">on the ${esc(d)}${r.place ? ` at ${esc(r.place)}` : ''}.</div>
${SCRIPTURE[r.record_type] ? `<div class="verse">${esc(SCRIPTURE[r.record_type])}</div>` : ''}
<div class="foot">
  <div class="sig">${esc(r.officiant || 'Officiating Minister')}<br><small>Officiating Minister</small></div>
  <div class="qr"><img src="${qr}" alt="QR code">Scan to verify</div>
  <div class="sig">Pastor-in-Charge<br><small>${esc(church.name)}</small></div>
</div>
${r.revoked_at ? '<div class="void">WITHDRAWN</div>' : ''}
</div></div></body></html>`;
    }
}

export const records = new RecordsService();
