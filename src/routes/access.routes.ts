// src/routes/access.routes.ts
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { accessControl } from '@services/AccessControlService';
import { withApproval } from '@services/ApprovalService';
import { MODULES, MODULE_LABELS } from '@config/permissions';
import { isPlatformAdmin } from '@config/platform';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';

const router = Router();
router.use(authenticate);

/** Effective permissions for the signed-in user — drives the sidebar and route guards. */
router.get('/me', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const { map, groups } = await accessControl.getEffectivePermissions(user);
    successResponse(res, {
        role: user.role,
        permissions: map,
        groups,
        isPlatformAdmin: isPlatformAdmin(user.email),
        modules: MODULES.map((m) => ({ key: m, ...MODULE_LABELS[m] })),
    });
}));

router.get('/matrix', requirePermission('access_control', 'view'), catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await accessControl.getMatrix((req.user as any).churchId));
}));

const setPermissionHandler = catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const { subjectType, subjectId, module, permission } = req.body || {};
    if (!['role', 'group', 'user'].includes(subjectType)) throw new AppError('subjectType must be role, group or user', 400);
    if (!subjectId || typeof subjectId !== 'string') throw new AppError('subjectId is required', 400);
    if (!MODULES.includes(module)) throw new AppError('Unknown module', 400);
    await accessControl.setPermission(user.churchId, subjectType, subjectId, module, permission ?? null, user.id);
    successResponse(res, { subjectType, subjectId, module }, 'Permission saved');
});

router.put(
    '/permissions',
    requirePermission('access_control', 'edit'),
    withApproval(
        {
            key: 'access_control.update',
            module: 'access_control',
            label: 'Change access permissions',
            description: 'Granting or removing module access for a role, department or user',
            defaultEnabled: false,
            summarize: (req) => `Change ${req.body?.module} access for ${req.body?.subjectType} ${req.body?.subjectName || req.body?.subjectId}`,
        },
        setPermissionHandler
    )
);

export default router;
