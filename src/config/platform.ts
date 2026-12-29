// src/config/platform.ts
// Platform operators (the SaaS owner) are identified by email so that a church
// "super_admin" can never change platform-wide pricing or settlements.
import { Request, Response, NextFunction } from 'express';
import { AppError } from '@utils/AppError';

export const isPlatformAdmin = (email?: string | null): boolean => {
    if (!email) return false;
    const list = (process.env.PLATFORM_ADMIN_EMAILS || '')
        .split(',')
        .map((e) => e.trim().toLowerCase())
        .filter(Boolean);
    return list.includes(email.toLowerCase());
};

export const requirePlatformAdmin = (req: Request, _res: Response, next: NextFunction): void => {
    if (!req.user || !isPlatformAdmin((req.user as any).email)) {
        next(new AppError('Platform administrator access required', 403));
        return;
    }
    next();
};
