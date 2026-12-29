// src/routes/firstTimerConversion.routes.ts
// Mounted at /first-timers (before the legacy router); the module guard applies
// first_timers.view to GET and first_timers.edit to PUT.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { firstTimerConversion } from '@services/FirstTimerConversionService';
import { actor } from '@utils/routeHelpers';

const router = Router();

router.get('/auto-conversion', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await firstTimerConversion.get(actor(req).churchId));
}));

router.put('/auto-conversion', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await firstTimerConversion.save(actor(req).churchId, req.body || {}), 'Conversion settings saved');
}));

router.get('/auto-conversion/nearly-members', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await firstTimerConversion.nearlyMembers(actor(req).churchId));
}));

// Apply the rules to everyone now (after changing the settings)
router.put('/auto-conversion/apply-now', authenticate, catchAsync(async (req, res) => {
    const a = actor(req);
    const { rows } = await (await import('@config/database')).pool.query(
        `SELECT id FROM first_timers WHERE church_id = $1 AND status <> 'converted' ORDER BY visit_count DESC LIMIT 1000`, [a.churchId]);
    let converted = 0, regular = 0;
    for (const r of rows) {
        const out = await firstTimerConversion.afterVisit(a.churchId, r.id, a.id);
        if (out.action === 'converted') converted++;
        if (out.action === 'regular') regular++;
    }
    successResponse(res, { converted, regular, checked: rows.length }, `${converted} converted to members, ${regular} marked as regular visitors`);
}));

export default router;
