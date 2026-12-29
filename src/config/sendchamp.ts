// src/config/sendchamp.ts
// Sendchamp client for SMS, WhatsApp, voice and wallet balance.
//
// Every method returns a normalised shape so the rest of the app never has to
// know which provider is behind it:
//   send*        -> { code: 'ok', message_id, status, balance?, currency?, raw }
//   getBalance   -> { balance, currency, raw }
//   getMessageStatus -> { status, raw }
//
// Docs: https://sendchamp.readme.io/reference
import axios, { AxiosInstance } from 'axios';
import logger from '@config/logger';
import { providerHealth } from '@services/ProviderHealth';

export type SendchampRoute = 'dnd' | 'non_dnd' | 'international';

export interface SendchampConfig {
    apiKey: string;
    baseUrl: string;
    senderName: string;
    route: SendchampRoute;
    whatsappNumber?: string;
}

export interface NormalisedSendResult {
    code: 'ok';
    message_id?: string;
    status?: string;
    balance?: number;
    currency?: string;
    raw: any;
}

const toNumber = (v: any): number | undefined => {
    const n = typeof v === 'number' ? v : parseFloat(String(v ?? '').replace(/[^0-9.\-]/g, ''));
    return Number.isFinite(n) ? n : undefined;
};

/** Sendchamp wants international format without "+" (e.g. 2348012345678). */
const cleanPhone = (phone: string): string => String(phone || '').replace(/\D/g, '');

export class SendchampClient {
    private http: AxiosInstance;
    private senderName: string;
    private route: SendchampRoute;
    private whatsappNumber?: string;

    constructor(config: SendchampConfig) {
        this.senderName = config.senderName;
        this.route = config.route;
        this.whatsappNumber = config.whatsappNumber;
        this.http = axios.create({
            baseURL: config.baseUrl.replace(/\/+$/, ''),
            timeout: 30000,
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json',
                Accept: 'application/json',
            },
        });
    }

    // ------------------------------------------------------------------------
    // HTTP helper: unwraps Sendchamp's { code, status, message, data } envelope
    // and throws a readable error on failure (never logs the API key).
    // ------------------------------------------------------------------------
    private async request<T = any>(method: 'GET' | 'POST', path: string, body?: Record<string, any>): Promise<{ data: T; raw: any }> {
        try {
            const res = await this.http.request({ method, url: path, data: body });
            const raw = res.data;
            const status = String(raw?.status ?? '').toLowerCase();
            const code = Number(raw?.code ?? res.status);
            if (status === 'error' || status === 'failed' || (code && code >= 400)) {
                throw new Error(raw?.message || `Sendchamp request failed (${code})`);
            }
            void providerHealth.recordSuccess('sendchamp');
            return { data: raw?.data ?? raw, raw };
        } catch (error: any) {
            const apiMsg = error?.response?.data?.message || error?.response?.data?.errors;
            const msg = apiMsg ? (typeof apiMsg === 'string' ? apiMsg : JSON.stringify(apiMsg)) : error?.message || 'Sendchamp request failed';
            logger.error(`Sendchamp ${method} ${path} failed: ${msg}`);
            const err: any = new Error(`Sendchamp: ${msg}`);
            err.status = error?.response?.status;
            // Status lookups don't say anything about the account's health
            if (!/status|report/i.test(path)) await providerHealth.recordFailure('sendchamp', err);
            throw err;
        }
    }

    private normaliseSend(data: any, raw: any): NormalisedSendResult {
        const first = Array.isArray(data) ? data[0] : data;
        return {
            code: 'ok',
            message_id: first?.id || first?.uid || first?.message_id || first?.business_uid || first?.reference || undefined,
            status: first?.status,
            balance: toNumber(first?.balance ?? first?.wallet_balance ?? raw?.balance),
            currency: first?.currency || 'NGN',
            raw,
        };
    }

    // ------------------------------------------------------------------------
    // WALLET
    // ------------------------------------------------------------------------
    async getBalance(): Promise<{ balance: number; currency: string; raw: any }> {
        const { data, raw } = await this.request('GET', '/wallet/wallet_balance');
        const balance =
            toNumber(data?.business_amount) ??
            toNumber(data?.balance) ??
            toNumber(data?.amount) ??
            toNumber(data?.wallet_balance) ??
            0;
        return { balance, currency: data?.currency || 'NGN', raw };
    }

    // ------------------------------------------------------------------------
    // SMS
    // ------------------------------------------------------------------------
    async sendSMS(data: { to: string | string[]; from?: string; sms: string; route?: SendchampRoute }): Promise<NormalisedSendResult> {
        const to = (Array.isArray(data.to) ? data.to : String(data.to).split(',')).map(cleanPhone).filter(Boolean);
        if (!to.length) throw new Error('Sendchamp: no valid recipient');
        const { data: res, raw } = await this.request('POST', '/sms/send', {
            to,
            message: data.sms,
            sender_name: data.from || this.senderName,
            route: data.route || this.route,
        });
        return this.normaliseSend(res, raw);
    }

    /** Sendchamp accepts many numbers in one /sms/send call; chunk to stay well under limits. */
    async sendBulkSMS(data: { to: string[]; from?: string; sms: string; route?: SendchampRoute }): Promise<NormalisedSendResult & { batches: number }> {
        const numbers = data.to.map(cleanPhone).filter(Boolean);
        const chunkSize = 100;
        let last: NormalisedSendResult | null = null;
        let batches = 0;
        for (let i = 0; i < numbers.length; i += chunkSize) {
            last = await this.sendSMS({ ...data, to: numbers.slice(i, i + chunkSize) });
            batches++;
        }
        if (!last) throw new Error('Sendchamp: no valid recipients');
        return { ...last, batches };
    }

    async getMessageStatus(messageId: string): Promise<{ status: string; raw: any }> {
        const { data, raw } = await this.request('GET', `/sms/status/${encodeURIComponent(messageId)}`);
        return { status: String(data?.status || '').toLowerCase(), raw };
    }

    // ------------------------------------------------------------------------
    // SENDER IDs
    // ------------------------------------------------------------------------
    async requestSenderId(data: { sender_id: string; useCase: string; company: string }): Promise<{ status: string; id?: string; raw: any }> {
        const text = data.useCase.toLowerCase();
        const useCase = text.includes('market') && text.includes('trans')
            ? 'Transactional & Marketing'
            : text.includes('market')
                ? 'Marketing'
                : 'Transactional';
        const { data: res, raw } = await this.request('POST', '/sms/create-sender-id', {
            name: data.sender_id,
            use_case: useCase,
            sample: `${data.useCase} — ${data.company}`.slice(0, 160),
        });
        return { status: String(res?.status || 'pending').toLowerCase(), id: res?.id || res?.uid, raw };
    }

    /** Best effort: returns [] if the account/plan does not expose a list endpoint. */
    async getSenderIds(): Promise<Array<{ sender_id: string; status: string }>> {
        try {
            const { data } = await this.request('GET', '/sms/sender');
            const list = Array.isArray(data) ? data : data?.data || data?.senders || [];
            return list.map((s: any) => ({ sender_id: s.name || s.sender_id || s.sender_name, status: String(s.status || '').toLowerCase() }));
        } catch {
            return [];
        }
    }

    // ------------------------------------------------------------------------
    // WHATSAPP
    // ------------------------------------------------------------------------
    private waSender(): string {
        if (!this.whatsappNumber) throw new Error('Sendchamp: SENDCHAMP_WHATSAPP_NUMBER is not configured');
        return cleanPhone(this.whatsappNumber);
    }

    /**
     * Free-form text. Note: WhatsApp only delivers free text inside a 24h
     * customer-service window; for cold outreach use sendWhatsAppTemplate.
     */
    async sendWhatsAppMessage(data: { phone_number: string; message: string; media?: { url: string; caption?: string } }): Promise<NormalisedSendResult> {
        const body: Record<string, any> = data.media
            ? { sender: this.waSender(), recipient: cleanPhone(data.phone_number), type: 'image', link: data.media.url, message: data.media.caption || data.message }
            : { sender: this.waSender(), recipient: cleanPhone(data.phone_number), type: 'text', message: data.message };
        const { data: res, raw } = await this.request('POST', '/whatsapp/message/send', body);
        return this.normaliseSend(res, raw);
    }

    async sendWhatsAppTemplate(data: { phone_number: string; template_code: string; meta_data?: Record<string, any> }): Promise<NormalisedSendResult> {
        const { data: res, raw } = await this.request('POST', '/whatsapp/message/send', {
            sender: this.waSender(),
            recipient: cleanPhone(data.phone_number),
            type: 'template',
            template_code: data.template_code,
            custom_data: { body: data.meta_data || {} },
        });
        return this.normaliseSend(res, raw);
    }

    // ------------------------------------------------------------------------
    // VOICE
    // ------------------------------------------------------------------------
    async sendVoiceCall(data: { phone_number: string; code?: number | string; message?: string }): Promise<NormalisedSendResult> {
        const message = data.message || `Your verification code is ${String(data.code ?? '').split('').join(' ')}`;
        const { data: res, raw } = await this.request('POST', '/voice/send', {
            customer_mobile_number: [cleanPhone(data.phone_number)],
            message,
            type: 'outgoing',
            repeat: 2,
        });
        return this.normaliseSend(res, raw);
    }

    async sendVoiceOTP(data: { phone_number: string; pin_attempts?: number; pin_time_to_live: number; pin_length: number }): Promise<NormalisedSendResult & { reference?: string }> {
        const { data: res, raw } = await this.request('POST', '/verification/create', {
            channel: 'voice',
            sender: this.senderName,
            token_type: 'numeric',
            token_length: data.pin_length,
            expiration_time: data.pin_time_to_live,
            customer_mobile_number: cleanPhone(data.phone_number),
        });
        return { ...this.normaliseSend(res, raw), reference: res?.reference };
    }
}

// Singleton --------------------------------------------------------------------
let client: SendchampClient | null = null;

export const getSendchamp = (): SendchampClient => {
    if (!client) {
        const apiKey = process.env.SENDCHAMP_API_KEY;
        if (!apiKey) throw new Error('SENDCHAMP_API_KEY is not configured. Add it to your .env file.');
        const route = (process.env.SENDCHAMP_ROUTE || 'dnd') as SendchampRoute;
        client = new SendchampClient({
            apiKey,
            baseUrl: process.env.SENDCHAMP_BASE_URL || 'https://api.sendchamp.com/api/v1',
            senderName: process.env.SENDCHAMP_SENDER_NAME || 'Sendchamp',
            route: ['dnd', 'non_dnd', 'international'].includes(route) ? route : 'dnd',
            whatsappNumber: process.env.SENDCHAMP_WHATSAPP_NUMBER,
        });
    }
    return client;
};

export const resetSendchampClient = (): void => {
    client = null;
};

/** Map Sendchamp delivery statuses to the app's delivery_status values. */
export const mapSendchampStatus = (status: string): string => {
    const s = String(status || '').toLowerCase();
    if (['delivered', 'delivrd', 'read', 'seen'].includes(s)) return 'delivered';
    if (['failed', 'undelivered', 'undeliv', 'expired', 'error'].includes(s)) return 'failed';
    if (['rejected', 'dnd', 'blocked'].includes(s)) return 'rejected';
    if (['sent', 'submitted', 'accepted', 'processing', 'queued', 'pending'].includes(s)) return 'sent';
    return 'sent';
};
