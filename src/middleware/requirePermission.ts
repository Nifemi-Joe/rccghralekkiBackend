// src/middleware/requirePermission.ts
import { Request, Response, NextFunction } from 'express';
import jwt from 'jsonwebtoken';
import { Action, Module, ROUTE_MODULES, actionForRequest } from '@config/permissions';
import { getJwtSecret } from '@config/security';
import { sessionService } from '@services/SessionService';
import { accessControl } from '@services/AccessControlService';
import { AppError } from '@utils/AppError';
import logger from '@config/logger';

declare global {
    namespace Express {
        interface Request {
            accessGranted?: { module: Module; action: Action };
            rawBody?: string;
        }
    }
}

/** Resolve a bearer token if present (live session + current role) without rejecting the request. */
const decodeIfPresent = async (req: Request): Promise<void> => {
    if (req.user) return;
    const header = req.headers.authorization;
    if (!header?.startsWith('Bearer ')) return;
    try {
        const decoded = jwt.verify(header.substring(7), getJwtSecret()) as any;
        if (decoded?.purpose) return;
        const live = await sessionService.resolve(decoded);
        req.user = { ...decoded, ...live, churchId: live.churchId, role: live.role } as any;
    } catch {
        // invalid or ended session: the route's own `authenticate` will reject it
    }
};

/** Explicit check for a single module/action. Use after `authenticate`. */
export const requirePermission = (module: Module, action: Action) => {
    return async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
        try {
            if (!req.user) throw new AppError('Authentication required', 401);
            const allowed = await accessControl.can(req.user as any, module, action);
            if (!allowed) {
                logger.warn(`Access denied: user=${req.user.id} role=${req.user.role} needs ${module}.${action}`);
                throw new AppError(`You do not have permission to ${action} ${module.replace(/_/g, ' ')}`, 403);
            }
            req.accessGranted = { module, action };
            next();
        } catch (error) {
            next(error);
        }
    };
};

/**
 * Mounted once in front of the API router. Works out the module from the path
 * prefix and the action from the HTTP method, then enforces the caller's
 * effective permissions. Public endpoints (QR check-in, webhooks, tracking
 * pixels) are listed in ROUTE_MODULES.publicPatterns and are left alone.
 */
export const moduleGuard = async (req: Request, _res: Response, next: NextFunction): Promise<void> => {
    try {
        const path = req.path;
        const route = ROUTE_MODULES.find((r) => path === r.prefix || path.startsWith(`${r.prefix}/`));
        if (!route) return next();

        const subPath = path.slice(route.prefix.length) || '/';
        if (route.publicPatterns?.some((re) => re.test(subPath))) return next();

        await decodeIfPresent(req);
        // No user: let the route's own authenticate() respond with 401
        if (!req.user) return next();

        // "My own work" endpoints only need view on the module
        const action: Action = route.ownPatterns?.some((re) => re.test(subPath)) ? 'view' : actionForRequest(req.method, subPath);

        const allowed = await accessControl.can(req.user as any, route.module, action);
        if (!allowed) {
            logger.warn(`Access denied: user=${req.user.id} role=${req.user.role} ${req.method} ${path} needs ${route.module}.${action}`);
            throw new AppError(
                `Access denied: your role does not include "${action}" on ${route.module.replace(/_/g, ' ')}. Ask an administrator to grant it under Settings → Access Control.`,
                403
            );
        }
        req.accessGranted = { module: route.module, action };
        next();
    } catch (error) {
        next(error);
    }
};
