import { publicFormGuard } from '@middleware/publicFormGuard';
import { refreshCookieMiddleware } from '@middleware/refreshCookie';
import { Router } from 'express';
import { moduleGuard } from '@middleware/requirePermission';
import authRoutes from './auth.routes';
import churchRoutes from './church.routes';
import memberRoutes from './member.routes';
import eventRoutes from './event.routes';
import eventExtrasRoutes from './eventExtras.routes';
import attendanceRoutes from './attendance.routes';
import reportRoutes from './report.routes';
import groupRoutes from './group.routes';
import familyRoutes from './family.routes';
import serviceReportRoutes from './serviceReport.routes';
import notificationRoutes from './notification.routes';
import firstTimerRoutes from '@/routes/firstTimer.routes';
import followUpRoutes from './followup.routes';
import registrationRoutes from './registrationRoutes';
import profileRoutes from './profileRoutes';
import userProfileRoutes from './user-profileRoutes';
import userNotificationRoutes from './notificationRoutes';
import auditLogRoutes from './auditLogRoutes';
import supportRoutes from './supportRoutes';
import celebrationRoutes from './celebrationRoutes';
import memberSelfUpdateRoutes from './memberSelfUpdateRoutes';
import smsRoutes from './sms.routes';
import emailRoutes from './email.routes';
import whatsappRoutes from './whatsapp.routes';
import voiceRoutes from './voice.routes';
import walletRoutes from './wallet.routes';
import financialRoutes from './financial.routes';
import accessRoutes from './access.routes';
import approvalRoutes from './approval.routes';
import analyticsRoutes from './analytics.routes';
import billingRoutes from './billing.routes';
import emailPublicRoutes from './email.public.routes';
import ledgerRoutes from './ledger.routes';
import givingRoutes from './giving.routes';
import platformRoutes from './platform.routes';
import mobileRoutes from './mobile.routes';
import forumRoutes from './forum.routes';
import mediaRoutes from './media.routes';
import marketplaceRoutes from './marketplace.routes';
import fellowshipRoutes from './fellowship.routes';
import zoomRoutes from './zoom.routes';
import testimonyRoutes from './testimony.routes';
import websiteRoutes from './website.routes';
import siteRoutes from './site.routes';
import communicationScheduleRoutes from './communicationSchedule.routes';
import firstTimerConversionRoutes from './firstTimerConversion.routes';
import { memberAccountRoutes, inviteAcceptRoutes } from './memberAccounts.routes';
import { integrationsRoutes, zohoBooksRoutes } from './integrations.routes';
import {
    attendanceExtras,
    celebrationExtras,
    financialExtras,
    firstTimerExtras,
    privacyRoutes,
    reportExtras,
} from './extras.routes';

import {
    bookingRoutes, careAlertRoutes, classRoutes, devotionalRoutes, displayRoutes, householdRoutes, kidsRoutes, prayerRoutes,
    publicMinistryRoutes, recordRoutes, rotaRoutes, sermonRoutes, spendingRoutes, structureRoutes, surveyRoutes, welfareRoutes,
} from './ministry.routes';

const router = Router();

// Module-level access control for every module route (role + department + user grants)
// Rate limits + bot check on every public form endpoint
router.use(publicFormGuard);
router.use(moduleGuard);
// Web sign-ins: refresh tokens are moved out of response bodies into an HttpOnly cookie
router.use(refreshCookieMiddleware);

// Ministry suite — public endpoints first (certificate check, survey link, foyer screen, podcast)
router.use('/', publicMinistryRoutes);
router.use('/kids', kidsRoutes);
router.use('/welfare', welfareRoutes);
router.use('/records', recordRoutes);
router.use('/household', householdRoutes);
router.use('/care-alerts', careAlertRoutes);
router.use('/rotas', rotaRoutes);
router.use('/structure', structureRoutes);
router.use('/classes', classRoutes);
router.use('/surveys', surveyRoutes);
router.use('/sermons', sermonRoutes);
router.use('/devotionals', devotionalRoutes);
router.use('/prayer', prayerRoutes);
router.use('/screens', displayRoutes);
router.use('/spending', spendingRoutes);
router.use('/bookings', bookingRoutes);

router.use('/auth/invite', inviteAcceptRoutes);
router.use('/auth', authRoutes);
router.use('/church', churchRoutes);
router.use('/access', accessRoutes);
router.use('/approvals', approvalRoutes);
router.use('/analytics', analyticsRoutes);
router.use('/billing', billingRoutes);
router.use('/giving', givingRoutes);
router.use('/platform', platformRoutes);
router.use('/mobile', mobileRoutes);
router.use('/community', forumRoutes);
router.use('/integrations', integrationsRoutes);
router.use('/privacy', privacyRoutes);

// Uploaded images/videos (public GET), members' marketplace, house fellowships,
// Zoom, testimonies, the church website (admin + public), scheduled messages
router.use('/media', mediaRoutes);
router.use('/marketplace', marketplaceRoutes);
router.use('/fellowships', fellowshipRoutes);
router.use('/zoom', zoomRoutes);
router.use('/testimonies', testimonyRoutes);
router.use('/website', websiteRoutes);
router.use('/site/:churchSlug', siteRoutes);
router.use('/communication-schedules', communicationScheduleRoutes);

router.use('/members', memberAccountRoutes);
router.use('/members', memberRoutes);

// Feature extensions are mounted before the legacy router on the same prefix
router.use('/events', eventExtrasRoutes);
router.use('/events', eventRoutes);
router.use('/attendance', attendanceExtras);
router.use('/attendance', attendanceRoutes);
router.use('/financials/zoho-books', zohoBooksRoutes);
router.use('/financials/ledger', ledgerRoutes);
router.use('/financials', financialExtras);
router.use('/financials', financialRoutes);
router.use('/reports', reportExtras);
router.use('/reports', reportRoutes);
router.use('/celebrations', celebrationExtras);
router.use('/celebrations', celebrationRoutes);
router.use('/first-timers', firstTimerConversionRoutes);
router.use('/first-timers', firstTimerExtras);
router.use('/first-timers', firstTimerRoutes);

router.use('/follow-up', followUpRoutes);
router.use('/groups', groupRoutes);
router.use('/families', familyRoutes);
router.use('/service-reports', serviceReportRoutes);
router.use('/notifications', userNotificationRoutes);
router.use('/registrations', registrationRoutes);
router.use('/profile', userProfileRoutes);
router.use('/send-notifications', notificationRoutes);
router.use('/audit-logs', auditLogRoutes);
router.use('/support', supportRoutes);
router.use('/member-self-update', memberSelfUpdateRoutes);
router.use('/sms', smsRoutes);
router.use('/email', emailPublicRoutes);
router.use('/email', emailRoutes);
router.use('/whatsapp', whatsappRoutes);
router.use('/wallet', walletRoutes);
router.use('/voice', voiceRoutes);

// Profile completion routes (public)
router.use('/', profileRoutes);

export default router;
