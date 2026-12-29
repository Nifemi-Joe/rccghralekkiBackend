// src/services/AccessControlService.ts
import { pool } from '@config/database';
import logger from '@config/logger';
import {
    ACTIONS,
    Action,
    FULL_ACCESS_ROLES,
    MODULES,
    MODULE_LABELS,
    Module,
    Permission,
    PermissionMap,
    ROLE_DEFAULTS,
    fullAccessMap,
    roleDefaults,
} from '@config/permissions';
import { AppError } from '@utils/AppError';

interface CachedEntry {
    map: PermissionMap;
    groups: Array<{ id: string; name: string }>;
    memberId: string | null;
    expires: number;
}

const CACHE_TTL_MS = 60_000;
const cache = new Map<string, CachedEntry>();

export interface PermissionRow {
    subject_type: 'role' | 'group' | 'user';
    subject_id: string;
    module: Module;
    can_view: boolean;
    can_create: boolean;
    can_edit: boolean;
    can_delete: boolean;
    can_approve: boolean;
    can_export: boolean;
}

const rowToPermission = (row: PermissionRow): Permission => ({
    view: !!row.can_view,
    create: !!row.can_create,
    edit: !!row.can_edit,
    delete: !!row.can_delete,
    approve: !!row.can_approve,
    export: !!row.can_export,
});

const orMerge = (a: Permission, b: Permission): Permission => {
    const out = { ...a };
    for (const act of ACTIONS) out[act] = a[act] || b[act];
    return out;
};

export class AccessControlService {
    static invalidate(churchId?: string): void {
        if (!churchId) {
            cache.clear();
            return;
        }
        for (const key of cache.keys()) if (key.startsWith(`${churchId}:`)) cache.delete(key);
    }

    /** Resolve the member record linked to a user (explicit link first, then email). */
    async resolveMemberId(userId: string, churchId: string): Promise<string | null> {
        const { rows } = await pool.query(
            `SELECT COALESCE(u.member_id, m.id) AS member_id
             FROM users u
             LEFT JOIN members m ON m.church_id = u.church_id
                 AND m.deleted_at IS NULL
                 AND LOWER(m.email) = LOWER(u.email)
             WHERE u.id = $1 AND u.church_id = $2
             LIMIT 1`,
            [userId, churchId]
        );
        return rows[0]?.member_id || null;
    }

    async getUserGroups(memberId: string | null, churchId: string): Promise<Array<{ id: string; name: string; role: string }>> {
        if (!memberId) return [];
        const { rows } = await pool.query(
            `SELECT g.id, g.name, gm.role
             FROM group_members gm
             JOIN groups g ON g.id = gm.group_id
             WHERE gm.member_id = $1 AND g.church_id = $2
               AND COALESCE(gm.approval_status, 'approved') = 'approved'
               AND COALESCE(gm.status, 'active') = 'active'
               AND g.deleted_at IS NULL
             UNION
             SELECT g.id, g.name, 'leader' AS role
             FROM groups g
             WHERE g.leader_id = $1 AND g.church_id = $2 AND g.deleted_at IS NULL`,
            [memberId, churchId]
        );
        return rows;
    }

    async getEffectivePermissions(user: { id: string; churchId: string; role: string }): Promise<CachedEntry> {
        const key = `${user.churchId}:${user.id}:${user.role}`;
        const hit = cache.get(key);
        if (hit && hit.expires > Date.now()) return hit;

        if (FULL_ACCESS_ROLES.includes(user.role)) {
            const entry: CachedEntry = { map: fullAccessMap(), groups: [], memberId: null, expires: Date.now() + CACHE_TTL_MS };
            cache.set(key, entry);
            return entry;
        }

        const map = roleDefaults(user.role);
        let groups: Array<{ id: string; name: string; role: string }> = [];
        let memberId: string | null = null;

        try {
            memberId = await this.resolveMemberId(user.id, user.churchId);
            groups = await this.getUserGroups(memberId, user.churchId);

            const { rows } = await pool.query<PermissionRow>(
                `SELECT subject_type, subject_id, module, can_view, can_create, can_edit, can_delete, can_approve, can_export
                 FROM module_permissions
                 WHERE church_id = $1
                   AND ((subject_type = 'role' AND subject_id = $2)
                     OR (subject_type = 'group' AND subject_id = ANY($3::text[]))
                     OR (subject_type = 'user' AND subject_id = $4))`,
                [user.churchId, user.role, groups.map((g) => g.id), user.id]
            );

            // 1. Church overrides for the role replace the built-in default
            for (const row of rows.filter((r) => r.subject_type === 'role')) {
                if (MODULES.includes(row.module)) map[row.module] = rowToPermission(row);
            }
            // 2. Group / department grants add access (union)
            for (const row of rows.filter((r) => r.subject_type === 'group')) {
                if (MODULES.includes(row.module)) map[row.module] = orMerge(map[row.module], rowToPermission(row));
            }
            // 3. Individual user overrides win last
            for (const row of rows.filter((r) => r.subject_type === 'user')) {
                if (MODULES.includes(row.module)) map[row.module] = rowToPermission(row);
            }
        } catch (error) {
            // Fail closed to role defaults if the table is unavailable
            logger.error('AccessControlService: could not load overrides', error);
        }

        // Anyone who can view anything can see their dashboard
        map.dashboard.view = true;

        const entry: CachedEntry = { map, groups, memberId, expires: Date.now() + CACHE_TTL_MS };
        cache.set(key, entry);
        return entry;
    }

    async can(user: { id: string; churchId: string; role: string }, module: Module, action: Action): Promise<boolean> {
        if (FULL_ACCESS_ROLES.includes(user.role)) return true;
        const { map } = await this.getEffectivePermissions(user);
        return !!map[module]?.[action];
    }

    // ------------------------------------------------------------------
    // Administration
    // ------------------------------------------------------------------

    async getMatrix(churchId: string) {
        const { rows } = await pool.query<PermissionRow>(
            `SELECT subject_type, subject_id, module, can_view, can_create, can_edit, can_delete, can_approve, can_export
             FROM module_permissions WHERE church_id = $1`,
            [churchId]
        );
        const { rows: groups } = await pool.query(
            `SELECT g.id, g.name, gt.name AS type_name,
                    (SELECT COUNT(*) FROM group_members gm WHERE gm.group_id = g.id) AS member_count
             FROM groups g
             LEFT JOIN group_types gt ON gt.id = g.group_type_id
             WHERE g.church_id = $1 AND g.deleted_at IS NULL
             ORDER BY g.name`,
            [churchId]
        );
        const { rows: users } = await pool.query(
            `SELECT id, first_name, last_name, email, role FROM users WHERE church_id = $1 ORDER BY first_name`,
            [churchId]
        );

        const roles: Record<string, PermissionMap> = {};
        for (const role of Object.keys(ROLE_DEFAULTS)) {
            const map = roleDefaults(role);
            for (const row of rows.filter((r) => r.subject_type === 'role' && r.subject_id === role)) {
                if (MODULES.includes(row.module)) map[row.module] = rowToPermission(row);
            }
            roles[role] = map;
        }

        const grants = (type: 'group' | 'user') => {
            const out: Record<string, Partial<PermissionMap>> = {};
            for (const row of rows.filter((r) => r.subject_type === type)) {
                out[row.subject_id] = out[row.subject_id] || {};
                (out[row.subject_id] as any)[row.module] = rowToPermission(row);
            }
            return out;
        };

        return {
            modules: MODULES.map((m) => ({ key: m, ...MODULE_LABELS[m] })),
            actions: ACTIONS,
            roles,
            fullAccessRoles: FULL_ACCESS_ROLES,
            groupGrants: grants('group'),
            userOverrides: grants('user'),
            groups,
            users,
        };
    }

    async setPermission(
        churchId: string,
        subjectType: 'role' | 'group' | 'user',
        subjectId: string,
        module: Module,
        permission: Partial<Permission> | null,
        updatedBy: string
    ): Promise<void> {
        if (!MODULES.includes(module)) throw new AppError(`Unknown module: ${module}`, 400);
        if (subjectType === 'role' && FULL_ACCESS_ROLES.includes(subjectId)) {
            throw new AppError('Administrator roles always have full access', 400);
        }
        if (permission === null) {
            await pool.query(
                `DELETE FROM module_permissions WHERE church_id = $1 AND subject_type = $2 AND subject_id = $3 AND module = $4`,
                [churchId, subjectType, subjectId, module]
            );
        } else {
            await pool.query(
                `INSERT INTO module_permissions
                    (church_id, subject_type, subject_id, module, can_view, can_create, can_edit, can_delete, can_approve, can_export, updated_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
                 ON CONFLICT (church_id, subject_type, subject_id, module) DO UPDATE SET
                    can_view = EXCLUDED.can_view, can_create = EXCLUDED.can_create, can_edit = EXCLUDED.can_edit,
                    can_delete = EXCLUDED.can_delete, can_approve = EXCLUDED.can_approve, can_export = EXCLUDED.can_export,
                    updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
                [
                    churchId, subjectType, subjectId, module,
                    !!permission.view, !!permission.create, !!permission.edit,
                    !!permission.delete, !!permission.approve, !!permission.export, updatedBy,
                ]
            );
        }
        AccessControlService.invalidate(churchId);
    }

    /** Users who hold `approve` on a module — used to notify checkers. */
    async getApprovers(churchId: string, module: Module, excludeUserId?: string): Promise<Array<{ id: string; email: string; first_name: string; role: string }>> {
        const { rows } = await pool.query(
            `SELECT id, email, first_name, last_name, role FROM users
             WHERE church_id = $1 AND COALESCE(status, 'active') = 'active'`,
            [churchId]
        );
        const out = [];
        for (const u of rows) {
            if (u.id === excludeUserId) continue;
            if (await this.can({ id: u.id, churchId, role: u.role }, module, 'approve')) out.push(u);
        }
        return out;
    }
}

export const accessControl = new AccessControlService();
