// src/utils/requestContext.ts
// Per-request context (IP, device, client type) available anywhere in the call
// chain without threading it through every function signature.
import { AsyncLocalStorage } from 'async_hooks';
import { Request, Response, NextFunction } from 'express';

export interface RequestContext {
    ip: string | null;
    userAgent: string | null;
    client: 'web' | 'mobile';
}

const storage = new AsyncLocalStorage<RequestContext>();

export const clientOf = (req: Request): 'web' | 'mobile' =>
    /mobile/i.test(String(req.headers['x-client'] || '')) ? 'mobile' : 'web';

export const requestContextMiddleware = (req: Request, _res: Response, next: NextFunction): void => {
    storage.run(
        {
            ip: (req.ip || req.socket?.remoteAddress || null)?.slice(0, 64) ?? null,
            userAgent: String(req.headers['user-agent'] || '').slice(0, 300) || null,
            client: clientOf(req),
        },
        next
    );
};

export const getRequestContext = (): RequestContext =>
    storage.getStore() ?? { ip: null, userAgent: null, client: 'web' };
