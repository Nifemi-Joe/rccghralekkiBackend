// src/routes/analytics.routes.ts
import { Router, Request, Response } from 'express';
import { authenticate } from '@middleware/authenticate';
import { requirePermission } from '@middleware/requirePermission';
import { analyticsService } from '@services/AnalyticsService';
import { approvalService } from '@services/ApprovalService';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';

const router = Router();
router.use(authenticate);

router.get('/dashboard', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await analyticsService.getDashboardStats((req.user as any).churchId));
}));

router.get('/week-highlights', catchAsync(async (req: Request, res: Response) => {
    successResponse(res, await analyticsService.getWeekHighlights((req.user as any).churchId));
}));

router.get('/sidebar-counts', catchAsync(async (req: Request, res: Response) => {
    const user = req.user as any;
    const [counts, approvalsPending] = await Promise.all([
        analyticsService.getSidebarCounts(user.churchId, user.id),
        approvalService.pendingCount(user.churchId, user).catch(() => 0),
    ]);
    successResponse(res, { ...counts, approvalsPending });
}));

router.get('/attendance', requirePermission('attendance', 'view'), catchAsync(async (req: Request, res: Response) => {
    const { months, startDate, endDate, eventType, eventId } = req.query as Record<string, string>;
    successResponse(
        res,
        await analyticsService.getAttendanceInsights((req.user as any).churchId, {
            months: months ? Math.min(Math.max(parseInt(months, 10) || 12, 1), 36) : 12,
            startDate: startDate || undefined,
            endDate: endDate || undefined,
            eventType: eventType || undefined,
            eventId: eventId || undefined,
        })
    );
}));

export default router;
