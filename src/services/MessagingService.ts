// src/services/MessagingService.ts
// One place to send SMS, WhatsApp and email on behalf of a church. SMS and
// WhatsApp always debit the church's own units first and refund on failure.
import { pool } from '@config/database';
import logger from '@config/logger';
import { getSendchamp } from '@config/sendchamp';
import { debitUnits, creditUnits } from '@services/UnitLedger';
import { sendEmailMessage, wrapEmailLayout } from '@services/EmailProvider';
import { platformSettings } from '@services/PlatformSettingsService';
import { sendWhatsAppText } from '@services/CommProviders';
import { hasOptedOut } from '@services/ConsentGate';

export type MessageChannel = 'sms' | 'email' | 'whatsapp' | 'in_app';

export const smsPages = (message: string): number => {
    const unicode = /[^\x00-\x7F]/.test(message);
    const single = unicode ? 70 : 160;
    const multi = unicode ? 67 : 153;
    return message.length <= single ? 1 : Math.ceil(message.length / multi);
};

export const normalisePhone = (phone: string, countryCode = '234'): string | null => {
    if (!phone) return null;
    let digits = String(phone).replace(/\D/g, '');
    if (!digits) return null;
    if (digits.startsWith('00')) digits = digits.slice(2);
    if (digits.startsWith('0')) digits = countryCode + digits.slice(1);
    else if (digits.length <= 10) digits = countryCode + digits;
    return digits.length >= 10 && digits.length <= 15 ? digits : null;
};

export const fillTemplate = (template: string, vars: Record<string, string | number | undefined | null>): string =>
    (template || '').replace(/\{\{\s*(\w+)\s*\}\}|#(\w+)/g, (match, a, b) => {
        const key = (a || b || '').toLowerCase();
        const found = Object.entries(vars).find(([k]) => k.toLowerCase() === key);
        return found && found[1] !== undefined && found[1] !== null ? String(found[1]) : match.startsWith('#') ? match : '';
    });

const htmlToPlain = (html: string) => html.replace(/<br\s*\/?>/gi, '\n').replace(/<\/p>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').trim();

export interface SendResult {
    success: boolean;
    channel: MessageChannel;
    to: string;
    units?: number;
    error?: string;
    externalId?: string;
}

async function senderIdFor(churchId: string): Promise<string> {
    try {
        const { rows } = await pool.query(
            `SELECT sender_id FROM sms_sender_ids WHERE church_id = $1 AND status = 'approved' ORDER BY is_default DESC LIMIT 1`,
            [churchId]
        );
        if (rows[0]?.sender_id) return rows[0].sender_id;
    } catch {
        /* table may not exist in older environments */
    }
    return process.env.SENDCHAMP_SENDER_NAME || 'ChurchMS';
}

/**
 * Learn the real Sendchamp cost per page from wallet-balance deltas.
 * Sendchamp send responses don't reliably include the balance, so pages are
 * accumulated in memory and the balance is sampled at most every 10 minutes.
 * A sample is only used when one channel had traffic in the window, so SMS and
 * WhatsApp costs aren't mixed up.
 */
const pendingPages: Record<'sms' | 'whatsapp', number> = { sms: 0, whatsapp: 0 };
let lastBalanceSampleAt = 0;
let sampling = false;
async function observeProviderCost(channel: 'sms' | 'whatsapp', pages: number, result: any) {
    if (pages > 0) pendingPages[channel] += pages;
    let balance = Number(result?.balance);
    if (!Number.isFinite(balance)) {
        if (sampling || Date.now() - lastBalanceSampleAt < 10 * 60 * 1000) return;
        sampling = true;
        try {
            balance = (await getSendchamp().getBalance()).balance;
        } catch {
            return;
        } finally {
            sampling = false;
            lastBalanceSampleAt = Date.now();
        }
    }
    const other = channel === 'sms' ? 'whatsapp' : 'sms';
    const mixed = pendingPages[other] > 0;
    pages = pendingPages[channel];
    pendingPages.sms = 0;
    pendingPages.whatsapp = 0;
    if (!Number.isFinite(balance)) return;
    if (mixed) pages = 0; // still record the balance as the new baseline
    try {
        const key = `provider_observed_${channel}`;
        const prev = await platformSettings.get<any>(key, null);
        const value: any = { provider: 'sendchamp', lastBalance: balance, at: new Date().toISOString(), costPerUnit: prev?.costPerUnit ?? null, samples: prev?.samples || 0 };
        if (pages > 0 && prev?.lastBalance && prev.lastBalance > balance) {
            const perPage = (prev.lastBalance - balance) / pages;
            // Ignore outliers (top-ups or concurrent sends) — keep a running median-ish average
            if (perPage > 0 && perPage < 100) {
                value.costPerUnit = prev?.costPerUnit ? Math.round(((prev.costPerUnit * Math.min(prev.samples, 19) + perPage) / (Math.min(prev.samples, 19) + 1)) * 100) / 100 : Math.round(perPage * 100) / 100;
                value.samples = (prev?.samples || 0) + 1;
            }
        }
        await platformSettings.set(key, value);
    } catch (error) {
        logger.debug('observeProviderCost failed', error);
    }
}

/** Work notifications to staff/leaders are not member marketing; opt-outs don't apply. */
const INTERNAL_TYPES = new Set(['event_absence', 'celebration_digest', 'follow_up_reminder', 'attendance_flag', 'approval', 'security']);

export class MessagingService {
    async sendSms(churchId: string, to: string, message: string, opts: { reference: string; recipientName?: string; userId?: string; memberId?: string } ): Promise<SendResult> {
        const phone = normalisePhone(to);
        if (!phone) return { success: false, channel: 'sms', to, error: 'Invalid phone number' };
        const units = smsPages(message);
        try {
            await debitUnits(churchId, 'sms', units, { reference: opts.reference, description: `SMS to ${opts.recipientName || phone.slice(-4).padStart(phone.length, '*')}`, userId: opts.userId });
        } catch (error: any) {
            return { success: false, channel: 'sms', to: phone, units, error: error.message };
        }

        let messageRowId: string | null = null;
        try {
            const { rows } = await pool.query(
                `INSERT INTO sms_messages (church_id, member_id, phone_number, recipient_name, message, sender_id, direction, units, delivery_status, created_by)
                 VALUES ($1,$2,$3,$4,$5,$6,'outbound',$7,'pending',$8) RETURNING id`,
                [churchId, opts.memberId || null, phone, opts.recipientName || null, message, await senderIdFor(churchId), units, opts.userId || null]
            );
            messageRowId = rows[0]?.id || null;
        } catch {
            /* sms_messages history is best-effort */
        }

        try {
            const sendchamp = getSendchamp();
            const result = await sendchamp.sendSMS({ to: phone, from: await senderIdFor(churchId), sms: message });
            if (messageRowId) await pool.query(`UPDATE sms_messages SET delivery_status = 'sent', provider_message_id = $2, sent_at = NOW() WHERE id = $1`, [messageRowId, result?.message_id || null]).catch(() => undefined);
            observeProviderCost('sms', units, result);
            return { success: true, channel: 'sms', to: phone, units, externalId: result?.message_id };
        } catch (error: any) {
            await creditUnits(churchId, 'sms', units, { type: 'refund', reference: `${opts.reference}-refund`, description: 'Refund: SMS not delivered to provider' }).catch(() => undefined);
            if (messageRowId) await pool.query(`UPDATE sms_messages SET delivery_status = 'failed', error_message = $2 WHERE id = $1`, [messageRowId, String(error.message).slice(0, 500)]).catch(() => undefined);
            return { success: false, channel: 'sms', to: phone, units, error: error.message };
        }
    }

    async sendWhatsApp(churchId: string, to: string, message: string, opts: { reference: string; recipientName?: string; userId?: string }): Promise<SendResult> {
        const phone = normalisePhone(to);
        if (!phone) return { success: false, channel: 'whatsapp', to, error: 'Invalid phone number' };
        try {
            await debitUnits(churchId, 'whatsapp', 1, { reference: opts.reference, description: `WhatsApp to ${opts.recipientName || 'recipient'}`, userId: opts.userId });
        } catch (error: any) {
            return { success: false, channel: 'whatsapp', to: phone, units: 1, error: error.message };
        }
        try {
            const result = await sendWhatsAppText(phone, message, { name: opts.recipientName });
            if (result.provider === 'sendchamp') observeProviderCost('whatsapp', 1, result.raw);
            return { success: true, channel: 'whatsapp', to: phone, units: 1, externalId: result.messageId };
        } catch (error: any) {
            await creditUnits(churchId, 'whatsapp', 1, { type: 'refund', reference: `${opts.reference}-refund`, description: 'Refund: WhatsApp not delivered to provider' }).catch(() => undefined);
            return { success: false, channel: 'whatsapp', to: phone, units: 1, error: error.message };
        }
    }

    async sendEmail(churchId: string, to: string, subject: string, html: string, opts: { reference: string; recipientName?: string; churchName?: string; userId?: string; replyTo?: string }): Promise<SendResult> {
        if (!to || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(to)) return { success: false, channel: 'email', to, error: 'Invalid email address' };
        const billEmail = await platformSettings.get<boolean>('email_billing_enabled', false);
        if (billEmail) {
            try {
                await debitUnits(churchId, 'email', 1, { reference: opts.reference, description: `Email to ${opts.recipientName || 'recipient'}`, userId: opts.userId });
            } catch (error: any) {
                return { success: false, channel: 'email', to, error: error.message };
            }
        }
        const result = await sendEmailMessage({
            to,
            toName: opts.recipientName,
            subject,
            html: wrapEmailLayout(html, { churchName: opts.churchName }),
            text: htmlToPlain(html),
            replyTo: opts.replyTo,
            fromName: opts.churchName,
        });
        if (!result.success && billEmail) {
            await creditUnits(churchId, 'email', 1, { type: 'refund', reference: `${opts.reference}-refund`, description: 'Refund: email not sent' }).catch(() => undefined);
        }
        return { success: result.success, channel: 'email', to, error: result.error, externalId: result.messageId };
    }

    async sendInApp(churchId: string, userId: string, title: string, message: string, extra: { type?: string; actionUrl?: string; entityType?: string; entityId?: string; data?: any } = {}) {
        await pool.query(
            `INSERT INTO notifications (church_id, user_id, type, title, message, action_type, action_url, entity_type, entity_id, data)
             VALUES ($1,$2,$3,$4,$5,'navigate',$6,$7,$8,$9)`,
            [churchId, userId, extra.type || 'general', title.slice(0, 250), message, extra.actionUrl || null, extra.entityType || null, extra.entityId || null, JSON.stringify(extra.data || {})]
        );
    }

    /** Send the same logical message on several channels; plain text is derived for SMS/WhatsApp. */
    async multiChannel(
        churchId: string,
        recipient: { name?: string; phone?: string | null; email?: string | null; userId?: string | null; memberId?: string },
        channels: MessageChannel[],
        content: { subject: string; html: string; text?: string },
        meta: { reference: string; churchName?: string; userId?: string; actionUrl?: string; type?: string; internal?: boolean }
    ): Promise<SendResult[]> {
        const results: SendResult[] = [];
        const text = content.text || htmlToPlain(content.html);
        for (const channel of channels) {
            // Respect per-channel opt-outs for automated messages too
            if (!meta.internal && !INTERNAL_TYPES.has(meta.type || '') &&
                (channel === 'sms' || channel === 'whatsapp' || channel === 'email') &&
                (await hasOptedOut(churchId, channel, { memberId: recipient.memberId, phone: recipient.phone, email: recipient.email }).catch(() => true))) {
                results.push({ success: false, channel, to: (channel === 'email' ? recipient.email : recipient.phone) || '', error: 'Recipient opted out of this channel' });
                continue;
            }
            if (channel === 'sms' && recipient.phone) results.push(await this.sendSms(churchId, recipient.phone, text, { reference: `${meta.reference}-sms`, recipientName: recipient.name, userId: meta.userId, memberId: recipient.memberId }));
            if (channel === 'whatsapp' && recipient.phone) results.push(await this.sendWhatsApp(churchId, recipient.phone, text, { reference: `${meta.reference}-wa`, recipientName: recipient.name, userId: meta.userId }));
            if (channel === 'email' && recipient.email) results.push(await this.sendEmail(churchId, recipient.email, content.subject, content.html, { reference: `${meta.reference}-email`, recipientName: recipient.name, churchName: meta.churchName, userId: meta.userId }));
            if (channel === 'in_app' && recipient.userId) {
                try {
                    await this.sendInApp(churchId, recipient.userId, content.subject, text.slice(0, 1000), { type: meta.type, actionUrl: meta.actionUrl });
                    results.push({ success: true, channel: 'in_app', to: recipient.userId });
                } catch (error: any) {
                    results.push({ success: false, channel: 'in_app', to: recipient.userId, error: error.message });
                }
            }
        }
        return results;
    }
}

export const messaging = new MessagingService();
export { htmlToPlain };
