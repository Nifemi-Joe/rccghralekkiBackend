// src/routes/approval.routes.ts
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { approvalService } from '@services/ApprovalService';
import { catchAsync } from '@utils/catchAsync';
import { AppError } from '@utils/AppError';
import { successResponse } from '@utils/responseHandler';

const router = Router();
router.use(authenticate);

// Everyone can see their own submissions; checkers see what they can decide.
router.get('/', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    successResponse(res, await approvalService.list(user.churchId, req.query as any, user.id));
}));

router.get('/pending-count', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    successResponse(res, { count: await approvalService.pendingCount(user.churchId, user) });
}));

router.get('/policies', requirePermission('approvals', 'view'), catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await approvalService.listPolicies((req.user as any).churchId));
}));

router.put('/policies/:key', requirePermission('access_control', 'edit'), catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const { enabled, thresholdAmount, exemptRoles } = req.body || {};
    if (typeof enabled !== 'boolean') throw new AppError('enabled must be true or false', 400);
    await approvalService.savePolicy(user.churchId, req.params.key, {
        enabled,
        thresholdAmount: thresholdAmount === '' || thresholdAmount === undefined ? null : Number(thresholdAmount),
        exemptRoles: Array.isArray(exemptRoles) ? exemptRoles.map(String) : [],
    }, user.id);
    successResponse(res, null, 'Approval policy saved');
}));

router.post('/:id/approve', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const result = await approvalService.decide(user.churchId, req.params.id, 'approve', user, req.body?.note);
    successResponse(res, result, 'Approved and executed');
}));

router.post('/:id/reject', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    if (!req.body?.note || String(req.body.note).trim().length < 3) throw new AppError('Please give a reason for rejecting', 400);
    const result = await approvalService.decide(user.churchId, req.params.id, 'reject', user, req.body.note);
    successResponse(res, result, 'Rejected');
}));

router.post('/:id/cancel', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    await approvalService.cancel(user.churchId, req.params.id, user.id);
    successResponse(res, null, 'Request cancelled');
}));

export default router;
