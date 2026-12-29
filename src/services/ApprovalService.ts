// src/services/ApprovalService.ts
// Maker-checker (four-eyes) control. Sensitive operations are captured as an
// approval request and only executed once a *different* user holding the
// `approve` permission on the module signs them off.
import { Request, Response, NextFunction, RequestHandler } from 'express';
import { pool } from '@config/database';
import logger from '@config/logger';
import { Module } from '@config/permissions';
import { redact } from '@config/security';
import { accessControl } from '@services/AccessControlService';
import { AppError } from '@utils/AppError';

export interface ApprovalActionDef {
    key: string;
    module: Module;
    label: string;
    description: string;
    defaultEnabled: boolean;
    summarize: (req: Request) => string;
    amount?: (req: Request) => number | undefined;
    handler: RequestHandler;
}

const registry = new Map<string, ApprovalActionDef>();

export const listApprovalActions = () =>
    [...registry.values()].map(({ key, module, label, description, defaultEnabled }) => ({
        key, module, label, description, defaultEnabled, supportsThreshold: !!registry.get(key)?.amount,
    }));

const toNumber = (v: any): number | undefined => {
    const n = typeof v === 'string' ? parseFloat(v) : typeof v === 'number' ? v : NaN;
    return Number.isFinite(n) ? n : undefined;
};

/** Sum the money involved in typical finance payloads. */
export const amountFromBody = (req: Request): number | undefined => {
    const b = req.body || {};
    const direct = toNumber(b.amount ?? b.totalAmount ?? b.total_amount);
    if (direct !== undefined) return Math.abs(direct);
    const items = b.items || b.offerings || b.entries;
    if (Array.isArray(items)) {
        return items.reduce((sum: number, i: any) => sum + Math.abs(toNumber(i?.amount) || 0), 0);
    }
    return undefined;
};

interface Policy {
    enabled: boolean;
    threshold_amount: number | null;
    exempt_roles: string[];
}

export class ApprovalService {
    async getPolicy(churchId: string, def: ApprovalActionDef): Promise<Policy> {
        const { rows } = await pool.query(
            `SELECT enabled, threshold_amount, exempt_roles FROM approval_policies WHERE church_id = $1 AND action_key = $2`,
            [churchId, def.key]
        );
        if (!rows[0]) return { enabled: def.defaultEnabled, threshold_amount: null, exempt_roles: [] };
        return {
            enabled: rows[0].enabled,
            threshold_amount: rows[0].threshold_amount !== null ? parseFloat(rows[0].threshold_amount) : null,
            exempt_roles: rows[0].exempt_roles || [],
        };
    }

    async listPolicies(churchId: string) {
        const { rows } = await pool.query(`SELECT * FROM approval_policies WHERE church_id = $1`, [churchId]);
        return listApprovalActions().map((a) => {
            const row = rows.find((r) => r.action_key === a.key);
            return {
                ...a,
                enabled: row ? row.enabled : a.defaultEnabled,
                thresholdAmount: row?.threshold_amount !== undefined && row?.threshold_amount !== null ? parseFloat(row.threshold_amount) : null,
                exemptRoles: row?.exempt_roles || [],
            };
        });
    }

    async savePolicy(churchId: string, key: string, data: { enabled: boolean; thresholdAmount?: number | null; exemptRoles?: string[] }, userId: string) {
        if (!registry.has(key)) throw new AppError('Unknown approval action', 400);
        await pool.query(
            `INSERT INTO approval_policies (church_id, action_key, enabled, threshold_amount, exempt_roles, updated_by)
             VALUES ($1,$2,$3,$4,$5,$6)
             ON CONFLICT (church_id, action_key) DO UPDATE SET enabled = EXCLUDED.enabled,
                threshold_amount = EXCLUDED.threshold_amount, exempt_roles = EXCLUDED.exempt_roles,
                updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
            [churchId, key, data.enabled, data.thresholdAmount ?? null, data.exemptRoles || [], userId]
        );
    }

    async submit(req: Request, def: ApprovalActionDef, amount?: number) {
        const user = req.user as any;
        const payload = {
            method: req.method,
            path: req.originalUrl.split('?')[0],
            params: req.params,
            query: req.query,
            body: req.body,
            user: { id: user.id, email: user.email, churchId: user.churchId, role: user.role, first_name: user.first_name, last_name: user.last_name },
            ip: req.ip,
        };
        const makerName = `${user.first_name || ''} ${user.last_name || ''}`.trim() || user.email;
        const { rows } = await pool.query(
            `INSERT INTO approval_requests (church_id, action_key, module, summary, amount, payload, maker_id, maker_name, maker_note, expires_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9, NOW() + INTERVAL '14 days')
             RETURNING id, summary, status, created_at`,
            [user.churchId, def.key, def.module, def.summarize(req), amount ?? null, JSON.stringify(payload), user.id, makerName,
             typeof req.body?.approvalNote === 'string' ? req.body.approvalNote.slice(0, 500) : null]
        );
        const request = rows[0];

        // Tell the checkers
        try {
            const approvers = await accessControl.getApprovers(user.churchId, def.module, user.id);
            for (const a of approvers) {
                await pool.query(
                    `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url, entity_type, entity_id, data, actor_id, actor_name)
                     VALUES ($1,$2,'approval_requested',$3,$4,'navigate','/approvals','approval_request',$5,$6,$7,$8)`,
                    [user.churchId, a.id, 'Approval needed', `${makerName} requested: ${request.summary}`, request.id,
                     JSON.stringify({ actionKey: def.key, amount }), user.id, makerName]
                );
            }
        } catch (error) {
            logger.warn('Could not notify approvers', error);
        }
        return request;
    }

    async list(churchId: string, filters: { status?: string; module?: string; mine?: string; page?: number; limit?: number }, userId: string) {
        const where: string[] = ['church_id = $1'];
        const values: any[] = [churchId];
        if (filters.status) { values.push(filters.status); where.push(`status = $${values.length}`); }
        if (filters.module) { values.push(filters.module); where.push(`module = $${values.length}`); }
        if (filters.mine === 'true') { values.push(userId); where.push(`maker_id = $${values.length}`); }
        const limit = Math.min(Number(filters.limit) || 25, 100);
        const offset = ((Number(filters.page) || 1) - 1) * limit;
        const { rows } = await pool.query(
            `SELECT id, action_key, module, summary, amount, status, maker_id, maker_name, maker_note, checker_id, checker_name,
                    checker_note, error_message, payload, created_at, decided_at, expires_at,
                    COUNT(*) OVER() AS total_count
             FROM approval_requests WHERE ${where.join(' AND ')}
             ORDER BY (status = 'pending') DESC, created_at DESC
             LIMIT ${limit} OFFSET ${offset}`,
            values
        );
        const { rows: counts } = await pool.query(
            `SELECT status, COUNT(*)::int AS count FROM approval_requests WHERE church_id = $1 GROUP BY status`,
            [churchId]
        );
        return {
            items: rows.map(({ total_count, payload, ...r }) => ({
                ...r,
                amount: r.amount !== null ? parseFloat(r.amount) : null,
                // Show the checker what will happen, with secrets masked
                details: redact({ method: payload?.method, path: payload?.path, body: payload?.body, params: payload?.params }),
                canDecide: r.status === 'pending' && r.maker_id !== userId,
            })),
            total: parseInt(rows[0]?.total_count || '0', 10),
            counts: Object.fromEntries(counts.map((c) => [c.status, c.count])),
        };
    }

    async decide(churchId: string, id: string, decision: 'approve' | 'reject', checker: any, note?: string) {
        const client = await pool.connect();
        let request: any;
        try {
            await client.query('BEGIN');
            const { rows } = await client.query(
                `SELECT * FROM approval_requests WHERE id = $1 AND church_id = $2 FOR UPDATE`,
                [id, churchId]
            );
            request = rows[0];
            if (!request) throw new AppError('Approval request not found', 404);
            if (request.status !== 'pending') throw new AppError(`This request is already ${request.status}`, 409);
            if (request.maker_id === checker.id) throw new AppError('Maker-checker: you cannot approve or reject your own request', 403);
            if (request.expires_at && new Date(request.expires_at) < new Date()) {
                await client.query(`UPDATE approval_requests SET status = 'cancelled', checker_note = 'Expired', updated_at = NOW() WHERE id = $1`, [id]);
                await client.query('COMMIT');
                throw new AppError('This request has expired', 410);
            }
            const allowed = await accessControl.can({ id: checker.id, churchId, role: checker.role }, request.module, 'approve');
            if (!allowed) throw new AppError(`You need approve rights on ${request.module} to decide this request`, 403);

            const checkerName = `${checker.first_name || ''} ${checker.last_name || ''}`.trim() || checker.email;
            await client.query(
                `UPDATE approval_requests SET status = $2, checker_id = $3, checker_name = $4, checker_note = $5, decided_at = NOW(), updated_at = NOW()
                 WHERE id = $1`,
                [id, decision === 'approve' ? 'approved' : 'rejected', checker.id, checkerName, note?.slice(0, 1000) || null]
            );
            await client.query('COMMIT');
            request.checker_name = checkerName;
        } catch (error) {
            await client.query('ROLLBACK').catch(() => undefined);
            throw error;
        } finally {
            client.release();
        }

        let result: any = null;
        if (decision === 'approve') {
            try {
                result = await this.execute(request, checker);
                await pool.query(`UPDATE approval_requests SET result = $2, updated_at = NOW() WHERE id = $1`, [id, JSON.stringify(redact(result))]);
            } catch (error: any) {
                logger.error(`Approved request ${id} failed to execute`, error);
                await pool.query(
                    `UPDATE approval_requests SET status = 'failed', error_message = $2, updated_at = NOW() WHERE id = $1`,
                    [id, error?.message || 'Execution failed']
                );
                throw new AppError(`Approved, but the action failed: ${error?.message || 'unknown error'}`, 422);
            }
        }

        await pool.query(
            `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url, entity_type, entity_id, actor_id, actor_name)
             VALUES ($1,$2,$3,$4,$5,'navigate','/approvals','approval_request',$6,$7,$8)`,
            [churchId, request.maker_id, decision === 'approve' ? 'approval_approved' : 'approval_rejected',
             decision === 'approve' ? 'Request approved' : 'Request rejected',
             `${request.checker_name} ${decision === 'approve' ? 'approved' : 'rejected'}: ${request.summary}${note ? ` — "${note}"` : ''}`,
             id, checker.id, request.checker_name]
        ).catch(() => undefined);

        return { id, status: decision === 'approve' ? 'approved' : 'rejected', result };
    }

    async cancel(churchId: string, id: string, userId: string) {
        const { rowCount } = await pool.query(
            `UPDATE approval_requests SET status = 'cancelled', updated_at = NOW()
             WHERE id = $1 AND church_id = $2 AND maker_id = $3 AND status = 'pending'`,
            [id, churchId, userId]
        );
        if (!rowCount) throw new AppError('Only the maker can cancel a pending request', 400);
    }

    async pendingCount(churchId: string, user: any): Promise<number> {
        const { rows } = await pool.query(
            `SELECT module, COUNT(*)::int AS c FROM approval_requests
             WHERE church_id = $1 AND status = 'pending' AND maker_id <> $2 GROUP BY module`,
            [churchId, user.id]
        );
        let total = 0;
        for (const r of rows) {
            if (await accessControl.can({ id: user.id, churchId, role: user.role }, r.module, 'approve')) total += r.c;
        }
        return total;
    }

    /** Replay the original request through its handler, as the maker. */
    private execute(request: any, checker: any): Promise<any> {
        const def = registry.get(request.action_key);
        if (!def) return Promise.reject(new Error(`No executor registered for ${request.action_key}`));
        const payload = request.payload;

        return new Promise((resolve, reject) => {
            let statusCode = 200;
            const fakeReq: any = {
                method: payload.method,
                originalUrl: payload.path,
                url: payload.path,
                path: payload.path,
                params: payload.params || {},
                query: payload.query || {},
                body: payload.body || {},
                headers: { 'user-agent': 'approval-executor' },
                ip: payload.ip,
                user: payload.user,
                approvalBypass: true,
                approvedBy: { id: checker.id, name: request.checker_name, requestId: request.id },
                get: (name: string) => fakeReq.headers[name.toLowerCase()],
                header: (name: string) => fakeReq.headers[name.toLowerCase()],
            };
            const fakeRes: any = {
                headersSent: false,
                locals: {},
                status(code: number) { statusCode = code; return fakeRes; },
                json(body: any) {
                    fakeRes.headersSent = true;
                    if (statusCode >= 400) reject(new Error(body?.message || `Failed with status ${statusCode}`));
                    else resolve(body?.data ?? body);
                    return fakeRes;
                },
                send(body: any) { return fakeRes.json(body); },
                setHeader() { return fakeRes; },
                set() { return fakeRes; },
                sendStatus(code: number) { statusCode = code; return fakeRes.json({}); },
                end() { return fakeRes.json({}); },
            };
            const next = (err?: any) => (err ? reject(err) : resolve({}));
            try {
                const out: any = def.handler(fakeReq, fakeRes, next);
                if (out && typeof out.catch === 'function') out.catch(reject);
            } catch (error) {
                reject(error);
            }
        });
    }
}

export const approvalService = new ApprovalService();

/**
 * Wrap a route handler with maker-checker. Register once at route definition:
 *   router.delete('/:id', withApproval({ key: 'members.delete', ... }, controller.delete))
 */
export const withApproval = (opts: Omit<ApprovalActionDef, 'handler'>, handler: RequestHandler): RequestHandler => {
    const def: ApprovalActionDef = { ...opts, handler };
    registry.set(opts.key, def);

    return async (req: Request, res: Response, next: NextFunction) => {
        try {
            const user = req.user as any;
            if ((req as any).approvalBypass || !user?.churchId) return handler(req, res, next);

            const policy = await approvalService.getPolicy(user.churchId, def);
            if (!policy.enabled || policy.exempt_roles.includes(user.role)) return handler(req, res, next);

            const amount = def.amount?.(req);
            if (policy.threshold_amount !== null && amount !== undefined && amount < policy.threshold_amount) {
                return handler(req, res, next);
            }

            const request = await approvalService.submit(req, def, amount);
            res.status(202).json({
                status: 'success',
                message: 'Submitted for approval. A second authorised person must approve this before it takes effect.',
                data: { pendingApproval: true, approvalId: request.id, summary: request.summary },
            });
        } catch (error) {
            next(error);
        }
    };
};
