// src/routes/memberAccounts.routes.ts
// Logins for members. Mounted at /members (before the legacy member router) and
// the public invite acceptance at /auth/invite.
import { Router } from 'express';
import { authenticate } from '@middleware/authenticate';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { accountInvites, STAFF_ROLES } from '@services/AccountInviteService';
import { actor, isUuid, qs, requireCan, uuidParam } from '@utils/routeHelpers';

export const memberAccountRoutes = Router();

const channelsOf = (v: unknown): Array<'email' | 'sms' | 'whatsapp'> => {
    const list = Array.isArray(v) ? v.map(String) : ['email'];
    const ok = list.filter((c) => c === 'email' || c === 'sms' || c === 'whatsapp') as Array<'email' | 'sms' | 'whatsapp'>;
    return ok.length ? ok : ['email'];
};

// Members with no login yet (members.view through the module guard)
memberAccountRoutes.get('/accounts/without-login', authenticate, catchAsync(async (req, res) => {
    successResponse(res, await accountInvites.withoutAccounts(actor(req).churchId, qs(req, 'q')));
}));

// Login status for the members on screen: ?ids=a,b,c
memberAccountRoutes.get('/accounts/status', authenticate, catchAsync(async (req, res) => {
    const ids = String(req.query.ids || '').split(',').filter(isUuid).slice(0, 200);
    successResponse(res, await accountInvites.statusFor(actor(req).churchId, ids));
}));

// Send (or re-send) login details. Body: { memberIds: [...] | "all", channels: ["email","sms"] }
memberAccountRoutes.post('/accounts/invite', authenticate, catchAsync(async (req, res) => {
    const a = actor(req);
    const raw = req.body?.memberIds;
    const ids = raw === 'all' ? 'all' : Array.isArray(raw) ? raw.filter(isUuid) : [];
    if (ids !== 'all' && !ids.length) throw new AppError('Choose at least one member', 400);
    const result = await accountInvites.invite(a, ids, channelsOf(req.body?.channels));
    successResponse(res, result, `Login details sent to ${result.invited.length} member(s)${result.skipped.length ? `, ${result.skipped.length} skipped` : ''}`);
}));

// Make a member staff (or change their role). Needs access-control edit as well.
memberAccountRoutes.post('/:id/make-staff', authenticate, catchAsync(async (req, res) => {
    const a = actor(req);
    await requireCan(a, 'access_control', 'edit');
    const role = String(req.body?.role || 'staff');
    if (!(STAFF_ROLES as readonly string[]).includes(role) && role !== 'member') throw new AppError('Unknown role', 400);
    const out = await accountInvites.makeStaff(a, uuidParam(req.params.id), role, channelsOf(req.body?.channels));
    successResponse(res, out, out.invited ? `Login created and role set to ${role.replace(/_/g, ' ')}` : `Role set to ${role.replace(/_/g, ' ')}`);
}));

export const inviteAcceptRoutes = Router();

inviteAcceptRoutes.get('/:token', catchAsync(async (req, res) => {
    successResponse(res, await accountInvites.verify(String(req.params.token).slice(0, 100)));
}));

inviteAcceptRoutes.post('/:token', catchAsync(async (req, res) => {
    successResponse(res, await accountInvites.accept(String(req.params.token).slice(0, 100), String(req.body?.password || '')), 'Password set — you can sign in now');
}));
