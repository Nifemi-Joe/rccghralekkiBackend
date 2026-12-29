import { requestContextMiddleware } from '@utils/requestContext';
import './registerAliases';
import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import compression from 'compression';
import morgan from 'morgan';
import dotenv from 'dotenv';
import { errorHandler } from '@middleware/errorHandler';
import { notFoundHandler } from '@middleware/notFoundHandler';
import { rateLimiter } from '@middleware/rateLimiter';
import { auditTrail } from '@middleware/auditTrail';
import { getAllowedOrigins } from '@config/security';
import logger from '@config/logger';
import routes from './routes';
import { getPublicCampaignContent } from '@services/ZohoCampaignsService';

dotenv.config();

const app = express();
const API_VERSION = process.env.API_VERSION || 'v1';
const isProduction = process.env.NODE_ENV === 'production';

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(requestContextMiddleware);

// ---------------------------------------------------------------------------
// Security headers (ISO 27001 A.8.20 / OWASP ASVS V14)
// ---------------------------------------------------------------------------
app.use(
    helmet({
        contentSecurityPolicy: {
            useDefaults: true,
            directives: {
                defaultSrc: ["'none'"],
                frameAncestors: ["'none'"],
                imgSrc: ["'self'", 'data:'],
            },
        },
        crossOriginResourcePolicy: { policy: 'cross-origin' },
        hsts: isProduction ? { maxAge: 31536000, includeSubDomains: true, preload: true } : false,
        referrerPolicy: { policy: 'no-referrer' },
    })
);
app.use((_req, res, next) => {
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=(self)');
    next();
});

// ---------------------------------------------------------------------------
// CORS: explicit allow-list (ALLOWED_ORIGINS). Wildcard + credentials is unsafe.
// ---------------------------------------------------------------------------
// Production: only our own front-end origins (ALLOWED_ORIGINS + FRONTEND_URL).
// "*" is ignored in production — the guide limits CORS to our own domains (A.8.20).
// Development: any origin, so local front-ends on any port work.
const allowedOrigins = [
    ...getAllowedOrigins(),
    ...String(process.env.FRONTEND_URL || '').split(',').map((o) => o.trim().replace(/\/$/, '')).filter(Boolean),
].filter((o) => o !== '*');
if (isProduction && allowedOrigins.length === 0) {
    logger.error('SECURITY: no ALLOWED_ORIGINS or FRONTEND_URL set — browsers on other sites are refused. Set ALLOWED_ORIGINS to your web app URL.');
}
if (isProduction && (process.env.ALLOWED_ORIGINS || '').split(',').some((o) => o.trim() === '*')) {
    logger.warn('SECURITY: ALLOWED_ORIGINS="*" is ignored in production. Allowed: ' + (allowedOrigins.join(', ') || 'none'));
}
app.use(
    cors({
        origin: (origin, callback) => {
            // Same-origin / server-to-server requests (webhooks, health checks) have no Origin
            if (!origin) return callback(null, true);
            if (!isProduction) return callback(null, true);
            if (allowedOrigins.includes(origin.replace(/\/$/, ''))) return callback(null, true);
            logger.warn(`CORS blocked origin: ${origin}`);
            return callback(null, false);
        },
        credentials: true,
        methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Client', 'cf-turnstile-response'],
        maxAge: 600,
    })
);

// ---------------------------------------------------------------------------
// Body parsing — keep the raw body for webhook signature verification
// ---------------------------------------------------------------------------
app.use(
    express.json({
        limit: '5mb',
        verify: (req: any, _res, buf) => {
            if (req.originalUrl?.includes('/webhook')) req.rawBody = buf.toString('utf8');
        },
    })
);
app.use(express.urlencoded({ extended: true, limit: '5mb' }));
app.use(compression());

// Access log without query strings (tokens / PII can appear there)
morgan.token('path-only', (req: any) => (req.originalUrl || req.url || '').split('?')[0]);
app.use(
    morgan(':remote-addr :method :path-only :status :res[content-length] - :response-time ms', {
        stream: { write: (message) => logger.info(message.trim()) },
    })
);

app.use(rateLimiter);

app.get('/health', (_req, res) => {
    res.status(200).json({
        status: 'success',
        message: 'ChurchPlus API is running',
        timestamp: new Date().toISOString(),
        uptime: process.uptime(),
    });
});

// Campaign HTML for Zoho Campaigns' content importer: random one-time token,
// expires after 3 days, no personal data in the page (merge tags only).
app.get(`/api/${API_VERSION}/public/campaign-content/:token`, async (req, res) => {
    try {
        const html = await getPublicCampaignContent(String(req.params.token));
        if (!html) return res.status(404).send('Not found');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store');
        res.setHeader('X-Robots-Tag', 'noindex, nofollow');
        res.setHeader('Content-Security-Policy', "default-src 'none'; img-src https: data:; style-src 'unsafe-inline'");
        return res.status(200).send(html);
    } catch {
        return res.status(500).send('Error');
    }
});

// Tamper-evident audit trail of every state-changing API call
app.use(`/api/${API_VERSION}`, auditTrail);
app.use(`/api/${API_VERSION}`, routes);

app.use(notFoundHandler);
app.use(errorHandler);

export default app;
