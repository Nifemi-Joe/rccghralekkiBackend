// src/services/EmailProvider.ts
// Email transport selection (first configured wins; on failure the next
// configured provider is tried, so a provider outage doesn't stop mail —
// ISO 27001 A.5.30 ICT readiness for business continuity):
//   1. Zoho CPaaS / ZeptoMail (ZOHO_CPAAS_MAIL_TOKEN + ZOHO_CPAAS_FROM_ADDRESS)
//   2. Brevo transactional API (BREVO_API_KEY)
//   3. Resend API (RESEND_API_KEY)
//   4. SMTP via nodemailer (SMTP_* vars)
// HTTP APIs are preferred because many hosts block outbound SMTP ports.
import axios from 'axios';
import logger from '@config/logger';
import { cpaasChannels, cpaasSendEmail } from '@config/zohoCpaas';
import { providerHealth, ProviderKey } from '@services/ProviderHealth';

export interface OutgoingEmail {
    to: string;
    toName?: string;
    subject: string;
    html: string;
    text?: string;
    replyTo?: string;
    fromName?: string;
    fromEmail?: string;
    /** Part of a mass send: Zoho CPaaS (transactional-only) is skipped. */
    bulk?: boolean;
}

export interface EmailSendResult {
    success: boolean;
    messageId?: string;
    provider: 'zoho' | 'brevo' | 'resend' | 'smtp' | 'none';
    error?: string;
}

const htmlToText = (html: string) =>
    html
        .replace(/<style[\s\S]*?<\/style>/gi, '')
        .replace(/<script[\s\S]*?<\/script>/gi, '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<\/(p|div|h[1-6]|li)>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .replace(/&nbsp;/g, ' ')
        .replace(/&amp;/g, '&')
        .replace(/\n{3,}/g, '\n\n')
        .trim();

/** Remove script/iframe/event-handler content from user-authored HTML. */
export const sanitizeEmailHtml = (html: string): string =>
    (html || '')
        .replace(/<\s*(script|iframe|object|embed|form)[\s\S]*?<\s*\/\s*\1\s*>/gi, '')
        .replace(/<\s*(script|iframe|object|embed|form)[^>]*\/?>/gi, '')
        .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, '')
        .replace(/(href|src)\s*=\s*("|')\s*javascript:[^"']*\2/gi, '$1="#"');

/** Wrap rich-text content in a responsive, branded email layout. */
export const wrapEmailLayout = (bodyHtml: string, opts: { churchName?: string; footer?: string } = {}) => `<!DOCTYPE html>
<html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"></head>
<body style="margin:0;padding:0;background:#f4f5f7;font-family:Arial,Helvetica,sans-serif;color:#1f2937">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#f4f5f7;padding:24px 0">
<tr><td align="center">
<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="max-width:600px;width:100%;background:#ffffff;border-radius:12px;overflow:hidden">
${opts.churchName ? `<tr><td style="background:#1e3a8a;color:#ffffff;padding:18px 28px;font-size:18px;font-weight:bold">${opts.churchName}</td></tr>` : ''}
<tr><td style="padding:28px;font-size:15px;line-height:1.6">${sanitizeEmailHtml(bodyHtml)}</td></tr>
<tr><td style="padding:16px 28px;background:#f9fafb;color:#6b7280;font-size:12px;line-height:1.5">
${opts.footer || 'You are receiving this because you are part of our church family. Reply to this email to update your preferences or ask us to stop.'}
</td></tr></table></td></tr></table></body></html>`;

type Provider = Exclude<EmailSendResult['provider'], 'none'>;

const HEALTH_KEY: Record<Provider, ProviderKey> = { zoho: 'zoho_cpaas_mail', brevo: 'brevo', resend: 'resend', smtp: 'smtp' };

/** Every provider that has credentials, in preference order. */
const allConfiguredProviders = (bulk = false): Provider[] => {
    const list: Provider[] = [];
    if (cpaasChannels().email && !bulk) list.push('zoho');
    if (process.env.BREVO_API_KEY) list.push('brevo');
    if (process.env.RESEND_API_KEY) list.push('resend');
    if (process.env.SMTP_HOST && process.env.SMTP_USER) list.push('smtp');
    return list;
};

/**
 * Configured providers that are not disabled or suspended. If every one is
 * suspended we still try them (better a slow attempt than no email), but a
 * provider switched off by the platform owner is never used.
 */
const configuredProviders = (bulk = false): Provider[] => {
    const all = allConfiguredProviders(bulk).filter((p) => !providerHealth.isDisabled(HEALTH_KEY[p]));
    const healthy = all.filter((p) => providerHealth.isUsableSync(HEALTH_KEY[p]));
    return healthy.length ? healthy : all;
};

export const activeEmailProvider = (): EmailSendResult['provider'] => configuredProviders()[0] || 'none';

const maskEmail = (e: string) => e.replace(/^(.{2}).*(@.*)$/, '$1***$2');

async function sendVia(provider: Provider, email: OutgoingEmail, text: string): Promise<EmailSendResult> {
    const fromEmail = email.fromEmail || process.env.EMAIL_FROM_ADDRESS || process.env.SMTP_FROM_EMAIL || process.env.SMTP_USER || 'no-reply@example.com';
    const fromName = email.fromName || process.env.EMAIL_FROM_NAME || process.env.SMTP_FROM_NAME || 'Church Management';

    if (provider === 'zoho') {
        // CPaaS only sends from its verified domain, so the church's own
        // address (if any) becomes the reply-to address.
        const replyTo = email.replyTo || (email.fromEmail && email.fromEmail !== process.env.ZOHO_CPAAS_FROM_ADDRESS ? email.fromEmail : undefined);
        const r = await cpaasSendEmail({ to: email.to, toName: email.toName, subject: email.subject, html: email.html, text, replyTo, fromName: email.fromName });
        return { success: true, messageId: r.messageId, provider };
    }
    if (provider === 'brevo') {
        const { data } = await axios.post(
            'https://api.brevo.com/v3/smtp/email',
            {
                sender: { name: fromName, email: fromEmail },
                to: [{ email: email.to, ...(email.toName ? { name: email.toName } : {}) }],
                subject: email.subject,
                htmlContent: email.html,
                textContent: text,
                ...(email.replyTo ? { replyTo: { email: email.replyTo } } : {}),
            },
            { headers: { 'api-key': process.env.BREVO_API_KEY as string, 'content-type': 'application/json', accept: 'application/json' }, timeout: 20000 }
        );
        return { success: true, messageId: data?.messageId, provider };
    }
    if (provider === 'resend') {
        const { data } = await axios.post(
            'https://api.resend.com/emails',
            { from: `${fromName} <${fromEmail}>`, to: [email.to], subject: email.subject, html: email.html, text, ...(email.replyTo ? { reply_to: email.replyTo } : {}) },
            { headers: { Authorization: `Bearer ${process.env.RESEND_API_KEY}` }, timeout: 20000 }
        );
        return { success: true, messageId: data?.id, provider };
    }
    // smtp — lazy import avoids a circular dependency with EmailService
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const { emailService } = require('@services/EmailService');
    const result = await emailService.sendViaSmtp({ to: email.to, subject: email.subject, html: email.html, text, replyTo: email.replyTo });
    return { success: result.success, messageId: result.messageId, error: result.error, provider };
}

export async function sendEmailMessage(email: OutgoingEmail): Promise<EmailSendResult> {
    const providers = configuredProviders(Boolean(email.bulk));
    const text = email.text || htmlToText(email.html);
    if (!providers.length && email.bulk && cpaasChannels().email) {
        return { success: false, provider: 'none', error: 'Mass emails cannot go through Zoho CPaaS (transactional only). Set up Zoho Campaigns: ZOHO_CAMPAIGNS_FROM_EMAIL and API_PUBLIC_URL.' };
    }
    if (!providers.length) {
        logger.warn(`No email provider configured; email to ${maskEmail(email.to)} not sent`);
        return { success: false, provider: 'none', error: 'No email provider configured (set ZOHO_CPAAS_MAIL_TOKEN)' };
    }
    let lastError = 'Email send failed';
    for (const provider of providers) {
        try {
            const result = await sendVia(provider, email, text);
            if (result.success) {
                if (provider !== 'zoho') void providerHealth.recordSuccess(HEALTH_KEY[provider]);
                if (provider !== providers[0]) {
                    logger.warn(`Email to ${maskEmail(email.to)} sent via fallback provider ${provider}`);
                    void providerHealth.recordFailover(HEALTH_KEY[providers[0]], provider);
                }
                return result;
            }
            lastError = result.error || lastError;
            if (provider !== 'zoho') await providerHealth.recordFailure(HEALTH_KEY[provider], new Error(lastError));
        } catch (error: any) {
            lastError = error?.response?.data?.message || error?.message || lastError;
            logger.error(`Email send via ${provider} failed: ${lastError}`);
            if (provider !== 'zoho') await providerHealth.recordFailure(HEALTH_KEY[provider], error);
        }
    }
    return { success: false, provider: providers[providers.length - 1], error: lastError };
}
