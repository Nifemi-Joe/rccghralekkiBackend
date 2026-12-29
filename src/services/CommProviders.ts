// src/services/CommProviders.ts
// Chooses the upstream provider for each channel:
//   • Email    → services/EmailProvider.ts (Zoho CPaaS first, failover after)
//   • WhatsApp → Zoho CPaaS when configured, otherwise Sendchamp
//   • Voice    → Zoho CPaaS when configured, otherwise Sendchamp
//   • SMS      → Sendchamp (Zoho CPaaS SMS only reaches Indian numbers)
// Setting WHATSAPP_PROVIDER / VOICE_PROVIDER to "sendchamp" or "zoho" forces one.
import { cpaasChannels, cpaasSendWhatsAppTemplate, cpaasSendWhatsAppText, cpaasVoiceCall } from '@config/zohoCpaas';
import { getSendchamp } from '@config/sendchamp';
import { providerHealth } from '@services/ProviderHealth';
import logger from '@config/logger';

export type CommProvider = 'zoho_cpaas' | 'sendchamp';

export interface ProviderSendResult {
    provider: CommProvider;
    messageId?: string;
    raw?: any;
}

/** International digits, e.g. 08031234567 → 2348031234567 (DEFAULT_COUNTRY_CODE, default 234). */
export const toInternational = (phone: string): string => {
    const cc = (process.env.DEFAULT_COUNTRY_CODE || '234').replace(/\D/g, '');
    let d = String(phone || '').replace(/\D/g, '');
    if (d.startsWith('00')) d = d.slice(2);
    else if (d.startsWith('0')) d = cc + d.slice(1);
    else if (d.length <= 10 && !d.startsWith(cc)) d = cc + d;
    return d;
};

const sendchampReady = () => Boolean(process.env.SENDCHAMP_PUBLIC_KEY || process.env.SENDCHAMP_API_KEY);

/**
 * Preferred provider for a channel. Zoho CPaaS is used when configured and
 * healthy; when it is disabled (subscription not renewed) or suspended after
 * failures, Sendchamp takes over automatically.
 */
const pick = (forced: string | undefined, zohoReady: boolean, zohoKey: 'zoho_cpaas_whatsapp' | 'zoho_cpaas_voice'): CommProvider => {
    const f = (forced || '').toLowerCase();
    if (f === 'sendchamp') return 'sendchamp';
    const zohoOk = zohoReady && providerHealth.isUsableSync(zohoKey);
    if (f === 'zoho' || f === 'zoho_cpaas') return zohoOk || !sendchampReady() ? 'zoho_cpaas' : 'sendchamp';
    return zohoOk ? 'zoho_cpaas' : 'sendchamp';
};

export const whatsappProvider = (): CommProvider => pick(process.env.WHATSAPP_PROVIDER, cpaasChannels().whatsapp, 'zoho_cpaas_whatsapp');
export const voiceProvider = (): CommProvider => pick(process.env.VOICE_PROVIDER, cpaasChannels().voice, 'zoho_cpaas_voice');

/** Runs the Zoho attempt; on failure falls back to Sendchamp when it is set up. */
async function withFallback(
    zohoKey: 'zoho_cpaas_whatsapp' | 'zoho_cpaas_voice',
    preferred: CommProvider,
    zoho: () => Promise<ProviderSendResult>,
    sendchamp: () => Promise<ProviderSendResult>
): Promise<ProviderSendResult> {
    if (preferred === 'sendchamp') return sendchamp();
    try {
        return await zoho();
    } catch (error: any) {
        if (!sendchampReady() || providerHealth.isDisabled('sendchamp')) throw error;
        logger.warn(`${zohoKey} failed (${error.message}); retrying via Sendchamp`);
        void providerHealth.recordFailover(zohoKey, 'sendchamp', error.message);
        return sendchamp();
    }
}

/** Free-text WhatsApp (via the {{message}} template on Zoho CPaaS). */
export async function sendWhatsAppText(phone: string, message: string, opts: { name?: string; mediaUrl?: string; caption?: string } = {}): Promise<ProviderSendResult> {
    return withFallback(
        'zoho_cpaas_whatsapp',
        whatsappProvider(),
        async () => {
            const body = opts.mediaUrl ? `${message}\n${opts.mediaUrl}` : message;
            const r = await cpaasSendWhatsAppText(toInternational(phone), body, opts.name);
            return { provider: 'zoho_cpaas', messageId: r.messageId, raw: r.raw };
        },
        async () => {
            const r = await getSendchamp().sendWhatsAppMessage({
                phone_number: toInternational(phone),
                message,
                ...(opts.mediaUrl ? { media: { url: opts.mediaUrl, caption: opts.caption } } : {}),
            });
            return { provider: 'sendchamp', messageId: r.message_id, raw: r.raw };
        }
    );
}

/** Approved-template WhatsApp. templateKey is the CPaaS template key or the Sendchamp template code. */
export async function sendWhatsAppTemplate(phone: string, templateKey: string, variables: Record<string, any> = {}): Promise<ProviderSendResult> {
    // Template keys are provider-specific, so a template send does not fail over;
    // SENDCHAMP_WHATSAPP_TEMPLATE_MAP (JSON: {"zohoKey":"sendchampCode"}) enables it.
    const map = (() => { try { return JSON.parse(process.env.SENDCHAMP_WHATSAPP_TEMPLATE_MAP || '{}'); } catch { return {}; } })();
    const sendchampCode = whatsappProvider() === 'sendchamp' ? (map[templateKey] || templateKey) : map[templateKey];
    const viaSendchamp = async () => {
        if (!sendchampCode) throw new Error(`No Sendchamp template mapped for "${templateKey}"`);
        const r = await getSendchamp().sendWhatsAppTemplate({ phone_number: toInternational(phone), template_code: sendchampCode, meta_data: variables });
        return { provider: 'sendchamp' as const, messageId: r.message_id, raw: r.raw };
    };
    return withFallback(
        'zoho_cpaas_whatsapp',
        whatsappProvider(),
        async () => {
            const r = await cpaasSendWhatsAppTemplate(toInternational(phone), templateKey, variables);
            return { provider: 'zoho_cpaas', messageId: r.messageId, raw: r.raw };
        },
        viaSendchamp
    );
}

/** Automated voice call reading out a message or a one-time code. */
export async function placeVoiceCall(phone: string, opts: { message?: string; code?: string | number }): Promise<ProviderSendResult> {
    return withFallback(
        'zoho_cpaas_voice',
        voiceProvider(),
        async () => {
            const r = await cpaasVoiceCall(toInternational(phone), opts);
            return { provider: 'zoho_cpaas', messageId: r.messageId, raw: r.raw };
        },
        async () => {
            const r = await getSendchamp().sendVoiceCall({ phone_number: toInternational(phone), code: opts.code, message: opts.message });
            return { provider: 'sendchamp', messageId: r.message_id, raw: r.raw };
        }
    );
}
