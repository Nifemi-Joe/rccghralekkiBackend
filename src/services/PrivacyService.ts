// src/services/PrivacyService.ts
// Data protection controls for the Nigeria Data Protection Act 2023 (NDPA) and
// UK/EU GDPR:
//   • consent capture per purpose with history (NDPA s.26, GDPR Art. 7)
//   • data subject requests with a 30-day clock (NDPA s.34-38, GDPR Art. 12)
//   • right of access / portability: machine-readable export (Art. 15, 20)
//   • right to erasure via irreversible anonymisation (Art. 17), maker-checked
//   • record of processing activities (Art. 30)
//   • retention: audit log + stale first-timer purge (storage limitation)
import { sessionService } from '@services/SessionService';
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';

export const CONSENT_PURPOSES = [
    { key: 'sms', label: 'SMS messages', column: 'sms_opt_in' },
    { key: 'email', label: 'Email messages', column: 'email_opt_in' },
    { key: 'whatsapp', label: 'WhatsApp messages', column: 'whatsapp_opt_in' },
    { key: 'photo', label: 'Photos / media use', column: null },
    { key: 'data_processing', label: 'Church membership records', column: null },
];

export const PROCESSING_REGISTER = [
    { activity: 'Membership administration', data: 'Name, contact details, date of birth, marital status, address, family links', lawfulBasis: 'Legitimate interests / consent (membership form)', retention: 'While a member + 2 years', recipients: 'Pastors, admins, authorised staff' },
    { activity: 'Attendance & pastoral care', data: 'Check-ins, absence notices and reasons, follow-up notes', lawfulBasis: 'Legitimate interests (pastoral care)', retention: '3 years', recipients: 'Pastors, group/department leaders, follow-up team' },
    { activity: 'First-timer follow-up', data: 'Name, phone, email, how they heard, prayer requests', lawfulBasis: 'Consent (visitor card)', retention: '2 years after last contact unless converted', recipients: 'Follow-up team, pastors' },
    { activity: 'Giving & finance', data: 'Donor name, amounts, dates, payment method', lawfulBasis: 'Legal obligation (financial records) / legitimate interests', retention: '6 years (tax & audit)', recipients: 'Finance team, auditors' },
    { activity: 'Communications', data: 'Phone, email, message content and delivery status', lawfulBasis: 'Consent (per channel opt-in)', retention: '1 year', recipients: 'Communications team; processors: Zoho CPaaS (email/WhatsApp/voice), Zoho Campaigns (newsletters), Sendchamp (SMS)' },
    { activity: 'Celebrations', data: 'Date of birth, wedding anniversary', lawfulBasis: 'Consent', retention: 'While a member', recipients: 'Pastors, admins, group leaders' },
    { activity: 'Backups & accounting', data: 'Full church records (encrypted backups); giving & expense amounts and dates', lawfulBasis: 'Legal obligation (financial records) / legitimate interests (business continuity)', retention: 'Backups per WorkDrive retention (recommend 90 days); accounting 6 years', recipients: 'Administrators, finance team; processors: Zoho WorkDrive, Zoho Books' },
    { activity: 'Security & audit', data: 'User actions, IP address, device', lawfulBasis: 'Legal obligation / legitimate interests (security)', retention: 'Per retention setting (default 3 years)', recipients: 'Administrators' },
];

export interface RetentionSettings {
    auditLogDays: number;
    staleFirstTimerDays: number;
    anonymiseStaleFirstTimers: boolean;
    smsHistoryDays: number;
    dpoName?: string;
    dpoEmail?: string;
    privacyNoticeUrl?: string;
}

const DEFAULT_RETENTION: RetentionSettings = {
    auditLogDays: 1095,
    staleFirstTimerDays: 730,
    anonymiseStaleFirstTimers: false,
    smsHistoryDays: 365,
};

export class PrivacyService {
    async getRetention(churchId: string): Promise<RetentionSettings> {
        const { rows } = await pool.query(`SELECT settings FROM churches WHERE id = $1`, [churchId]);
        return { ...DEFAULT_RETENTION, ...(rows[0]?.settings?.privacy || {}) };
    }

    async saveRetention(churchId: string, input: Partial<RetentionSettings>) {
        const current = await this.getRetention(churchId);
        const next: RetentionSettings = {
            ...current,
            auditLogDays: Math.max(365, Math.min(3650, Number(input.auditLogDays ?? current.auditLogDays) || current.auditLogDays)),
            staleFirstTimerDays: Math.max(180, Math.min(3650, Number(input.staleFirstTimerDays ?? current.staleFirstTimerDays) || current.staleFirstTimerDays)),
            anonymiseStaleFirstTimers: input.anonymiseStaleFirstTimers ?? current.anonymiseStaleFirstTimers,
            smsHistoryDays: Math.max(30, Math.min(3650, Number(input.smsHistoryDays ?? current.smsHistoryDays) || current.smsHistoryDays)),
            dpoName: (input.dpoName ?? current.dpoName)?.toString().slice(0, 200),
            dpoEmail: (input.dpoEmail ?? current.dpoEmail)?.toString().slice(0, 200),
            privacyNoticeUrl: (input.privacyNoticeUrl ?? current.privacyNoticeUrl)?.toString().slice(0, 500),
        };
        await pool.query(
            `UPDATE churches SET settings = jsonb_set(COALESCE(settings, '{}'::jsonb), '{privacy}', $2::jsonb, true) WHERE id = $1`,
            [churchId, JSON.stringify(next)]
        );
        return next;
    }

    async overview(churchId: string) {
        const [dsr, consent, retention] = await Promise.all([
            pool.query(
                `SELECT status, COUNT(*)::int AS count, COUNT(*) FILTER (WHERE due_at < NOW() AND status IN ('received', 'in_progress'))::int AS overdue
                 FROM data_subject_requests WHERE church_id = $1 GROUP BY status`, [churchId]),
            pool.query(
                `SELECT COUNT(*)::int AS members,
                        COUNT(*) FILTER (WHERE COALESCE(sms_opt_in, true) = false)::int AS sms_opt_out,
                        COUNT(*) FILTER (WHERE COALESCE(email_opt_in, true) = false)::int AS email_opt_out,
                        COUNT(*) FILTER (WHERE COALESCE(whatsapp_opt_in, true) = false)::int AS whatsapp_opt_out,
                        COUNT(*) FILTER (WHERE anonymized_at IS NOT NULL)::int AS anonymised
                 FROM members WHERE church_id = $1`, [churchId]),
            this.getRetention(churchId),
        ]);
        return {
            requests: dsr.rows,
            overdueRequests: dsr.rows.reduce((a, r) => a + r.overdue, 0),
            consent: consent.rows[0],
            retention,
            processingRegister: PROCESSING_REGISTER,
            purposes: CONSENT_PURPOSES.map(({ key, label }) => ({ key, label })),
            processors: [
                { name: 'Zoho Corporation (Zoho CPaaS)', purpose: 'Transactional email, WhatsApp & voice delivery', location: `Zoho ${(process.env.ZOHO_DC || 'us').toUpperCase()} data centre`, transferSafeguard: 'Standard contractual clauses / Zoho Data Processing Addendum' },
                { name: 'Zoho Corporation (Zoho Campaigns)', purpose: 'Newsletters & announcements (email, first & last name only)', location: `Zoho ${(process.env.ZOHO_DC || 'us').toUpperCase()} data centre`, transferSafeguard: 'Standard contractual clauses / Zoho Data Processing Addendum' },
                { name: 'Zoho Corporation (Zoho Books)', purpose: 'Accounting entries (amounts, dates, references; donor names off by default)', location: `Zoho ${(process.env.ZOHO_DC || 'us').toUpperCase()} data centre`, transferSafeguard: 'Standard contractual clauses / Zoho Data Processing Addendum' },
                { name: 'Zoho Corporation (Zoho WorkDrive)', purpose: 'Encrypted backups (AES-256, key held by the church) & church documents', location: `Zoho ${(process.env.ZOHO_DC || 'us').toUpperCase()} data centre`, transferSafeguard: 'Standard contractual clauses / Zoho Data Processing Addendum' },
                { name: 'Sendchamp', purpose: 'SMS delivery (and WhatsApp/voice fallback)', location: 'Nigeria' },
                { name: 'Brevo', purpose: 'Email delivery (fallback only)', location: 'EU (France)' },
                { name: 'Paystack', purpose: 'Payments', location: 'Nigeria' },
                { name: 'Neon / Render', purpose: 'Database & hosting', location: 'Configure per deployment region' },
            ],
        };
    }

    // ------------------------------------------------------------------
    // Consent
    // ------------------------------------------------------------------
    async recordConsent(churchId: string, memberId: string, purpose: string, granted: boolean, meta: { source?: string; userId?: string; ip?: string }) {
        const def = CONSENT_PURPOSES.find((p) => p.key === purpose);
        if (!def) throw new AppError('Unknown consent purpose', 400);
        const { rowCount } = await pool.query(`SELECT 1 FROM members WHERE id = $1 AND church_id = $2`, [memberId, churchId]);
        if (!rowCount) throw new AppError('Member not found', 404);
        await pool.query(
            `INSERT INTO consent_records (church_id, member_id, purpose, granted, source, ip_address, recorded_by) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
            [churchId, memberId, purpose, granted, meta.source || 'admin', meta.ip?.slice(0, 64) || null, meta.userId || null]
        );
        if (def.column) await pool.query(`UPDATE members SET ${def.column} = $3 WHERE id = $1 AND church_id = $2`, [memberId, churchId, granted]);
        return this.memberConsents(churchId, memberId);
    }

    async memberConsents(churchId: string, memberId: string) {
        const { rows: current } = await pool.query(
            `SELECT COALESCE(sms_opt_in, true) AS sms, COALESCE(email_opt_in, true) AS email, COALESCE(whatsapp_opt_in, true) AS whatsapp FROM members WHERE id = $1 AND church_id = $2`,
            [memberId, churchId]
        );
        const { rows: history } = await pool.query(
            `SELECT c.purpose, c.granted, c.source, c.created_at, u.first_name || ' ' || u.last_name AS recorded_by_name
             FROM consent_records c LEFT JOIN users u ON u.id = c.recorded_by
             WHERE c.church_id = $1 AND c.member_id = $2 ORDER BY c.created_at DESC LIMIT 100`,
            [churchId, memberId]
        );
        const latest: Record<string, boolean | null> = {};
        for (const p of CONSENT_PURPOSES) {
            const h = history.find((x) => x.purpose === p.key);
            latest[p.key] = p.column ? current[0]?.[p.key] ?? true : h ? h.granted : null;
        }
        return { current: latest, history };
    }

    // ------------------------------------------------------------------
    // Data subject requests
    // ------------------------------------------------------------------
    async createRequest(churchId: string, input: any, createdBy?: string) {
        const types = ['access', 'rectification', 'erasure', 'portability', 'objection', 'restriction'];
        if (!types.includes(input.requestType)) throw new AppError('Invalid request type', 400);
        if (!input.memberId && !input.subjectEmail && !input.subjectPhone) throw new AppError('Provide the member or their email/phone so we can verify identity', 400);
        const { rows } = await pool.query(
            `INSERT INTO data_subject_requests (church_id, member_id, subject_name, subject_email, subject_phone, request_type, details, due_at, created_by)
             VALUES ($1,$2,$3,$4,$5,$6,$7, NOW() + INTERVAL '30 days', $8) RETURNING *`,
            [churchId, input.memberId || null, input.subjectName?.slice(0, 200) || null, input.subjectEmail?.slice(0, 200) || null,
             input.subjectPhone?.slice(0, 50) || null, input.requestType, input.details?.slice(0, 2000) || null, createdBy || null]
        );
        // Tell the people who must act within the statutory window
        await pool.query(
            `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url)
             SELECT $1, id, 'privacy_request', 'New data protection request', $2, 'navigate', '/privacy'
             FROM users WHERE church_id = $1 AND role IN ('admin', 'super_admin', 'pastor')`,
            [churchId, `A ${input.requestType} request was received and must be completed within 30 days.`]
        ).catch(() => undefined);
        return rows[0];
    }

    async listRequests(churchId: string, status?: string) {
        const { rows } = await pool.query(
            `SELECT r.*, m.first_name, m.last_name, u.first_name AS handler_first, u.last_name AS handler_last,
                    (r.due_at < NOW() AND r.status IN ('received', 'in_progress')) AS overdue
             FROM data_subject_requests r
             LEFT JOIN members m ON m.id = r.member_id
             LEFT JOIN users u ON u.id = r.handled_by
             WHERE r.church_id = $1 AND ($2::text IS NULL OR r.status = $2)
             ORDER BY (r.status IN ('received', 'in_progress')) DESC, r.due_at ASC LIMIT 300`,
            [churchId, status || null]
        );
        return rows;
    }

    async updateRequest(churchId: string, id: string, data: { status?: string; resolutionNote?: string; memberId?: string }, userId: string) {
        if (data.status && !['received', 'in_progress', 'completed', 'rejected'].includes(data.status)) throw new AppError('Invalid status', 400);
        const { rows } = await pool.query(
            `UPDATE data_subject_requests SET status = COALESCE($3, status), resolution_note = COALESCE($4, resolution_note),
                    member_id = COALESCE($5, member_id), handled_by = $6,
                    completed_at = CASE WHEN $3 IN ('completed', 'rejected') THEN NOW() ELSE completed_at END, updated_at = NOW()
             WHERE id = $1 AND church_id = $2 RETURNING *`,
            [id, churchId, data.status || null, data.resolutionNote?.slice(0, 2000) || null, data.memberId || null, userId]
        );
        if (!rows[0]) throw new AppError('Request not found', 404);
        return rows[0];
    }

    // ------------------------------------------------------------------
    // Right of access / portability
    // ------------------------------------------------------------------
    async exportMemberData(churchId: string, memberId: string) {
        const one = async (sql: string, params: any[]) => (await pool.query(sql, params).catch(() => ({ rows: [] as any[] }))).rows;
        const [member] = await one(`SELECT * FROM members WHERE id = $1 AND church_id = $2`, [memberId, churchId]);
        if (!member) throw new AppError('Member not found', 404);
        const phoneTail = (member.phone || '').replace(/\D/g, '').slice(-10);
        const [groups, family, attendance, giving, messages, consents, absences, flags, firstTimer] = await Promise.all([
            one(`SELECT g.name, gm.role, gm.joined_at FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.member_id = $1`, [memberId]),
            one(`SELECT f.name, m.family_role FROM members m LEFT JOIN families f ON f.id = m.family_id WHERE m.id = $1`, [memberId]),
            one(`SELECT e.name AS event, ei.instance_date, a.checkin_time, a.checkin_type FROM attendance a
                 JOIN event_instances ei ON ei.id = a.event_instance_id JOIN events e ON e.id = ei.event_id
                 WHERE a.member_id = $1 ORDER BY a.checkin_time DESC LIMIT 2000`, [memberId]),
            one(`SELECT transaction_type, amount, transaction_date, payment_method, description FROM transactions
                 WHERE member_id = $1 AND church_id = $2 ORDER BY transaction_date DESC`, [memberId, churchId]),
            one(`SELECT message, delivery_status, created_at FROM sms_messages WHERE church_id = $1
                 AND (member_id = $2 OR (LENGTH($3) = 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = $3))
                 ORDER BY created_at DESC LIMIT 500`, [churchId, memberId, phoneTail]),
            one(`SELECT purpose, granted, source, created_at FROM consent_records WHERE member_id = $1 ORDER BY created_at DESC`, [memberId]),
            one(`SELECT e.name AS event, n.reason_category, n.reason, n.created_at FROM event_absence_notices n JOIN events e ON e.id = n.event_id WHERE n.member_id = $1`, [memberId]),
            one(`SELECT flag_type, status, notes, created_at FROM attendance_flags WHERE member_id = $1`, [memberId]),
            one(`SELECT first_visit_date, how_did_you_hear, interests, prayer_request, follow_up_status, notes FROM first_timers WHERE converted_to_member_id = $1`, [memberId]),
        ]);
        const { qr_code, ...profile } = member;
        return {
            exportedAt: new Date().toISOString(),
            format: 'NDPA/GDPR subject access export (JSON)',
            controller: (await one(`SELECT name, email, phone FROM churches WHERE id = $1`, [churchId]))[0],
            profile,
            groups,
            family: family[0] || null,
            attendance,
            giving,
            communications: messages,
            consents,
            absenceNotices: absences,
            pastoralFlags: flags,
            firstTimerRecord: firstTimer[0] || null,
            processingRegister: PROCESSING_REGISTER,
        };
    }

    // ------------------------------------------------------------------
    // Right to erasure — irreversible anonymisation. Financial records are kept
    // (legal obligation) but detached from the person.
    // ------------------------------------------------------------------
    async eraseMember(churchId: string, memberId: string, userId: string, requestId?: string) {
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            const { rows } = await client.query(`SELECT id, email, phone FROM members WHERE id = $1 AND church_id = $2 FOR UPDATE`, [memberId, churchId]);
            if (!rows[0]) throw new AppError('Member not found', 404);
            const phoneTail = (rows[0].phone || '').replace(/\D/g, '').slice(-10);
            const email = rows[0].email;

            // Only touch columns that exist in this deployment's members table
            const { rows: cols } = await client.query(
                `SELECT column_name FROM information_schema.columns WHERE table_name = 'members' AND table_schema = current_schema()`
            );
            const have = new Set(cols.map((c: any) => c.column_name));
            const wipe: Record<string, string> = {
                first_name: `'Erased'`, last_name: `'Member'`, email: 'NULL', phone: 'NULL', alternate_phone: 'NULL', date_of_birth: 'NULL',
                wedding_anniversary: 'NULL', address: 'NULL', address_line1: 'NULL', address_line2: 'NULL', city: 'NULL', state: 'NULL',
                postal_code: 'NULL', occupation: 'NULL', employer: 'NULL', notes: 'NULL', profile_image_url: 'NULL', family_id: 'NULL',
                emergency_contact_name: 'NULL', emergency_contact_phone: 'NULL', sms_opt_in: 'false', email_opt_in: 'false',
                whatsapp_opt_in: 'false', status: `'inactive'`, anonymized_at: 'NOW()', deleted_at: 'COALESCE(deleted_at, NOW())', updated_at: 'NOW()',
            };
            const sets = Object.entries(wipe).filter(([c]) => have.has(c)).map(([c, v]) => `${c} = ${v}`);
            await client.query(`UPDATE members SET ${sets.join(', ')} WHERE id = $1`, [memberId]);
            const steps = [
                [`DELETE FROM group_members WHERE member_id = $1`, [memberId]],
                [`UPDATE attendance SET member_id = NULL, guest_name = NULL, guest_email = NULL, guest_phone = NULL, notes = NULL WHERE member_id = $1`, [memberId]],
                [`UPDATE transactions SET member_id = NULL, donor_name = NULL WHERE member_id = $1`, [memberId]],
                [`UPDATE event_absence_notices SET member_id = NULL, person_name = 'Erased', person_phone = NULL, person_email = NULL, reason = NULL WHERE member_id = $1`, [memberId]],
                [`DELETE FROM attendance_flags WHERE member_id = $1`, [memberId]],
                [`UPDATE sms_messages SET phone_number = 'erased', recipient_name = NULL, message = '[erased]' WHERE church_id = $1 AND (member_id = $2 OR (LENGTH($3) = 10 AND RIGHT(REGEXP_REPLACE(phone_number, '\\D', '', 'g'), 10) = $3))`, [churchId, memberId, phoneTail]],
                [`UPDATE first_timers SET first_name = 'Erased', last_name = 'Visitor', email = NULL, phone = NULL, address = NULL, prayer_request = NULL, notes = NULL WHERE converted_to_member_id = $1`, [memberId]],
                [`UPDATE event_registrations SET guest_name = NULL, guest_email = NULL, guest_phone = NULL WHERE member_id = $1`, [memberId]],
                [`UPDATE users SET member_id = NULL WHERE member_id = $1`, [memberId]],
                // Online gifts: the amounts stay (accounting records) but the giver is no longer identifiable
                [`UPDATE giving_payments SET member_id = NULL, donor_name = NULL, donor_email = 'erased@invalid', donor_phone = NULL, note = NULL, is_anonymous = true
                   WHERE church_id = $1 AND (member_id = $2 OR (LENGTH(COALESCE($3, '')) > 3 AND LOWER(donor_email) = LOWER($3)))`, [churchId, memberId, email || '']],
            ] as Array<[string, any[]]>;
            for (const [sql, params] of steps) {
                // Each step is isolated with a savepoint so a missing optional table doesn't abort the erasure
                await client.query('SAVEPOINT s');
                try {
                    await client.query(sql, params);
                    await client.query('RELEASE SAVEPOINT s');
                } catch (error: any) {
                    await client.query('ROLLBACK TO SAVEPOINT s');
                    logger.warn(`Erasure step skipped: ${error.message}`);
                }
            }
            if (email) {
                await client.query('SAVEPOINT s');
                try {
                    await client.query(`UPDATE emails SET to_email = 'erased@invalid', to_name = NULL WHERE church_id = $1 AND LOWER(to_email) = LOWER($2)`, [churchId, email]);
                    await client.query('RELEASE SAVEPOINT s');
                } catch {
                    await client.query('ROLLBACK TO SAVEPOINT s');
                }
            }
            if (requestId) {
                await client.query(
                    `UPDATE data_subject_requests SET status = 'completed', completed_at = NOW(), handled_by = $3,
                        resolution_note = COALESCE(resolution_note, '') || ' Personal data anonymised.' WHERE id = $1 AND church_id = $2`,
                    [requestId, churchId, userId]
                );
            }
            await client.query('COMMIT');
            return { erased: true, memberId };
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }
    }

    // ------------------------------------------------------------------
    // Retention job (storage limitation)
    // ------------------------------------------------------------------
    async applyRetention(churchId: string) {
        const r = await this.getRetention(churchId);
        const client = await pool.connect();
        let auditPurged = 0;
        try {
            await client.query('BEGIN');
            await client.query(`SET LOCAL app.allow_audit_purge = 'on'`);
            const res = await client.query(`DELETE FROM audit_logs WHERE church_id = $1 AND created_at < NOW() - ($2 || ' days')::interval`, [churchId, String(r.auditLogDays)]);
            auditPurged = res.rowCount || 0;
            await client.query('COMMIT');
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            logger.warn('Audit retention purge failed', error);
        } finally {
            client.release();
        }
        let firstTimers = 0;
        if (r.anonymiseStaleFirstTimers) {
            const res = await pool.query(
                `UPDATE first_timers SET first_name = 'Erased', last_name = 'Visitor', email = NULL, phone = NULL, address = NULL,
                        prayer_request = NULL, notes = NULL, status = 'inactive', updated_at = NOW()
                 WHERE church_id = $1 AND status <> 'converted' AND first_name <> 'Erased'
                   AND COALESCE(last_visit_date, first_visit_date) < CURRENT_DATE - ($2 || ' days')::interval`,
                [churchId, String(r.staleFirstTimerDays)]
            ).catch(() => ({ rowCount: 0 }));
            firstTimers = res.rowCount || 0;
        }
        const sms = await pool.query(
            `UPDATE sms_messages SET message = '[expired]' WHERE church_id = $1 AND created_at < NOW() - ($2 || ' days')::interval AND message <> '[expired]'`,
            [churchId, String(r.smsHistoryDays)]
        ).catch(() => ({ rowCount: 0 }));
        // WhatsApp history follows the same period as SMS
        const whatsapp = await pool.query(
            `UPDATE whatsapp_messages SET content = '[expired]' WHERE church_id = $1 AND created_at < NOW() - ($2 || ' days')::interval AND content IS DISTINCT FROM '[expired]'`,
            [churchId, String(r.smsHistoryDays)]
        ).catch(() => ({ rowCount: 0 }));
        // In-app notifications: read ones after 12 months, all after 24
        const notifications = await pool.query(
            `DELETE FROM notifications WHERE church_id = $1
               AND ((is_read = true AND created_at < NOW() - INTERVAL '12 months') OR created_at < NOW() - INTERVAL '24 months')`,
            [churchId]
        ).catch(() => ({ rowCount: 0 }));
        // Phones that haven't opened the app for 6 months
        const devices = await pool.query(
            `DELETE FROM device_push_tokens WHERE church_id = $1 AND last_seen_at < NOW() - INTERVAL '180 days'`,
            [churchId]
        ).catch(() => ({ rowCount: 0 }));
        return {
            auditPurged,
            firstTimersAnonymised: firstTimers,
            smsRedacted: sms.rowCount || 0,
            whatsappRedacted: whatsapp.rowCount || 0,
            notificationsDeleted: notifications.rowCount || 0,
            devicesRemoved: devices.rowCount || 0,
        };
    }

    /** The last retention runs, newest first (evidence for the monthly report). */
    async retentionRuns(churchId: string, limit = 30) {
        const { rows } = await pool.query(
            `SELECT id, started_at, finished_at, status, details, error FROM retention_runs
              WHERE church_id = $1 OR church_id IS NULL ORDER BY started_at DESC LIMIT $2`,
            [churchId, Math.min(100, limit)]
        );
        return rows;
    }

    /** Runs retention for one church and records the run. */
    async applyRetentionLogged(churchId: string) {
        const { rows } = await pool.query(`INSERT INTO retention_runs (church_id) VALUES ($1) RETURNING id`, [churchId]);
        try {
            const details = await this.applyRetention(churchId);
            await pool.query(`UPDATE retention_runs SET status = 'success', finished_at = NOW(), details = $2 WHERE id = $1`, [rows[0].id, JSON.stringify(details)]);
            return details;
        } catch (error) {
            await pool.query(`UPDATE retention_runs SET status = 'failed', finished_at = NOW(), error = $2 WHERE id = $1`, [rows[0].id, String((error as Error).message).slice(0, 500)]);
            throw error;
        }
    }

    async applyRetentionAll() {
        const { rows } = await pool.query(`SELECT id FROM churches WHERE deleted_at IS NULL`);
        for (const { id } of rows) {
            try {
                await this.applyRetentionLogged(id);
            } catch (error) {
                logger.error(`Retention failed for ${id}`, error);
            }
        }
        // Platform-wide housekeeping: sessions that ended over 30 days ago
        const { rows: run } = await pool.query(`INSERT INTO retention_runs (church_id) VALUES (NULL) RETURNING id`);
        try {
            const sessionsPurged = await sessionService.purgeOld();
            await pool.query(`UPDATE retention_runs SET status = 'success', finished_at = NOW(), details = $2 WHERE id = $1`, [run[0].id, JSON.stringify({ sessionsPurged })]);
        } catch (error) {
            await pool.query(`UPDATE retention_runs SET status = 'failed', finished_at = NOW(), error = $2 WHERE id = $1`, [run[0].id, String((error as Error).message).slice(0, 500)]);
        }
    }
}

export const privacyService = new PrivacyService();
