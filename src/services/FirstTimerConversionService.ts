// src/services/FirstTimerConversionService.ts
// Automatic first-timer → member conversion by number of visits.
// Settings live in churches.settings.first_timer_auto_conversion.
import { pool } from '@config/database';
import logger from '@config/logger';
import { AppError } from '@utils/AppError';
import { Actor } from '@utils/routeHelpers';
import { notifyPermissionHolders } from '@services/Notify';

export interface ConversionSettings {
    enabled: boolean;
    visitsToMember: number;         // total visits that make someone a member
    visitsToRegular: number;        // visits that mark them a "regular visitor"
    withinDays: number;             // 0 = any time; otherwise visits must fall within N days of the first visit
    ignoreWaitingPeriod: boolean;   // convert even before the conversion period ends
    sendLoginInvite: boolean;       // email the new member a login link
    notifyStaff: boolean;
}

export const DEFAULT_CONVERSION: ConversionSettings = {
    enabled: false,
    visitsToMember: 4,
    visitsToRegular: 3,
    withinDays: 0,
    ignoreWaitingPeriod: true,
    sendLoginInvite: false,
    notifyStaff: true,
};

const clampInt = (v: any, min: number, max: number, d: number) => {
    const n = Math.floor(Number(v));
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : d;
};

class FirstTimerConversionService {
    async get(churchId: string): Promise<ConversionSettings & { conversionPeriodDays: number }> {
        const { rows } = await pool.query(
            `SELECT settings->'first_timer_auto_conversion' AS s, COALESCE((settings->>'first_timer_conversion_days')::int, 90) AS days FROM churches WHERE id = $1`,
            [churchId]
        );
        return { ...DEFAULT_CONVERSION, ...(rows[0]?.s || {}), conversionPeriodDays: rows[0]?.days ?? 90 };
    }

    async save(churchId: string, input: Partial<ConversionSettings> & { conversionPeriodDays?: number }) {
        const cur = await this.get(churchId);
        const next: ConversionSettings = {
            enabled: input.enabled !== undefined ? !!input.enabled : cur.enabled,
            visitsToMember: clampInt(input.visitsToMember, 2, 52, cur.visitsToMember),
            visitsToRegular: clampInt(input.visitsToRegular, 2, 52, cur.visitsToRegular),
            withinDays: clampInt(input.withinDays, 0, 730, cur.withinDays),
            ignoreWaitingPeriod: input.ignoreWaitingPeriod !== undefined ? !!input.ignoreWaitingPeriod : cur.ignoreWaitingPeriod,
            sendLoginInvite: input.sendLoginInvite !== undefined ? !!input.sendLoginInvite : cur.sendLoginInvite,
            notifyStaff: input.notifyStaff !== undefined ? !!input.notifyStaff : cur.notifyStaff,
        };
        if (next.visitsToRegular >= next.visitsToMember) next.visitsToRegular = Math.max(2, next.visitsToMember - 1);
        const days = input.conversionPeriodDays !== undefined ? clampInt(input.conversionPeriodDays, 0, 730, cur.conversionPeriodDays) : cur.conversionPeriodDays;
        await pool.query(
            `UPDATE churches SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object('first_timer_auto_conversion', $2::jsonb, 'first_timer_conversion_days', $3::int), updated_at = NOW()
              WHERE id = $1`,
            [churchId, JSON.stringify(next), days]
        );
        return { ...next, conversionPeriodDays: days };
    }

    /** After a visit is recorded. Returns what happened. */
    async afterVisit(churchId: string, firstTimerId: string, actorUserId?: string): Promise<{ action: 'none' | 'regular' | 'converted'; memberId?: string }> {
        const s = await this.get(churchId);
        const { rows } = await pool.query(`SELECT * FROM first_timers WHERE id = $1 AND church_id = $2`, [firstTimerId, churchId]);
        const ft = rows[0];
        if (!ft || ft.status === 'converted') return { action: 'none' };
        const visits = Number(ft.visit_count || 0);
        if (s.withinDays > 0 && ft.first_visit_date) {
            const age = (Date.now() - new Date(ft.first_visit_date).getTime()) / 86_400_000;
            if (age > s.withinDays) return { action: 'none' };
        }
        if (s.enabled && visits >= s.visitsToMember) {
            try {
                // eslint-disable-next-line @typescript-eslint/no-var-requires
                const { FirstTimerService } = require('@services/FirstTimerService');
                const svc = new FirstTimerService();
                const out = await svc.convertToMember(firstTimerId, churchId, { additionalData: { notes: `Automatically converted after ${visits} visits` } }, actorUserId, { skipEligibility: s.ignoreWaitingPeriod });
                const memberId = out.member.id as string;
                if (s.notifyStaff) {
                    await notifyPermissionHolders(churchId, ['admin', 'super_admin', 'pastor', 'follow_up_leader'], 'First timer became a member',
                        `${ft.first_name} ${ft.last_name} reached ${visits} visits and is now a member.`, `/members/${memberId}`);
                }
                if (s.sendLoginInvite && ft.email) {
                    // eslint-disable-next-line @typescript-eslint/no-var-requires
                    const { accountInvites } = require('@services/AccountInviteService');
                    const owner = actorUserId || (await pool.query(`SELECT id FROM users WHERE church_id = $1 AND role IN ('super_admin','admin') AND deleted_at IS NULL ORDER BY created_at LIMIT 1`, [churchId])).rows[0]?.id;
                    if (owner) {
                        await accountInvites.invite({ id: owner, churchId, role: 'admin', email: null } as Actor, [memberId], ['email']).catch((e: any) => logger.warn(`auto-conversion invite failed: ${e.message}`));
                    }
                }
                return { action: 'converted', memberId };
            } catch (e: any) {
                logger.warn(`Auto-conversion of first timer ${firstTimerId} skipped: ${e.message}`);
                return { action: 'none' };
            }
        }
        if (visits >= s.visitsToRegular && ft.status === 'new') {
            await pool.query(`UPDATE first_timers SET status = 'regular_visitor', updated_at = NOW() WHERE id = $1`, [firstTimerId]);
            return { action: 'regular' };
        }
        return { action: 'none' };
    }

    /** Nightly: convert anyone who already qualifies (e.g. after the settings change). */
    async sweepAll(): Promise<number> {
        const { rows } = await pool.query(
            `SELECT ft.id, ft.church_id FROM first_timers ft JOIN churches c ON c.id = ft.church_id
              WHERE COALESCE((c.settings->'first_timer_auto_conversion'->>'enabled')::boolean, false) = true
                AND ft.status <> 'converted'
                AND ft.visit_count >= COALESCE((c.settings->'first_timer_auto_conversion'->>'visitsToMember')::int, 4)
              LIMIT 500`
        ).catch(() => ({ rows: [] as any[] }));
        let n = 0;
        for (const r of rows) {
            const out = await this.afterVisit(r.church_id, r.id);
            if (out.action === 'converted') n++;
        }
        return n;
    }

    /** People close to conversion, for the dashboard card. */
    async nearlyMembers(churchId: string) {
        const s = await this.get(churchId);
        const { rows } = await pool.query(
            `SELECT id, first_name, last_name, phone, email, visit_count, last_visit_date, status FROM first_timers
              WHERE church_id = $1 AND status <> 'converted' AND visit_count >= GREATEST($2::int - 2, 1)
              ORDER BY visit_count DESC, last_visit_date DESC NULLS LAST LIMIT 50`,
            [churchId, s.visitsToMember]
        ).catch((e) => {
            if (e.code === '42P01') throw new AppError('First timers are not set up for this church yet', 400);
            throw e;
        });
        return { settings: s, people: rows.map((r) => ({ ...r, visits_to_go: Math.max(0, s.visitsToMember - Number(r.visit_count)) })) };
    }
}

export const firstTimerConversion = new FirstTimerConversionService();
