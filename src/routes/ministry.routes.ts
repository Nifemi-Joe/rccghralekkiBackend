// src/routes/ministry.routes.ts
// API for the ministry suite. Each feature gets its own router; permission
// checks live in the services (members can always use the self-service parts).
// Public endpoints (certificate check, survey link, foyer screen, podcast feed)
// are in `publicMinistryRoutes` and need no login.
import { Router, Request } from 'express';
import crypto from 'crypto';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { actor, can, churchBySlug, qs, uuidParam } from '@utils/routeHelpers';
import { kidsCheckin } from '@services/ministry/KidsCheckinService';
import { welfare } from '@services/ministry/WelfareService';
import { records } from '@services/ministry/RecordsService';
import { household } from '@services/ministry/HouseholdService';
import { careAlerts } from '@services/ministry/CareAlertService';
import { rotas } from '@services/ministry/RotaService';
import { structure } from '@services/ministry/StructureService';
import { classes } from '@services/ministry/ClassService';
import { surveys } from '@services/ministry/SurveyService';
import { sermons } from '@services/ministry/SermonService';
import { devotionals } from '@services/ministry/DevotionalService';
import { prayerWall } from '@services/ministry/PrayerService';
import { displays } from '@services/ministry/DisplayService';
import { spending } from '@services/ministry/SpendingService';
import { bookings } from '@services/ministry/BookingService';
import { optionalMember } from '@services/ministry/common';

const id = (req: Request, key = 'id') => uuidParam(req.params[key]);
const authed = () => { const r = Router(); r.use(authenticate); return r; };
const html = (res: any, body: string) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.setHeader('Cache-Control', 'no-store'); res.send(body); };

// ---- Children's check-in --------------------------------------------------------------
export const kidsRoutes = authed();
kidsRoutes.get('/rooms', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.rooms(actor(req)))));
kidsRoutes.post('/rooms', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.saveRoom(actor(req), req.body || {}), 'Room added', 201)));
kidsRoutes.put('/rooms/:id', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.saveRoom(actor(req), req.body || {}, id(req)), 'Saved')));
kidsRoutes.get('/families', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.findFamilies(actor(req), qs(req, 'q') || ''))));
kidsRoutes.post('/children', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.addChild(actor(req), req.body || {}), 'Child added', 201)));
kidsRoutes.put('/children/:id/notes', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.updateChildNotes(actor(req), id(req), req.body || {}), 'Saved')));
kidsRoutes.get('/children/:id/history', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.history(actor(req), id(req)))));
kidsRoutes.post('/checkin', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.checkin(actor(req), req.body || {}), 'Checked in', 201)));
kidsRoutes.get('/code/:code', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.lookupCode(actor(req), String(req.params.code)))));
kidsRoutes.post('/checkout', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.checkout(actor(req), req.body || {}), 'Checked out')));
kidsRoutes.get('/active', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.active(actor(req), req.query.roomId ? uuidParam(req.query.roomId) : undefined))));
kidsRoutes.get('/today', catchAsync(async (req, res) => successResponse(res, await kidsCheckin.today(actor(req)))));
kidsRoutes.get('/labels/:id', catchAsync(async (req, res) => html(res, await kidsCheckin.labelsHtml(actor(req), id(req)))));

// ---- Welfare --------------------------------------------------------------------------
export const welfareRoutes = authed();
welfareRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await welfare.list(actor(req), { status: qs(req, 'status', 20), category: qs(req, 'category', 20), mine: req.query.mine === 'true' }))));
welfareRoutes.get('/settings', catchAsync(async (req, res) => successResponse(res, await welfare.settings(actor(req).churchId))));
welfareRoutes.put('/settings', catchAsync(async (req, res) => successResponse(res, await welfare.saveSettings(actor(req), req.body || {}), 'Saved')));
welfareRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await welfare.apply(actor(req), req.body || {}), 'Your request has been sent to the welfare committee. It is kept confidential.', 201)));
welfareRoutes.get('/:id', catchAsync(async (req, res) => successResponse(res, await welfare.get(actor(req), id(req)))));
welfareRoutes.post('/:id/vote', catchAsync(async (req, res) => successResponse(res, await welfare.vote(actor(req), id(req), req.body || {}), 'Vote recorded')));
welfareRoutes.post('/:id/pay', catchAsync(async (req, res) => successResponse(res, await welfare.pay(actor(req), id(req), req.body || {}), 'Payment recorded')));
welfareRoutes.post('/:id/cancel', catchAsync(async (req, res) => successResponse(res, await welfare.cancel(actor(req), id(req)), 'Cancelled')));

// ---- Registers & certificates ---------------------------------------------------------
export const recordRoutes = authed();
recordRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await records.list(actor(req), { type: qs(req, 'type', 20), q: qs(req, 'q'), year: qs(req, 'year', 4) }))));
recordRoutes.get('/mine', catchAsync(async (req, res) => {
    const a = actor(req);
    const m = await optionalMember(a);
    successResponse(res, m ? await records.mine(a, m) : []);
}));
recordRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await records.create(actor(req), req.body || {}), 'Recorded', 201)));
recordRoutes.get('/:id', catchAsync(async (req, res) => successResponse(res, await records.get(actor(req), id(req)))));
recordRoutes.put('/:id', catchAsync(async (req, res) => successResponse(res, await records.update(actor(req), id(req), req.body || {}), 'Saved')));
recordRoutes.post('/:id/revoke', catchAsync(async (req, res) => successResponse(res, await records.revoke(actor(req), id(req), String(req.body?.reason || '')), 'Certificate withdrawn')));
recordRoutes.get('/:id/certificate', catchAsync(async (req, res) => {
    const a = actor(req);
    const rid = id(req);
    let owner = false;
    if (!(await can(a, 'records', 'view'))) {
        const m = await optionalMember(a);
        owner = !!m && (await records.mine(a, m)).some((r) => r.id === rid);
        if (!owner) throw new AppError('Record not found', 404);
    }
    html(res, await records.certificateHtml(a, rid, owner));
}));

// ---- Household (family accounts) ------------------------------------------------------
export const householdRoutes = authed();
householdRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await household.get(actor(req)))));
householdRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await household.create(actor(req), req.body || {}), 'Household created', 201)));
householdRoutes.post('/members', catchAsync(async (req, res) => successResponse(res, await household.addMember(actor(req), req.body || {}), 'Added', 201)));
householdRoutes.put('/members/:id', catchAsync(async (req, res) => successResponse(res, await household.updateMember(actor(req), id(req), req.body || {}), 'Saved')));

// ---- Care alerts ----------------------------------------------------------------------
export const careAlertRoutes = authed();
careAlertRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await careAlerts.list(actor(req), { status: qs(req, 'status', 20), kind: qs(req, 'kind', 20), mine: req.query.mine === 'true' }))));
careAlertRoutes.put('/settings', catchAsync(async (req, res) => successResponse(res, await careAlerts.saveSettings(actor(req), req.body || {}), 'Saved')));
careAlertRoutes.post('/run', catchAsync(async (req, res) => {
    const a = actor(req);
    if (!(await can(a, 'care_alerts', 'edit'))) throw new AppError('Only care alert managers can run the check', 403);
    successResponse(res, await careAlerts.runChurch(a.churchId), 'Check complete');
}));
careAlertRoutes.patch('/:id', catchAsync(async (req, res) => successResponse(res, await careAlerts.update(actor(req), id(req), req.body || {}), 'Updated')));

// ---- Volunteer rotas ------------------------------------------------------------------
export const rotaRoutes = authed();
rotaRoutes.get('/teams', catchAsync(async (req, res) => successResponse(res, await rotas.teams(actor(req)))));
rotaRoutes.post('/teams', catchAsync(async (req, res) => successResponse(res, await rotas.saveTeam(actor(req), req.body || {}), 'Team created', 201)));
rotaRoutes.get('/teams/:id', catchAsync(async (req, res) => successResponse(res, await rotas.team(actor(req), id(req), qs(req, 'from', 30)))));
rotaRoutes.put('/teams/:id', catchAsync(async (req, res) => successResponse(res, await rotas.saveTeam(actor(req), req.body || {}, id(req)), 'Saved')));
rotaRoutes.delete('/teams/:id', catchAsync(async (req, res) => successResponse(res, await rotas.archiveTeam(actor(req), id(req)), 'Archived')));
rotaRoutes.post('/teams/:id/members', catchAsync(async (req, res) => successResponse(res, await rotas.setMembers(actor(req), id(req), req.body || {}), 'Saved')));
rotaRoutes.post('/teams/:id/shifts', catchAsync(async (req, res) => successResponse(res, await rotas.createShifts(actor(req), id(req), req.body || {}), 'Shifts added', 201)));
rotaRoutes.delete('/shifts/:id', catchAsync(async (req, res) => successResponse(res, await rotas.deleteShift(actor(req), id(req)), 'Shift removed')));
rotaRoutes.post('/shifts/:id/assign', catchAsync(async (req, res) => successResponse(res, await rotas.assign(actor(req), id(req), req.body || {}), 'Saved')));
rotaRoutes.get('/my', catchAsync(async (req, res) => successResponse(res, await rotas.my(actor(req)))));
rotaRoutes.post('/assignments/:id/respond', catchAsync(async (req, res) => successResponse(res, await rotas.respond(actor(req), id(req), req.body || {}), 'Thank you')));
rotaRoutes.post('/assignments/:id/take', catchAsync(async (req, res) => successResponse(res, await rotas.takeSwap(actor(req), id(req)), 'You have taken this shift — thank you!')));
rotaRoutes.get('/short-staffed', catchAsync(async (req, res) => successResponse(res, await rotas.shortStaffed(actor(req), Number(req.query.days) || 21))));

// ---- Church structure -----------------------------------------------------------------
export const structureRoutes = authed();
structureRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await structure.tree(actor(req)))));
structureRoutes.post('/units', catchAsync(async (req, res) => successResponse(res, await structure.save(actor(req), req.body || {}), 'Added', 201)));
structureRoutes.put('/units/:id', catchAsync(async (req, res) => successResponse(res, await structure.save(actor(req), req.body || {}, id(req)), 'Saved')));
structureRoutes.delete('/units/:id', catchAsync(async (req, res) => successResponse(res, await structure.remove(actor(req), id(req)), 'Removed')));
structureRoutes.get('/churches', catchAsync(async (req, res) => successResponse(res, await structure.searchChurches(actor(req), qs(req, 'q') || ''))));
structureRoutes.post('/units/:id/link', catchAsync(async (req, res) => successResponse(res, await structure.requestLink(actor(req), id(req), uuidParam(req.body?.churchId, 'church')), 'Link request sent')));
structureRoutes.post('/units/:id/returns', catchAsync(async (req, res) => successResponse(res, await structure.saveReturn(actor(req), id(req), req.body || {}), 'Return saved')));
structureRoutes.get('/rollup', catchAsync(async (req, res) => successResponse(res, await structure.rollup(actor(req), req.query.unitId ? uuidParam(req.query.unitId) : null, qs(req, 'from', 10), qs(req, 'to', 10)))));
structureRoutes.get('/links', catchAsync(async (req, res) => successResponse(res, await structure.incomingLinks(actor(req)))));
structureRoutes.post('/links/:id/:decision', catchAsync(async (req, res) => successResponse(res, await structure.decideLink(actor(req), id(req), req.params.decision === 'accept'), 'Saved')));

// ---- Classes --------------------------------------------------------------------------
export const classRoutes = authed();
classRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await classes.list(actor(req)))));
classRoutes.get('/mine', catchAsync(async (req, res) => successResponse(res, await classes.mine(actor(req)))));
classRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await classes.save(actor(req), req.body || {}), 'Class created', 201)));
classRoutes.get('/:id', catchAsync(async (req, res) => successResponse(res, await classes.get(actor(req), id(req)))));
classRoutes.put('/:id', catchAsync(async (req, res) => successResponse(res, await classes.save(actor(req), req.body || {}, id(req)), 'Saved')));
classRoutes.post('/:id/enroll', catchAsync(async (req, res) => successResponse(res, await classes.enroll(actor(req), id(req), req.body || {}), 'Enrolled')));
classRoutes.post('/:id/enrollments/:eid/withdraw', catchAsync(async (req, res) => successResponse(res, await classes.withdraw(actor(req), id(req), id(req, 'eid')), 'Withdrawn')));
classRoutes.post('/:id/lessons', catchAsync(async (req, res) => successResponse(res, await classes.saveLesson(actor(req), id(req), req.body || {}), 'Lesson added')));
classRoutes.put('/:id/lessons/:lid', catchAsync(async (req, res) => successResponse(res, await classes.saveLesson(actor(req), id(req), req.body || {}, id(req, 'lid')), 'Saved')));
classRoutes.delete('/:id/lessons/:lid', catchAsync(async (req, res) => successResponse(res, await classes.deleteLesson(actor(req), id(req), id(req, 'lid')), 'Removed')));
classRoutes.post('/:id/tests', catchAsync(async (req, res) => successResponse(res, await classes.saveTest(actor(req), id(req), req.body || {}), 'Test added')));
classRoutes.put('/:id/tests/:tid', catchAsync(async (req, res) => successResponse(res, await classes.saveTest(actor(req), id(req), req.body || {}, id(req, 'tid')), 'Saved')));
classRoutes.post('/:id/attendance', catchAsync(async (req, res) => successResponse(res, await classes.markAttendance(actor(req), id(req), req.body || {}), 'Register saved')));
classRoutes.post('/:id/scores', catchAsync(async (req, res) => successResponse(res, await classes.saveScores(actor(req), id(req), req.body || {}), 'Scores saved')));
classRoutes.post('/:id/complete', catchAsync(async (req, res) => successResponse(res, await classes.complete(actor(req), id(req)), 'Class completed')));

// ---- Surveys & polls ------------------------------------------------------------------
export const surveyRoutes = authed();
surveyRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await surveys.list(actor(req)))));
surveyRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await surveys.save(actor(req), req.body || {}), 'Created', 201)));
surveyRoutes.get('/:id', catchAsync(async (req, res) => successResponse(res, await surveys.get(actor(req), id(req)))));
surveyRoutes.put('/:id', catchAsync(async (req, res) => successResponse(res, await surveys.save(actor(req), req.body || {}, id(req)), 'Saved')));
surveyRoutes.post('/:id/answer', catchAsync(async (req, res) => successResponse(res, await surveys.answer(actor(req), id(req), req.body || {}), 'Thank you!')));
surveyRoutes.post('/:id/send', catchAsync(async (req, res) => successResponse(res, await surveys.send(actor(req), id(req), req.body || {}), 'Sent')));
surveyRoutes.get('/:id/export', catchAsync(async (req, res) => {
    const csv = await surveys.exportCsv(actor(req), id(req));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="survey-results.csv"');
    res.send(`\uFEFF${csv}`);
}));

// ---- Sermons --------------------------------------------------------------------------
export const sermonRoutes = authed();
sermonRoutes.get('/', catchAsync(async (req, res) => {
    const a = actor(req);
    successResponse(res, await sermons.list(a, a.churchId, { q: qs(req, 'q'), speaker: qs(req, 'speaker'), series: qs(req, 'series'), page: Number(req.query.page) || 1, publishedOnly: !(await can(a, 'sermons', 'view')) }));
}));
sermonRoutes.get('/podcast', catchAsync(async (req, res) => successResponse(res, await sermons.podcastSettings(actor(req).churchId))));
sermonRoutes.put('/podcast', catchAsync(async (req, res) => successResponse(res, await sermons.savePodcastSettings(actor(req), req.body || {}), 'Saved')));
sermonRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await sermons.save(actor(req), req.body || {}), 'Sermon added', 201)));
sermonRoutes.get('/:id', catchAsync(async (req, res) => {
    const a = actor(req);
    successResponse(res, await sermons.get(a.churchId, String(req.params.id).slice(0, 90), !(await can(a, 'sermons', 'view'))));
}));
sermonRoutes.put('/:id', catchAsync(async (req, res) => successResponse(res, await sermons.save(actor(req), req.body || {}, id(req)), 'Saved')));
sermonRoutes.delete('/:id', catchAsync(async (req, res) => successResponse(res, await sermons.remove(actor(req), id(req)), 'Deleted')));
sermonRoutes.post('/:id/play', catchAsync(async (req, res) => successResponse(res, await sermons.play(actor(req).churchId, id(req)))));

// ---- Devotionals & reading plans ------------------------------------------------------
export const devotionalRoutes = authed();
devotionalRoutes.get('/today', catchAsync(async (req, res) => successResponse(res, await devotionals.forDate(actor(req)))));
devotionalRoutes.get('/day/:date', catchAsync(async (req, res) => successResponse(res, await devotionals.forDate(actor(req), String(req.params.date)))));
devotionalRoutes.get('/month', catchAsync(async (req, res) => successResponse(res, await devotionals.list(actor(req), qs(req, 'month', 7)))));
devotionalRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await devotionals.save(actor(req), req.body || {}), 'Saved')));
devotionalRoutes.delete('/:id', catchAsync(async (req, res) => successResponse(res, await devotionals.remove(actor(req), id(req)), 'Deleted')));
devotionalRoutes.post('/:id/read', catchAsync(async (req, res) => successResponse(res, await devotionals.markRead(actor(req), id(req)))));
devotionalRoutes.get('/streak', catchAsync(async (req, res) => successResponse(res, await devotionals.streak(actor(req)))));
devotionalRoutes.put('/reminder', catchAsync(async (req, res) => successResponse(res, await devotionals.setReminder(actor(req), req.body || {}), 'Saved')));
devotionalRoutes.get('/plans', catchAsync(async (req, res) => successResponse(res, await devotionals.plans(actor(req)))));
devotionalRoutes.post('/plans', catchAsync(async (req, res) => successResponse(res, await devotionals.createPlan(actor(req), req.body || {}), 'Plan created', 201)));
devotionalRoutes.get('/plans/:id', catchAsync(async (req, res) => successResponse(res, await devotionals.plan(actor(req), id(req)))));
devotionalRoutes.post('/plans/:id/start', catchAsync(async (req, res) => successResponse(res, await devotionals.startPlan(actor(req), id(req)), 'Plan started')));
devotionalRoutes.post('/plans/:id/days/:day', catchAsync(async (req, res) => successResponse(res, await devotionals.toggleDay(actor(req), id(req), Number(req.params.day), req.body?.done !== false))));

// ---- Prayer wall ----------------------------------------------------------------------
export const prayerRoutes = authed();
prayerRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await prayerWall.wall(actor(req), { filter: qs(req, 'filter', 10), category: qs(req, 'category', 20), page: Number(req.query.page) || 1 }))));
prayerRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await prayerWall.post(actor(req), req.body || {}), 'Your request is on the wall. We are praying with you.', 201)));
prayerRoutes.post('/:id/pray', catchAsync(async (req, res) => successResponse(res, await prayerWall.pray(actor(req), id(req)))));
prayerRoutes.post('/:id/answered', catchAsync(async (req, res) => successResponse(res, await prayerWall.answered(actor(req), id(req), req.body || {}), 'Praise God!')));
prayerRoutes.post('/:id/:action(hide|restore)', catchAsync(async (req, res) => successResponse(res, await prayerWall.moderate(actor(req), id(req), String(req.params.action)), 'Updated')));
prayerRoutes.delete('/:id', catchAsync(async (req, res) => successResponse(res, await prayerWall.remove(actor(req), id(req)), 'Deleted')));

// ---- Service screens ------------------------------------------------------------------
export const displayRoutes = authed();
displayRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await displays.list(actor(req)))));
displayRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await displays.save(actor(req), req.body || {}), 'Screen created', 201)));
displayRoutes.put('/:id', catchAsync(async (req, res) => successResponse(res, await displays.save(actor(req), req.body || {}, id(req)), 'Saved')));
displayRoutes.post('/:id/new-link', catchAsync(async (req, res) => successResponse(res, await displays.rotateLink(actor(req), id(req)), 'New link created — the old one stops working')));
displayRoutes.delete('/:id', catchAsync(async (req, res) => successResponse(res, await displays.remove(actor(req), id(req)), 'Deleted')));

// ---- Spending & budgets ---------------------------------------------------------------
export const spendingRoutes = authed();
spendingRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await spending.list(actor(req), { status: qs(req, 'status', 20), mine: req.query.mine === 'true', groupId: req.query.groupId ? uuidParam(req.query.groupId) : undefined }))));
spendingRoutes.get('/settings', catchAsync(async (req, res) => successResponse(res, await spending.settings(actor(req).churchId))));
spendingRoutes.put('/settings', catchAsync(async (req, res) => successResponse(res, await spending.saveSettings(actor(req), req.body || {}), 'Saved')));
spendingRoutes.get('/departments', catchAsync(async (req, res) => successResponse(res, await spending.myDepartments(actor(req)))));
spendingRoutes.get('/budgets', catchAsync(async (req, res) => successResponse(res, await spending.budgets(actor(req), Number(req.query.year) || undefined))));
spendingRoutes.post('/budgets', catchAsync(async (req, res) => successResponse(res, await spending.saveBudget(actor(req), req.body || {}), 'Budget added', 201)));
spendingRoutes.put('/budgets/:id', catchAsync(async (req, res) => successResponse(res, await spending.saveBudget(actor(req), req.body || {}, id(req)), 'Saved')));
spendingRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await spending.create(actor(req), req.body || {}), 'Request sent for approval', 201)));
spendingRoutes.get('/:id', catchAsync(async (req, res) => successResponse(res, await spending.get(actor(req), id(req)))));
spendingRoutes.post('/:id/decide', catchAsync(async (req, res) => successResponse(res, await spending.decide(actor(req), id(req), req.body || {}), 'Saved')));
spendingRoutes.post('/:id/pay', catchAsync(async (req, res) => successResponse(res, await spending.pay(actor(req), id(req), req.body || {}), 'Payment recorded')));
spendingRoutes.post('/:id/cancel', catchAsync(async (req, res) => successResponse(res, await spending.cancel(actor(req), id(req)), 'Cancelled')));

// ---- Bookings -------------------------------------------------------------------------
export const bookingRoutes = authed();
bookingRoutes.get('/resources', catchAsync(async (req, res) => successResponse(res, await bookings.resources(actor(req), req.query.all === 'true'))));
bookingRoutes.post('/resources', catchAsync(async (req, res) => successResponse(res, await bookings.saveResource(actor(req), req.body || {}), 'Added', 201)));
bookingRoutes.put('/resources/:id', catchAsync(async (req, res) => successResponse(res, await bookings.saveResource(actor(req), req.body || {}, id(req)), 'Saved')));
bookingRoutes.get('/resources/:id/availability', catchAsync(async (req, res) => successResponse(res, await bookings.availability(actor(req), id(req), qs(req, 'from', 40) || '', qs(req, 'to', 40) || ''))));
bookingRoutes.post('/check', catchAsync(async (req, res) => successResponse(res, await bookings.check(actor(req), req.body || {}))));
bookingRoutes.get('/', catchAsync(async (req, res) => successResponse(res, await bookings.list(actor(req), { from: qs(req, 'from', 40), to: qs(req, 'to', 40), status: qs(req, 'status', 20), mine: req.query.mine === 'true', resourceId: req.query.resourceId ? uuidParam(req.query.resourceId) : undefined }))));
bookingRoutes.post('/', catchAsync(async (req, res) => successResponse(res, await bookings.book(actor(req), req.body || {}), 'Booking sent', 201)));
bookingRoutes.post('/:id/decide', catchAsync(async (req, res) => successResponse(res, await bookings.decide(actor(req), id(req), req.body || {}), 'Saved')));
bookingRoutes.post('/:id/cancel', catchAsync(async (req, res) => successResponse(res, await bookings.cancel(actor(req), id(req)), 'Cancelled')));
bookingRoutes.post('/:id/paid', catchAsync(async (req, res) => successResponse(res, await bookings.markPaid(actor(req), id(req), req.body || {}), 'Marked as paid')));

// ---- Public (no login) ----------------------------------------------------------------
export const publicMinistryRoutes = Router();
publicMinistryRoutes.get('/verify/:token', catchAsync(async (req, res) => successResponse(res, await records.verify(String(req.params.token)))));
publicMinistryRoutes.get('/public/surveys/:token', catchAsync(async (req, res) => successResponse(res, await surveys.publicGet(String(req.params.token)))));
publicMinistryRoutes.post('/public/surveys/:token', catchAsync(async (req, res) => {
    const fp = crypto.createHash('sha256').update(`${req.ip}|${req.headers['user-agent'] || ''}`).digest('hex');
    successResponse(res, await surveys.publicAnswer(String(req.params.token), req.body || {}, fp), 'Thank you for answering!');
}));
publicMinistryRoutes.get('/screens/:token', catchAsync(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    successResponse(res, await displays.feed(String(req.params.token)));
}));
publicMinistryRoutes.get('/podcast/:slug.xml', catchAsync(async (req, res) => {
    const xml = await sermons.feedXml(String(req.params.slug));
    res.setHeader('Content-Type', 'application/rss+xml; charset=utf-8');
    res.setHeader('Cache-Control', 'public, max-age=900');
    res.send(xml);
}));
publicMinistryRoutes.get('/site/:churchSlug/sermons', catchAsync(async (req, res) => {
    const church = await churchBySlug(String(req.params.churchSlug));
    successResponse(res, await sermons.list(null, church.id, { q: qs(req, 'q'), speaker: qs(req, 'speaker'), series: qs(req, 'series'), page: Number(req.query.page) || 1, publishedOnly: true }));
}));
