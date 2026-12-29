// src/middleware/auditTrail.ts
// Records every state-changing API call (and every export / personal-record
// view) to the immutable audit_logs table once the response has been sent.
// Request bodies are redacted: secrets removed, PII masked (NDPA s.39, GDPR
// Art. 30/32, ISO 27001 A.8.15 logging).
import { Request, Response, NextFunction } from 'express';
import { pool } from '@config/database';
import logger from '@config/logger';
import { ROUTE_MODULES } from '@config/permissions';
import { redact } from '@config/security';

const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const SKIP = [/^\/health/, /^\/email\/track\//, /^\/notifications\/(unread|count)/, /\/mark-read/, /\/read$/];

const actionFor = (method: string, path: string, status: number): string => {
    if (/\/auth\/login/.test(path)) return 'login';
    if (/\/auth\/logout/.test(path)) return 'logout';
    if (/\/export/.test(path)) return 'export';
    if (/\/import/.test(path)) return 'import';
    if (/\/approve/.test(path)) return 'approve';
    if (/\/reject/.test(path)) return 'reject';
    if (/check-?in/.test(path)) return 'checkin';
    if (/\/send|\/compose|\/broadcast/.test(path)) return 'send';
    if (status === 202) return 'create';
    switch (method) {
        case 'POST': return 'create';
        case 'PUT':
        case 'PATCH': return 'update';
        case 'DELETE': return 'delete';
        default: return 'view';
    }
};

const actionTypeFor = (path: string): string => {
    if (path.startsWith('/auth')) return 'auth';
    const route = ROUTE_MODULES.find((r) => path === r.prefix || path.startsWith(`${r.prefix}/`));
    if (route) {
        if (route.module === 'first_timers') return 'first_timer';
        if (route.module === 'members') return 'member';
        if (route.module === 'financials') return 'financial';
        if (route.module === 'events') return 'event';
        if (route.module === 'attendance') return 'attendance';
        if (route.module === 'families') return 'family';
        if (route.module === 'reports') return 'report';
        if (route.module === 'communication') return 'notification';
        return route.module;
    }
    if (path.startsWith('/church') || path.startsWith('/access') || path.startsWith('/approvals')) return 'settings';
    return 'system';
};

export const auditTrail = (req: Request, res: Response, next: NextFunction): void => {
    const method = req.method.toUpperCase();
    const path = req.path;
    const isMutation = ['POST', 'PUT', 'PATCH', 'DELETE'].includes(method);
    const isSensitiveRead = method === 'GET' && (/\/export/.test(path) || /^\/members\/[0-9a-f-]{36}\/?$/i.test(path) || /^\/privacy\/.*\/export/.test(path));

    if ((!isMutation && !isSensitiveRead) || SKIP.some((re) => re.test(path))) return next();

    const startedAt = Date.now();
    const bodySnapshot = isMutation ? redact(req.body) : undefined;

    res.on('finish', () => {
        const user: any = req.user;
        const status = res.statusCode;
        const segments = path.split('/').filter(Boolean);
        const entityId = path.match(UUID_RE)?.[0] || null;
        const action = actionFor(method, path, status);

        // Login attempts carry no user on req; record the (masked) email instead
        const loginEmail = action === 'login' ? redact({ email: req.body?.email }).email : null;

        pool.query(
            `INSERT INTO audit_logs (
                church_id, user_id, user_email, user_name, action, action_type, description,
                entity_type, entity_id, entity_name, old_values, new_values, changes,
                ip_address, user_agent, request_method, request_path, metadata, status, error_message, module, approval_request_id
            ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULL,$11,NULL,$12,$13,$14,$15,$16,$17,$18,$19,$20)`,
            [
                user?.churchId || null,
                user?.id || null,
                user?.email || loginEmail,
                user ? `${user.first_name || ''} ${user.last_name || ''}`.trim() || null : null,
                action,
                actionTypeFor(path),
                `${method} ${path}${status === 202 ? ' (submitted for approval)' : ''}`,
                segments[0] || 'api',
                entityId,
                null,
                bodySnapshot ? JSON.stringify(bodySnapshot) : null,
                (req.ip || '').slice(0, 64),
                (req.get('user-agent') || '').slice(0, 500),
                method,
                path.slice(0, 500),
                JSON.stringify({ statusCode: status, durationMs: Date.now() - startedAt, approvedBy: (req as any).approvedBy || undefined }),
                status >= 400 ? 'failure' : status === 202 ? 'pending' : 'success',
                status >= 400 ? `HTTP ${status}` : null,
                (req as any).accessGranted?.module || null,
                (req as any).approvedBy?.requestId || null,
            ]
        ).catch((error) => logger.warn(`Audit log write failed: ${error.message}`));
    });

    next();
};
