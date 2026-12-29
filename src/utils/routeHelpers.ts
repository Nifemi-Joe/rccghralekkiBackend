// src/utils/routeHelpers.ts
// Small helpers shared by the newer route modules (marketplace, fellowships,
// testimonies, website, schedules).
import crypto from 'crypto';
import { Request } from 'express';
import { pool } from '@config/database';
import { Action, Module } from '@config/permissions';
import { accessControl } from '@services/AccessControlService';
import { AppError } from '@utils/AppError';

export interface Actor {
    id: string;
    churchId: string;
    role: string;
    email: string | null;
}

export const actor = (req: Request): Actor => {
    const u = req.user as any;
    if (!u?.id) throw new AppError('Authentication required', 401);
    if (!u.churchId) throw new AppError('Your account is not linked to a church', 403);
    return { id: u.id, churchId: u.churchId, role: u.role, email: u.email ?? null };
};

export const uuidParam = (v: unknown, label = 'id'): string => {
    if (typeof v !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v)) {
        throw new AppError(`Invalid ${label}`, 400);
    }
    return v;
};

export const isUuid = (v: unknown): v is string =>
    typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

export const can = (a: Actor, module: Module, action: Action): Promise<boolean> =>
    accessControl.can({ id: a.id, churchId: a.churchId, role: a.role }, module, action);

export const requireCan = async (a: Actor, module: Module, action: Action): Promise<void> => {
    if (!(await can(a, module, action))) {
        throw new AppError(`You do not have permission to ${action} ${module.replace(/_/g, ' ')}`, 403);
    }
};

/** Plain text, trimmed and length-limited; null when empty. */
export const text = (v: unknown, max: number): string | null => {
    if (v === undefined || v === null) return null;
    const s = String(v).replace(/\u0000/g, '').trim();
    return s ? s.slice(0, max) : null;
};

export const requiredText = (v: unknown, max: number, label: string): string => {
    const s = text(v, max);
    if (!s) throw new AppError(`${label} is required`, 400);
    return s;
};

export const bool = (v: unknown, dflt = false): boolean =>
    v === undefined || v === null ? dflt : v === true || v === 'true' || v === 1 || v === '1';

export const num = (v: unknown, min: number, max: number, label: string): number => {
    const n = Number(v);
    if (!Number.isFinite(n) || n < min || n > max) throw new AppError(`${label} must be between ${min} and ${max}`, 400);
    return n;
};

export const money = (n: number): number => Math.round(n * 100) / 100;

export const slugify = (s: string, max = 70): string =>
    s.toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max) || 'item';

/** Unique slug within a table/column scope, e.g. ('marketplace_products', 'slug', churchId). */
export const uniqueSlug = async (table: string, base: string, churchId?: string, extraWhere = ''): Promise<string> => {
    const root = slugify(base);
    for (let i = 0; i < 20; i++) {
        const candidate = i === 0 ? root : `${root}-${crypto.randomBytes(2).toString('hex')}`;
        const params: any[] = [candidate];
        let where = 'slug = $1';
        if (churchId) {
            params.push(churchId);
            where += ' AND church_id = $2';
        }
        const { rowCount } = await pool.query(`SELECT 1 FROM ${table} WHERE ${where} ${extraWhere} LIMIT 1`, params);
        if (!rowCount) return candidate;
    }
    return `${root}-${crypto.randomBytes(4).toString('hex')}`;
};

export const page = (req: Request, maxSize = 50) => {
    const p = Math.max(1, Math.floor(Number(req.query.page) || 1));
    const size = Math.min(maxSize, Math.max(1, Math.floor(Number(req.query.pageSize) || 20)));
    return { page: p, pageSize: size, offset: (p - 1) * size };
};

export const qs = (req: Request, key: string, max = 100): string | undefined => {
    const v = req.query[key];
    return typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined;
};

/** A safe http(s) URL or null. */
/** A link shown on the church website: a page on the site ("/events"), an http(s) address, or mailto:/tel:. */
export const siteLink = (v: unknown, max = 1000): string | null => {
    const s = text(v, max);
    if (!s) return null;
    if (/^\/(?!\/)[^\s<>"]*$/.test(s)) return s;
    if (/^(mailto:[^\s<>"]+@[^\s<>"]+|tel:\+?[\d\s()-]{5,30})$/i.test(s)) return s.replace(/\s/g, '');
    return url(s, max);
};

export const url = (v: unknown, max = 1000): string | null => {
    const s = text(v, max);
    if (!s) return null;
    try {
        const u = new URL(s);
        if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
        return u.toString();
    } catch {
        throw new AppError(`Not a valid link: ${s.slice(0, 60)}`, 400);
    }
};

export const churchBySlug = async (slug: string) => {
    const { rows } = await pool.query(
        `SELECT id, name, slug, logo_url, timezone, currency, email, phone, website FROM churches
          WHERE slug = $1 AND deleted_at IS NULL AND COALESCE(is_active, true) = true`,
        [String(slug).slice(0, 120)]
    );
    if (!rows[0]) throw new AppError('Church not found', 404);
    return rows[0];
};

export const memberIdForUser = async (userId: string): Promise<string | null> => {
    const { rows } = await pool.query(
        `SELECT COALESCE(u.member_id, m.id) AS member_id FROM users u
           LEFT JOIN members m ON m.user_id = u.id AND m.deleted_at IS NULL
          WHERE u.id = $1 LIMIT 1`,
        [userId]
    );
    return rows[0]?.member_id || null;
};

export const appUrl = (path = ''): string => {
    const base = String(process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/$/, '') || 'http://localhost:8080';
    return `${base}${path}`;
};

export const apiPublicUrl = (path = ''): string => {
    const base = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/$/, '') || `http://localhost:${process.env.PORT || 5000}`;
    return `${base}${path}`;
};
