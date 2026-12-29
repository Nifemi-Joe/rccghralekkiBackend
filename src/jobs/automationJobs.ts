// src/jobs/automationJobs.ts
// Background automations. Each run takes a Postgres advisory lock so that only
// one instance executes it when the API is scaled horizontally; every message
// is additionally de-duplicated through automation_log.
import cron, { ScheduledTask } from 'node-cron';
import { pool } from '@config/database';
import logger from '@config/logger';
import { celebrationAutomation } from '@services/CelebrationAutomationService';
import { careAutomation } from '@services/CareAutomationService';
import { privacyService } from '@services/PrivacyService';
import { billingService } from '@services/BillingService';
import { zohoBooks } from '@services/ZohoBooksService';
import { backupService } from '@services/BackupService';
import { ledger } from '@services/LedgerService';
import { providerHealth } from '@services/ProviderHealth';
import { givingService } from '@services/GivingService';
import { subscriptionService } from '@services/SubscriptionService';
import { mobileService } from '@services/MobileService';
import { zohoCampaigns } from '@services/ZohoCampaignsService';
import { communicationSchedules } from '@services/CommunicationScheduleService';
import { marketplace } from '@services/MarketplaceService';
import { fellowships } from '@services/FellowshipService';
import { firstTimerConversion } from '@services/FirstTimerConversionService';
import { careAlerts } from '@services/ministry/CareAlertService';
import { rotas } from '@services/ministry/RotaService';
import { devotionals } from '@services/ministry/DevotionalService';

async function withLock(id: number, name: string, fn: () => Promise<any>) {
    const client = await pool.connect();
    try {
        const { rows } = await client.query('SELECT pg_try_advisory_lock($1) AS ok', [id]);
        if (!rows[0]?.ok) return;
        const started = Date.now();
        try {
            await fn();
            logger.info(`[job] ${name} finished in ${Date.now() - started}ms`);
        } catch (error) {
            logger.error(`[job] ${name} failed`, error);
        } finally {
            await client.query('SELECT pg_advisory_unlock($1)', [id]).catch(() => undefined);
        }
    } finally {
        client.release();
    }
}

const tasks: ScheduledTask[] = [];

export function startAutomationJobs() {
    // Birthdays/anniversaries: hourly; each church acts at its own local send hour
    tasks.push(cron.schedule('5 * * * *', () => withLock(91001, 'celebrations', () => celebrationAutomation.runAll())));
    // First-timer check-up reminders (Day 1/3/7/14/30)
    tasks.push(cron.schedule('20 * * * *', () => withLock(91002, 'first-timer reminders', () => careAutomation.runAll())));
    // Regular-attendee absence flags, nightly
    tasks.push(cron.schedule('30 2 * * *', () => withLock(91003, 'absence flags', () => careAutomation.runAbsenceDetectionAll())));
    // Data retention (NDPA/GDPR storage limitation), nightly
    tasks.push(cron.schedule('15 3 * * *', () => withLock(91004, 'retention', () => privacyService.applyRetentionAll())));
    // Expire stale approval requests
    tasks.push(cron.schedule('0 4 * * *', () => withLock(91005, 'approval expiry', async () => {
        await pool.query(`UPDATE approval_requests SET status = 'cancelled', checker_note = 'Expired without a decision', updated_at = NOW()
                          WHERE status = 'pending' AND expires_at < NOW()`);
    })));
    // Recover purchases whose webhook never arrived
    tasks.push(cron.schedule('*/15 * * * *', () => withLock(91006, 'payment reconciliation', async () => {
        if (!process.env.PAYSTACK_SECRET_KEY) return;
        const { rows } = await pool.query(
            `SELECT reference FROM payment_intents WHERE status = 'initialized'
             AND created_at < NOW() - INTERVAL '10 minutes' AND created_at > NOW() - INTERVAL '3 days' LIMIT 50`
        );
        for (const { reference } of rows) {
            await billingService.confirmPayment(reference).catch((e) => logger.warn(`Reconcile ${reference}: ${e.message}`));
        }
        await pool.query(`UPDATE payment_intents SET status = 'abandoned', updated_at = NOW() WHERE status = 'initialized' AND created_at < NOW() - INTERVAL '3 days'`);
    })));
    // Optional: pay the provider automatically every Monday from your Paystack balance
    if (process.env.PROVIDER_AUTO_SETTLE === 'true') {
        tasks.push(cron.schedule('0 9 * * 1', () => withLock(91007, 'provider settlement', () => billingService.autoTransferOwed())));
    }
    // Encrypted backups to every destination: S3-compatible, local disk, Zoho WorkDrive (01:10)
    tasks.push(cron.schedule(process.env.BACKUP_CRON || '10 1 * * *', () => withLock(91008, 'backups', () => backupService.backupAll())));
    // Zoho Books mirror (01:40) and Campaigns unsubscribes (05:30) — skipped while a provider is disabled/suspended
    tasks.push(cron.schedule('40 1 * * *', () => withLock(91009, 'zoho books sync', async () => {
        if (await providerHealth.isUsable('zoho_books')) await zohoBooks.syncAll();
    })));
    tasks.push(cron.schedule('30 5 * * *', () => withLock(91010, 'zoho campaigns unsubscribes', async () => {
        if (await providerHealth.isUsable('zoho_campaigns')) await zohoCampaigns.syncUnsubscribes();
    })));
    // Built-in accounting: post new/edited finance records to the books every 10 minutes
    tasks.push(cron.schedule('*/10 * * * *', () => withLock(91011, 'ledger auto-post', () => ledger.postAll())));
    // Subscription renewal reminders for providers (08:05) and provider status cache refresh
    tasks.push(cron.schedule('5 8 * * *', () => withLock(91012, 'provider renewal reminders', () => providerHealth.renewalReminders())));
    // Online giving: confirm payments whose webhook never arrived
    tasks.push(cron.schedule('*/15 * * * *', () => withLock(91013, 'giving reconciliation', () => givingService.reconcile())));
    // Church plan subscriptions: reminders, grace period, downgrade (07:20)
    tasks.push(cron.schedule('20 7 * * *', () => withLock(91014, 'subscription lifecycle', () => subscriptionService.runLifecycle())));
    // Push new in-app notifications to the mobile app
    tasks.push(cron.schedule('* * * * *', () => withLock(91015, 'mobile push', async () => { await mobileService.pushPending(); })));
    // Scheduled (recurring) messages
    tasks.push(cron.schedule('* * * * *', () => withLock(91016, 'scheduled messages', () => communicationSchedules.runDue())));
    // Marketplace: unpaid orders, store fee expiry and reminders; missed payment webhooks
    tasks.push(cron.schedule('*/30 * * * *', () => withLock(91017, 'marketplace lifecycle', () => marketplace.lifecycle())));
    tasks.push(cron.schedule('*/10 * * * *', () => withLock(91018, 'marketplace reconciliation', () => marketplace.reconcile())));
    // House fellowship reminders an hour before each meeting
    tasks.push(cron.schedule('*/5 * * * *', () => withLock(91019, 'fellowship reminders', () => fellowships.sendReminders())));
    // First timers who already qualify for membership by visits
    tasks.push(cron.schedule('45 2 * * *', () => withLock(91020, 'first-timer auto conversion', () => firstTimerConversion.sweepAll())));
    // Ministry suite: care alerts after the absence detector (02:30), rota and devotional reminders
    tasks.push(cron.schedule('10 3 * * *', () => withLock(91021, 'care alerts', () => careAlerts.runAll())));
    tasks.push(cron.schedule('*/15 * * * *', () => withLock(91022, 'rota reminders', () => rotas.sendReminders())));
    tasks.push(cron.schedule('*/10 * * * *', () => withLock(91023, 'devotional reminders', () => devotionals.sendReminders())));
    void providerHealth.refresh(true);
    logger.info(`Automation jobs scheduled (${tasks.length})`);
}

export function stopAutomationJobs() {
    for (const t of tasks) t.stop();
    tasks.length = 0;
}
