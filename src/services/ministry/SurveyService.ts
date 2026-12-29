// src/services/ministry/SurveyService.ts
// Quick polls ("Which date for the retreat?") and feedback surveys. Members answer
// in the app; anyone can answer through a public link sent by SMS or WhatsApp.
// One answer per person (per login, or per device/phone for the public link).
import crypto from 'crypto';
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor, appUrl, can, requireCan, requiredText, text } from '@utils/routeHelpers';
import { messaging } from '@services/MessagingService';
import { logAction, oneOf, optionalMember, token } from './common';

type Q = { id: string; type: 'single' | 'multi' | 'text' | 'rating' | 'date'; label: string; options?: string[]; required?: boolean };

const cleanQuestions = (raw: unknown): Q[] => {
    if (!Array.isArray(raw) || !raw.length) throw new AppError('Add at least one question', 400);
    return raw.slice(0, 30).map((q: any, i) => {
        const type = oneOf(q?.type, ['single', 'multi', 'text', 'rating', 'date'] as const, 'Question type', 'single');
        const options = ['single', 'multi'].includes(type) ? (Array.isArray(q.options) ? q.options.map((o: any) => text(o, 120)).filter(Boolean).slice(0, 20) : []) : undefined;
        if (options && options.length < 2) throw new AppError(`Question ${i + 1} needs at least two options`, 400);
        return { id: text(q.id, 20) || `q${i + 1}`, type, label: requiredText(q.label, 300, `Question ${i + 1}`), options, required: q.required !== false };
    });
};

class SurveyService {
    async list(a: Actor) {
        const manager = await can(a, 'surveys', 'view');
        const { rows } = await pool.query(
            `SELECT s.id, s.title, s.description, s.kind, s.status, s.anonymous, s.closes_at, s.created_at, s.public_token, s.sent_count, s.show_results,
                    (SELECT COUNT(*)::int FROM survey_responses r WHERE r.survey_id = s.id) AS responses,
                    EXISTS (SELECT 1 FROM survey_responses r WHERE r.survey_id = s.id AND r.user_id = $2) AS answered
               FROM surveys s WHERE s.church_id = $1 AND ($3::boolean OR s.status = 'open')
              ORDER BY CASE s.status WHEN 'open' THEN 0 WHEN 'draft' THEN 1 ELSE 2 END, s.created_at DESC LIMIT 200`,
            [a.churchId, a.id, manager]
        );
        return { surveys: rows.map((r) => ({ ...r, publicUrl: appUrl(`/s/${r.public_token}`) })), canCreate: await can(a, 'surveys', 'create') };
    }

    async save(a: Actor, body: any, id?: string) {
        await requireCan(a, 'surveys', id ? 'edit' : 'create');
        const questions = cleanQuestions(body.questions);
        const vals = [requiredText(body.title, 200, 'Title'), text(body.description, 1000), oneOf(body.kind, ['poll', 'survey'] as const, 'Kind', 'poll'), JSON.stringify(questions),
            body.anonymous === true, body.allowPublic !== false, body.showResults !== false, body.closesAt ? new Date(body.closesAt) : null, oneOf(body.status, ['draft', 'open', 'closed'] as const, 'Status', 'open')];
        if (id) {
            const { rows: cur } = await pool.query(`SELECT (SELECT COUNT(*) FROM survey_responses WHERE survey_id = $1)::int AS n FROM surveys WHERE id = $1 AND church_id = $2`, [id, a.churchId]);
            if (!cur[0]) throw new AppError('Survey not found', 404);
            if (cur[0].n > 0 && JSON.stringify(questions.map((q) => [q.id, q.type, q.options])) !== JSON.stringify((await this.raw(a.churchId, id)).questions.map((q: Q) => [q.id, q.type, q.options]))) {
                throw new AppError('People have already answered — you can change wording, but not add, remove or reorder questions or options. Close this one and start a new survey instead.', 409);
            }
            const { rows } = await pool.query(
                `UPDATE surveys SET title=$1, description=$2, kind=$3, questions=$4, anonymous=$5, allow_public=$6, show_results=$7, closes_at=$8, status=$9, updated_at=NOW() WHERE id=$10 AND church_id=$11 RETURNING *`,
                [...vals, id, a.churchId]
            );
            return rows[0];
        }
        const { rows } = await pool.query(
            `INSERT INTO surveys (title, description, kind, questions, anonymous, allow_public, show_results, closes_at, status, church_id, public_token, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING *`,
            [...vals, a.churchId, token(9), a.id]
        );
        await logAction(a, 'create', 'survey', rows[0].id, `Created ${rows[0].kind}: ${rows[0].title}`);
        return rows[0];
    }

    private async raw(churchId: string, id: string) {
        const { rows } = await pool.query(`SELECT * FROM surveys WHERE id = $1 AND church_id = $2`, [id, churchId]);
        if (!rows[0]) throw new AppError('Survey not found', 404);
        return rows[0];
    }

    private isOpen(s: any) {
        return s.status === 'open' && (!s.closes_at || new Date(s.closes_at) > new Date());
    }

    async get(a: Actor, id: string) {
        const s = await this.raw(a.churchId, id);
        const manager = await can(a, 'surveys', 'view');
        if (!manager && s.status === 'draft') throw new AppError('Survey not found', 404);
        const { rows } = await pool.query(`SELECT answers FROM survey_responses WHERE survey_id = $1 AND user_id = $2`, [id, a.id]);
        const results = manager || (s.show_results && rows[0]) ? await this.results(s) : null;
        return { survey: { ...s, isOpen: this.isOpen(s), publicUrl: appUrl(`/s/${s.public_token}`) }, myAnswers: rows[0]?.answers || null, results, canManage: manager };
    }

    private validate(s: any, answers: any) {
        if (!answers || typeof answers !== 'object') throw new AppError('Answers are required', 400);
        const out: Record<string, any> = {};
        for (const q of s.questions as Q[]) {
            const v = answers[q.id];
            const empty = v === undefined || v === null || v === '' || (Array.isArray(v) && !v.length);
            if (empty) {
                if (q.required) throw new AppError(`Please answer: ${q.label}`, 400);
                continue;
            }
            if (q.type === 'single') { if (!q.options!.includes(v)) throw new AppError(`Choose an option for: ${q.label}`, 400); out[q.id] = v; }
            else if (q.type === 'multi') { const arr = (Array.isArray(v) ? v : [v]).filter((x) => q.options!.includes(x)); if (!arr.length && q.required) throw new AppError(`Choose an option for: ${q.label}`, 400); out[q.id] = [...new Set(arr)]; }
            else if (q.type === 'rating') { const n = Number(v); if (!(n >= 1 && n <= 5)) throw new AppError(`Rate 1 to 5: ${q.label}`, 400); out[q.id] = Math.round(n); }
            else if (q.type === 'date') { if (Number.isNaN(Date.parse(String(v)))) throw new AppError(`Choose a date: ${q.label}`, 400); out[q.id] = String(v).slice(0, 10); }
            else out[q.id] = String(v).slice(0, 2000);
        }
        return out;
    }

    async answer(a: Actor, id: string, body: any) {
        const s = await this.raw(a.churchId, id);
        if (!this.isOpen(s)) throw new AppError('This survey is closed', 409);
        const answers = this.validate(s, body.answers);
        const member = await optionalMember(a);
        await pool.query(
            `INSERT INTO survey_responses (survey_id, user_id, member_id, respondent_key, answers) VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (survey_id, respondent_key) DO UPDATE SET answers = EXCLUDED.answers, created_at = NOW()`,
            [id, s.anonymous ? null : a.id, s.anonymous ? null : member, `u:${crypto.createHash('sha256').update(`${id}:${a.id}`).digest('hex').slice(0, 40)}`, JSON.stringify(answers)]
        );
        return this.get(a, id);
    }

    // ---- Public link ---------------------------------------------------------------------
    async publicGet(tok: string) {
        const { rows } = await pool.query(`SELECT s.*, c.name AS church_name, c.logo_url FROM surveys s JOIN churches c ON c.id = s.church_id WHERE s.public_token = $1`, [String(tok).slice(0, 24)]);
        const s = rows[0];
        if (!s || !s.allow_public || s.status === 'draft') throw new AppError('This survey is not available', 404);
        return { title: s.title, description: s.description, kind: s.kind, questions: s.questions, isOpen: this.isOpen(s), church: s.church_name, logoUrl: s.logo_url, anonymous: s.anonymous, showResults: s.show_results };
    }

    async publicAnswer(tok: string, body: any, fingerprint: string) {
        const { rows } = await pool.query(`SELECT * FROM surveys WHERE public_token = $1`, [String(tok).slice(0, 24)]);
        const s = rows[0];
        if (!s || !s.allow_public) throw new AppError('This survey is not available', 404);
        if (!this.isOpen(s)) throw new AppError('This survey is closed', 409);
        const answers = this.validate(s, body.answers);
        const phone = String(body.phone || '').replace(/\D/g, '').slice(-10);
        const key = crypto.createHash('sha256').update(`${s.id}:${phone || fingerprint}`).digest('hex').slice(0, 40);
        let memberId: string | null = null;
        if (phone.length >= 10 && !s.anonymous) {
            const { rows: m } = await pool.query(`SELECT id FROM members WHERE church_id = $1 AND regexp_replace(COALESCE(phone, ''), '\\D', '', 'g') LIKE '%' || $2 AND deleted_at IS NULL LIMIT 1`, [s.church_id, phone]);
            memberId = m[0]?.id || null;
        }
        await pool.query(
            `INSERT INTO survey_responses (survey_id, member_id, respondent_key, answers) VALUES ($1, $2, $3, $4)
             ON CONFLICT (survey_id, respondent_key) DO UPDATE SET answers = EXCLUDED.answers, created_at = NOW()`,
            [s.id, memberId, `p:${key}`, JSON.stringify(answers)]
        );
        return { ok: true, results: s.show_results ? await this.results(s) : null };
    }

    // ---- Results -------------------------------------------------------------------------
    async results(s: any) {
        const { rows } = await pool.query(
            `SELECT r.answers, r.created_at, ${s.anonymous ? 'NULL' : `TRIM(CONCAT(m.first_name, ' ', m.last_name))`} AS name
               FROM survey_responses r LEFT JOIN members m ON m.id = r.member_id WHERE r.survey_id = $1 ORDER BY r.created_at DESC`,
            [s.id]
        );
        const total = rows.length;
        const questions = (s.questions as Q[]).map((q) => {
            if (q.type === 'single' || q.type === 'multi') {
                const counts: Record<string, number> = Object.fromEntries(q.options!.map((o) => [o, 0]));
                for (const r of rows) for (const v of [].concat(r.answers[q.id] ?? [])) if (v in counts) counts[v]++;
                return { ...q, counts, answered: rows.filter((r) => r.answers[q.id] !== undefined).length };
            }
            if (q.type === 'rating') {
                const vals = rows.map((r) => Number(r.answers[q.id])).filter((n) => n >= 1);
                const dist = [1, 2, 3, 4, 5].map((n) => vals.filter((v) => v === n).length);
                return { ...q, average: vals.length ? Math.round((vals.reduce((x, y) => x + y, 0) / vals.length) * 10) / 10 : null, distribution: dist, answered: vals.length };
            }
            const texts = rows.filter((r) => r.answers[q.id]).map((r) => ({ text: r.answers[q.id], name: r.name || null, at: r.created_at }));
            return { ...q, answers: texts.slice(0, 300), answered: texts.length };
        });
        return { total, questions };
    }

    async exportCsv(a: Actor, id: string) {
        await requireCan(a, 'surveys', 'export');
        const s = await this.raw(a.churchId, id);
        const { rows } = await pool.query(
            `SELECT r.answers, r.created_at, ${s.anonymous ? `''` : `TRIM(CONCAT(m.first_name, ' ', m.last_name))`} AS name FROM survey_responses r LEFT JOIN members m ON m.id = r.member_id WHERE r.survey_id = $1 ORDER BY r.created_at`,
            [id]
        );
        const cell = (v: any) => { const t = Array.isArray(v) ? v.join('; ') : String(v ?? ''); return /[",\n]|^[=+\-@]/.test(t) ? `"${t.replace(/^([=+\-@])/, "'$1").replace(/"/g, '""')}"` : t; };
        const qs = s.questions as Q[];
        return [['Answered at', 'Name', ...qs.map((q) => q.label)].map(cell).join(','), ...rows.map((r) => [new Date(r.created_at).toISOString(), r.name, ...qs.map((q) => r.answers[q.id])].map(cell).join(','))].join('\n');
    }

    /** Send the public link by SMS or WhatsApp to members (all, or a group). */
    async send(a: Actor, id: string, body: any) {
        await requireCan(a, 'surveys', 'create');
        await requireCan(a, 'communication', 'create');
        const s = await this.raw(a.churchId, id);
        if (!this.isOpen(s) || !s.allow_public) throw new AppError('Open the survey and allow the public link before sending it', 409);
        const channel = oneOf(body.channel, ['sms', 'whatsapp'] as const, 'Channel');
        const { rows } = await pool.query(
            `SELECT DISTINCT m.id, m.first_name, m.phone FROM members m ${body.groupId ? 'JOIN group_members gm ON gm.member_id = m.id AND gm.group_id = $2' : ''}
              WHERE m.church_id = $1 AND m.deleted_at IS NULL AND COALESCE(m.status, 'active') = 'active' AND m.phone IS NOT NULL AND length(m.phone) >= 7
                AND COALESCE(${channel === 'sms' ? 'm.sms_opt_in' : 'm.whatsapp_opt_in'}, true) = true LIMIT 3000`,
            body.groupId ? [a.churchId, body.groupId] : [a.churchId]
        );
        const link = appUrl(`/s/${s.public_token}`);
        const msg = (text(body.message, 300) || `${s.title} — please take a moment to answer:`) + ` ${link}`;
        let sent = 0;
        let failed = 0;
        for (const m of rows) {
            try {
                const ref = `survey-${s.id.slice(0, 8)}-${m.id.slice(0, 8)}`;
                const r = channel === 'sms' ? await messaging.sendSms(a.churchId, m.phone, msg, { reference: ref, recipientName: m.first_name, userId: a.id, memberId: m.id }) : await messaging.sendWhatsApp(a.churchId, m.phone, msg, { reference: ref, recipientName: m.first_name, userId: a.id });
                if ((r as any)?.success === false) failed++; else sent++;
            } catch (e: any) {
                failed++;
                if (/insufficient|units|balance/i.test(e.message)) { logger.warn('survey send stopped: no units'); break; }
            }
        }
        await pool.query(`UPDATE surveys SET sent_count = sent_count + $1 WHERE id = $2`, [sent, id]);
        await logAction(a, 'send', 'survey', id, `Sent survey link by ${channel} to ${sent} people`, { sent, failed }, 'notification');
        return { sent, failed, recipients: rows.length };
    }
}

export const surveys = new SurveyService();
