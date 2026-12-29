// src/config/zohoCpaas.ts
// Zoho CPaaS (formerly Zoho ZeptoMail) client: transactional email, WhatsApp
// (Meta-approved templates only), voice calls and SMS.
//
// Channel availability depends on the Zoho data centre: email everywhere,
// WhatsApp/voice in selected DCs, SMS only for India-hosted accounts sending
// to Indian numbers. The app therefore keeps Sendchamp for SMS.
//
// Env (paste the keys exactly as the CPaaS console shows them; a bare key is
// sent as "Zoho-enczapikey <key>"):
//   ZOHO_CPAAS_MAIL_TOKEN          Agent → SMTP/API → Send Mail Token
//   ZOHO_CPAAS_FROM_ADDRESS        address on a domain verified in CPaaS
//   ZOHO_CPAAS_FROM_NAME
//   ZOHO_CPAAS_BOUNCE_ADDRESS      optional
//   ZOHO_CPAAS_WHATSAPP_TOKEN      WhatsApp API key
//   ZOHO_CPAAS_WHATSAPP_FROM       your verified WhatsApp Business number
//   ZOHO_CPAAS_WHATSAPP_TEMPLATE   template key used for free-text messages
//                                  (a template whose body is {{message}})
//   ZOHO_CPAAS_VOICE_TOKEN         Voice API key
//   ZOHO_CPAAS_VOICE_FROM          caller number from CPaaS
//   ZOHO_CPAAS_VOICE_AGENT         voice agent key
//   ZOHO_CPAAS_VOICE_TEMPLATE      template key for spoken messages ({{message}})
//   ZOHO_CPAAS_VOICE_OTP_TEMPLATE  optional template key for OTP calls ({{code}})
//   ZOHO_CPAAS_PHONE_FORMAT        digits (default, 2348012345678) | plus (+2348012345678)
import logger from '@config/logger';
import { providerHealth } from '@services/ProviderHealth';
import { zohoDomains } from '@config/zoho';

export interface CpaasResult {
    messageId?: string;
    raw: any;
}

const authHeader = (token: string): string => (/^zoho-/i.test(token.trim()) ? token.trim() : `Zoho-enczapikey ${token.trim()}`);

const formatPhone = (phone: string): string => {
    const digits = String(phone || '').replace(/\D/g, '');
    return (process.env.ZOHO_CPAAS_PHONE_FORMAT || 'digits') === 'plus' ? `+${digits}` : digits;
};

const firstId = (data: any): string | undefined =>
    data?.data?.[0]?.message_id ||
    data?.data?.[0]?.request_id ||
    data?.data?.message_id ||
    data?.data?.call_id ||
    data?.message_id ||
    data?.request_id ||
    undefined;

const cpaasProviderKey = (path: string) =>
    path.includes('/email') ? 'zoho_cpaas_mail' as const : path.includes('/whatsapp') ? 'zoho_cpaas_whatsapp' as const : path.includes('/voice') ? 'zoho_cpaas_voice' as const : null;

async function post(path: string, token: string, body: Record<string, any>): Promise<CpaasResult> {
    const base = (process.env.ZOHO_CPAAS_BASE_URL || zohoDomains().cpaas).replace(/\/+$/, '');
    const res = await fetch(`${base}${path}`, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: authHeader(token) },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(30000),
    });
    const text = await res.text();
    let data: any = {};
    try {
        data = text ? JSON.parse(text) : {};
    } catch {
        data = { message: text };
    }
    if (!res.ok || data?.error) {
        const detail = data?.error?.details?.[0]?.message || data?.error?.message || data?.message || `HTTP ${res.status}`;
        logger.error(`Zoho CPaaS ${path} failed: ${detail}`);
        const err: any = new Error(`Zoho CPaaS: ${detail}`);
        err.status = res.status;
        const key = cpaasProviderKey(path);
        if (key) await providerHealth.recordFailure(key, err);
        throw err;
    }
    const key = cpaasProviderKey(path);
    if (key) void providerHealth.recordSuccess(key);
    return { messageId: firstId(data), raw: data };
}

export const cpaasChannels = () => ({
    email: Boolean(process.env.ZOHO_CPAAS_MAIL_TOKEN && process.env.ZOHO_CPAAS_FROM_ADDRESS),
    whatsapp: Boolean(process.env.ZOHO_CPAAS_WHATSAPP_TOKEN && process.env.ZOHO_CPAAS_WHATSAPP_FROM),
    voice: Boolean(process.env.ZOHO_CPAAS_VOICE_TOKEN && process.env.ZOHO_CPAAS_VOICE_FROM && process.env.ZOHO_CPAAS_VOICE_AGENT),
    sms: Boolean(process.env.ZOHO_CPAAS_SMS_TOKEN && process.env.ZOHO_CPAAS_SMS_SENDER_KEY),
});

// ---------------------------------------------------------------------------
// EMAIL  (transactional only — CPaaS forbids bulk/marketing email; newsletters
// go through Zoho Campaigns)
// ---------------------------------------------------------------------------
export async function cpaasSendEmail(email: {
    to: string;
    toName?: string;
    subject: string;
    html: string;
    text?: string;
    replyTo?: string;
    fromName?: string;
    clientReference?: string;
}): Promise<CpaasResult> {
    const body: Record<string, any> = {
        from: {
            address: process.env.ZOHO_CPAAS_FROM_ADDRESS,
            name: email.fromName || process.env.ZOHO_CPAAS_FROM_NAME || process.env.EMAIL_FROM_NAME || 'Church',
        },
        to: [{ email_address: { address: email.to, ...(email.toName ? { name: email.toName } : {}) } }],
        subject: email.subject,
        htmlbody: email.html,
        ...(email.text ? { textbody: email.text } : {}),
        ...(email.replyTo ? { reply_to: [{ address: email.replyTo }] } : {}),
        ...(process.env.ZOHO_CPAAS_BOUNCE_ADDRESS ? { bounce_address: process.env.ZOHO_CPAAS_BOUNCE_ADDRESS } : {}),
        ...(email.clientReference ? { client_reference: email.clientReference.slice(0, 100) } : {}),
        track_opens: false, // privacy by default: no open pixels on pastoral mail
        track_clicks: false,
    };
    return post('/v1.1/email', process.env.ZOHO_CPAAS_MAIL_TOKEN as string, body);
}

// ---------------------------------------------------------------------------
// WHATSAPP  (every message must use a Meta-approved template)
// ---------------------------------------------------------------------------
export async function cpaasSendWhatsAppTemplate(to: string, templateKey: string, mergeInfo: Record<string, any> = {}): Promise<CpaasResult> {
    if (!templateKey) throw new Error('Zoho CPaaS: WhatsApp template key is required');
    return post('/v1.1/whatsapp', process.env.ZOHO_CPAAS_WHATSAPP_TOKEN as string, {
        from: formatPhone(process.env.ZOHO_CPAAS_WHATSAPP_FROM as string),
        to: formatPhone(to),
        template_key: templateKey,
        merge_info: mergeInfo,
    });
}

/** Free text is delivered through the "message" template ({{message}} body). */
export async function cpaasSendWhatsAppText(to: string, message: string, name?: string): Promise<CpaasResult> {
    const templateKey = process.env.ZOHO_CPAAS_WHATSAPP_TEMPLATE;
    if (!templateKey) throw new Error('Zoho CPaaS: set ZOHO_CPAAS_WHATSAPP_TEMPLATE to an approved template with a {{message}} variable');
    return cpaasSendWhatsAppTemplate(to, templateKey, { message: message.slice(0, 1000), name: name || 'Friend' });
}

// ---------------------------------------------------------------------------
// VOICE
// ---------------------------------------------------------------------------
export async function cpaasVoiceCall(to: string, opts: { message?: string; code?: string | number; templateKey?: string; mergeInfo?: Record<string, any> }): Promise<CpaasResult> {
    const isOtp = opts.code !== undefined && opts.code !== null;
    const templateKey =
        opts.templateKey ||
        (isOtp ? process.env.ZOHO_CPAAS_VOICE_OTP_TEMPLATE || process.env.ZOHO_CPAAS_VOICE_TEMPLATE : process.env.ZOHO_CPAAS_VOICE_TEMPLATE);
    if (!templateKey) throw new Error('Zoho CPaaS: set ZOHO_CPAAS_VOICE_TEMPLATE');
    const spokenCode = isOtp ? String(opts.code).split('').join(' ') : undefined;
    return post('/v1.1/voice', process.env.ZOHO_CPAAS_VOICE_TOKEN as string, {
        to: formatPhone(to),
        from: formatPhone(process.env.ZOHO_CPAAS_VOICE_FROM as string),
        agent_key: process.env.ZOHO_CPAAS_VOICE_AGENT,
        template_key: templateKey,
        merge_info: {
            ...(opts.mergeInfo || {}),
            ...(opts.message ? { message: opts.message.slice(0, 600) } : {}),
            ...(isOtp ? { code: spokenCode, otp: spokenCode } : {}),
        },
    });
}

// ---------------------------------------------------------------------------
// SMS  (India-hosted accounts → Indian numbers only, at the time of writing)
// ---------------------------------------------------------------------------
export async function cpaasSendSms(to: string, templateKey: string, mergeInfo: Record<string, any> = {}): Promise<CpaasResult> {
    return post('/v1.1/sms', process.env.ZOHO_CPAAS_SMS_TOKEN as string, {
        sender_key: process.env.ZOHO_CPAAS_SMS_SENDER_KEY,
        template_key: templateKey,
        to: [{ mobile_no: formatPhone(to) }],
        merge_info: mergeInfo,
    });
}
