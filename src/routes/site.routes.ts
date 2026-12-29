// src/routes/site.routes.ts
// Public API for a church's own website. Mounted at /site/:churchSlug.
// Read-only content plus a few rate-limited, bot-checked forms (testimony,
// contact, checkout, uploads for a testimony). No login.
import { Router, Request, Response, NextFunction } from 'express';
import crypto from 'crypto';
import multer from 'multer';
import { pool } from '@config/database';
import { catchAsync } from '@utils/catchAsync';
import { successResponse } from '@utils/responseHandler';
import { AppError } from '@utils/AppError';
import { churchBySlug, qs } from '@utils/routeHelpers';
import { website } from '@services/WebsiteService';
import { testimonies } from '@services/TestimonyService';
import { marketplace } from '@services/MarketplaceService';
import { fellowships } from '@services/FellowshipService';
import { mediaService, mediaUrl } from '@services/MediaService';
import { givingService } from '@services/GivingService';

const router = Router({ mergeParams: true });

// Short shared cache headers for read-only content
const cacheable = (_req: Request, res: Response, next: NextFunction) => {
    res.setHeader('Cache-Control', 'public, max-age=60, stale-while-revalidate=300');
    next();
};

const church = async (req: Request) => churchBySlug(String((req.params as any).churchSlug || ''));

const sectionOn = async (churchId: string, key: string) => {
    const s = await website.settings(churchId);
    return s.sections?.[key] !== false;
};

const upcomingEvents = async (churchId: string, limit = 12) => {
    const { rows } = await pool.query(
        `SELECT e.id, e.name, e.description, e.event_type, e.location, e.location_name, e.banner_url, e.is_paid, e.price, e.currency,
                COALESCE(ni.instance_date, e.start_date) AS next_date, COALESCE(ni.start_time, e.start_time) AS start_time, e.end_time, e.recurrence
           FROM events e
           LEFT JOIN LATERAL (SELECT instance_date, start_time FROM event_instances i WHERE i.event_id = e.id AND i.instance_date >= CURRENT_DATE ORDER BY instance_date LIMIT 1) ni ON true
          WHERE e.church_id = $1 AND e.deleted_at IS NULL AND COALESCE(e.is_active, true)
            AND (COALESCE(ni.instance_date, e.start_date) >= CURRENT_DATE OR (e.end_date IS NOT NULL AND e.end_date >= CURRENT_DATE))
          ORDER BY next_date, start_time LIMIT $2`,
        [churchId, limit]
    );
    const base = String(process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/$/, '');
    return rows.map((e) => ({ ...e, price: e.price !== null ? Number(e.price) : null, register_url: `${base}/register/${e.id}`, absence_url: `${base}/absence/${e.id}` }));
};

// ---- Everything the home page needs, in one call -------------------------
router.get('/', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    const settings = await website.settings(c.id);
    const sec = settings.sections || {};
    const [ministries, pages, school, blog, leadership, announcements, events, featuredTestimonies, mk, fellowshipList] = await Promise.all([
        website.publicContent(c.id, 'ministry'),
        website.publicContent(c.id, 'page'),
        sec.school !== false ? website.publicContent(c.id, 'school') : [],
        sec.blog !== false ? website.publicContent(c.id, 'blog') : [],
        website.publicContent(c.id, 'leadership'),
        website.publicContent(c.id, 'announcement'),
        sec.events !== false ? upcomingEvents(c.id, 6) : [],
        sec.testimonies !== false ? testimonies.publicList(c.id, { pageSize: 6 }) : { testimonies: [] },
        sec.shop !== false ? marketplace.settings(c.id) : null,
        sec.fellowships !== false ? fellowships.publicList(c.id) : [],
    ]);
    let shop: any = { enabled: false, featured: [] };
    if (mk?.enabled && mk.show_on_website) {
        const f = await marketplace.listProducts(c.id, { featured: true, pageSize: 8 }, null);
        const latest = f.products.length ? f : await marketplace.listProducts(c.id, { sort: 'newest', pageSize: 8 }, null);
        shop = { enabled: true, featured: latest.products, categories: mk.categories };
    }
    let giving: any = { enabled: false };
    if (sec.give !== false) {
        try {
            const g = await givingService.publicPage(c.slug);
            giving = { enabled: true, purposes: g.purposes, funds: g.funds, minimumGift: g.minimumGift, currency: g.currency, donorCoversFeesDefault: g.donorCoversFeesDefault };
        } catch {
            giving = { enabled: false };
        }
    }
    const { church: _c, ...publicSettings } = settings as any;
    delete publicSettings.updated_by;
    delete publicSettings.logo_media_id;
    successResponse(res, {
        church: { name: c.name, slug: c.slug, currency: c.currency || 'NGN' },
        settings: publicSettings,
        nav: {
            pages: pages.map((p: any) => ({ slug: p.slug, title: p.title, section: p.meta?.section || 'about' })),
            ministries: ministries.map((m: any) => ({ slug: m.slug, title: m.title })),
            schools: school.filter((s: any) => !s.meta?.lessonDate).map((s: any) => ({ slug: s.slug, title: s.title })),
        },
        ministries, school, blog: blog.slice(0, 6), leadership, announcements: announcements.slice(0, 5),
        events, testimonies: featuredTestimonies.testimonies, shop, giving, fellowships: fellowshipList,
        app_url: String(process.env.FRONTEND_URL || '').split(',')[0].trim().replace(/\/$/, ''),
    });
}));

// ---- CMS content -----------------------------------------------------------
router.get('/content/:module', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await website.publicContent(c.id, String(req.params.module)));
}));

router.get('/content/:module/:slug', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await website.publicContentItem(c.id, String(req.params.module), String(req.params.slug)));
}));

router.get('/events', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    if (!(await sectionOn(c.id, 'events'))) return successResponse(res, []);
    successResponse(res, await upcomingEvents(c.id, 50));
}));

router.get('/fellowships', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await fellowships.publicList(c.id));
}));

// ---- Testimonies -----------------------------------------------------------
router.get('/testimonies', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await testimonies.publicList(c.id, { category: qs(req, 'category', 30), featured: req.query.featured === 'true', page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 12 }));
}));

router.get('/testimonies/:slug', catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await testimonies.publicGet(c.id, String(req.params.slug)));
}));

router.post('/testimonies', catchAsync(async (req, res) => {
    const c = await church(req);
    if (!(await sectionOn(c.id, 'testimonies'))) throw new AppError('Testimonies are not open on this website', 403);
    successResponse(res, await testimonies.submitFromWebsite(c.id, req.body || {}), 'Thank you!', 201);
}));

const visitorKey = (req: Request) => `v:${crypto.createHash('sha256').update(`${req.ip}|${req.headers['user-agent'] || ''}`).digest('hex')}`;

router.post('/testimonies/:slug/like', catchAsync(async (req, res) => {
    const c = await church(req);
    const t = await testimonies.publicGet(c.id, String(req.params.slug));
    successResponse(res, await testimonies.toggleLike(c.id, t.id, visitorKey(req)));
}));

router.post('/testimonies/:slug/share', catchAsync(async (req, res) => {
    const c = await church(req);
    const { rows } = await pool.query(`SELECT id FROM testimonies WHERE church_id = $1 AND slug = $2`, [c.id, String(req.params.slug).slice(0, 80)]);
    if (rows[0]) await testimonies.recordShare(c.id, rows[0].id);
    successResponse(res, { shared: true });
}));

// Photos / short video for a testimony sent from the website (smaller limits than in the app)
const publicUpload = multer({ storage: multer.memoryStorage(), limits: { fileSize: 40 * 1024 * 1024, files: 4 } });
router.post('/media', (req, res, next) => publicUpload.array('files', 4)(req, res, (err: any) => (err ? next(new AppError(err.code === 'LIMIT_FILE_SIZE' ? 'That file is too large (40 MB max). For longer videos, paste a YouTube link instead.' : err.message, 413)) : next())), catchAsync(async (req, res) => {
    const c = await church(req);
    const files = (req.files || []) as Express.Multer.File[];
    if (!files.length) throw new AppError('Choose a file', 400);
    const out = [];
    for (const f of files) out.push(await mediaService.upload({ churchId: c.id, userId: null, purpose: 'testimony' }, f));
    successResponse(res, out, 'Uploaded', 201);
}));

// A return address for Paystack is only accepted on the church's own website or app
const safeReturnUrl = async (churchId: string, raw: unknown): Promise<string | null> => {
    if (typeof raw !== 'string' || raw.length > 500) return null;
    const s = await website.settings(churchId);
    const allowed = [s.website_url, ...String(process.env.ALLOWED_ORIGINS || '').split(','), ...String(process.env.FRONTEND_URL || '').split(',')]
        .map((o) => String(o || '').trim().replace(/\/$/, ''))
        .filter((o) => o && o !== '*');
    return allowed.some((o) => raw.startsWith(`${o}/`)) ? raw : null;
};

// ---- Shop (members' marketplace) ------------------------------------------
const shopOpen = async (churchId: string) => {
    const s = await marketplace.settings(churchId);
    if (!s.enabled || !s.show_on_website || !(await sectionOn(churchId, 'shop'))) throw new AppError('The shop is not open', 404);
    return s;
};

router.get('/shop', cacheable, catchAsync(async (req, res) => {
    const c = await church(req);
    const s = await shopOpen(c.id);
    successResponse(res, { categories: s.categories, terms: s.terms, ...(await marketplace.listProducts(c.id, {
        q: qs(req, 'q'), category: qs(req, 'category', 60), sort: qs(req, 'sort', 20), page: Number(req.query.page) || 1, pageSize: Number(req.query.pageSize) || 24,
    }, null)) });
}));

router.get('/shop/products/:slug', catchAsync(async (req, res) => {
    const c = await church(req);
    await shopOpen(c.id);
    const out = await marketplace.getProduct(c.id, String(req.params.slug).slice(0, 120), null, 'public');
    successResponse(res, { ...out, can_review: false });
}));

router.get('/shop/stores/:slug', catchAsync(async (req, res) => {
    const c = await church(req);
    await shopOpen(c.id);
    successResponse(res, await marketplace.publicVendor(c.id, String(req.params.slug).slice(0, 80), 'public'));
}));

router.post('/shop/quote', catchAsync(async (req, res) => {
    const c = await church(req);
    await shopOpen(c.id);
    const q = await marketplace.quote(c.id, req.body || {});
    const { lines, platformFee, ...rest } = q;
    successResponse(res, { ...rest, lines: lines.map((l: any) => ({ productId: l.product.id, title: l.product.title, quantity: l.qty, unitPrice: l.unit, lineTotal: l.line, image_url: mediaUrl((l.product.images || [])[0]) })) });
}));

router.post('/shop/checkout', catchAsync(async (req, res) => {
    const c = await church(req);
    await shopOpen(c.id);
    const b = req.body || {};
    // The website sends where Paystack should return; only accept the church's own website
    const returnUrl = await safeReturnUrl(c.id, b.returnUrl);
    const out = await marketplace.checkout(c.id, { userId: null, name: b.name, email: b.email, phone: b.phone }, b, 'website', returnUrl);
    const { platform_fee, vendor_receives, buyer_user_id, church_id, reference, ...order } = out.order as any;
    successResponse(res, { order, authorizationUrl: out.authorizationUrl, offlineInstructions: out.offlineInstructions }, 'Order placed', 201);
}));

router.get('/shop/orders/:token', catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await marketplace.orderByToken(c.id, String(req.params.token)));
}));

router.get('/shop/verify/:reference', catchAsync(async (req, res) => {
    const c = await church(req);
    const ref = String(req.params.reference);
    if (!ref.startsWith('MKT-')) throw new AppError('Unknown payment', 400);
    const { rows } = await pool.query(`SELECT 1 FROM marketplace_orders WHERE reference = $1 AND church_id = $2`, [ref, c.id]);
    if (!rows[0]) throw new AppError('Unknown payment', 404);
    successResponse(res, await marketplace.confirmOrderPayment(ref));
}));

// ---- Giving (online offerings, tithes, projects) ---------------------------
router.get('/give', catchAsync(async (req, res) => {
    const c = await church(req);
    if (!(await sectionOn(c.id, 'give'))) throw new AppError('Online giving is not open on this website', 404);
    successResponse(res, await givingService.publicPage(c.slug));
}));

router.get('/give/quote', catchAsync(async (req, res) => {
    successResponse(res, await givingService.quote(Number(req.query.amount), req.query.coverFees === 'true'));
}));

router.post('/give/initialize', catchAsync(async (req, res) => {
    const c = await church(req);
    if (!(await sectionOn(c.id, 'give'))) throw new AppError('Online giving is not open on this website', 404);
    const b = req.body || {};
    if (b.website) throw new AppError('Invalid request', 400); // honeypot
    successResponse(res, await givingService.initialize(c.slug, {
        amount: Number(b.amount), coverFees: !!b.coverFees, purpose: b.purpose, fundId: b.fundId, email: b.email, name: b.name, phone: b.phone, note: b.note, anonymous: !!b.anonymous,
        callbackUrl: await safeReturnUrl(c.id, b.returnUrl),
    }), 'Payment started');
}));

router.get('/give/verify/:reference', catchAsync(async (req, res) => {
    const c = await church(req);
    const ref = String(req.params.reference);
    if (!/^GIVE-[A-Z0-9-]{6,80}$/i.test(ref)) throw new AppError('Invalid reference', 400);
    const { rows } = await pool.query(`SELECT 1 FROM giving_payments WHERE reference = $1 AND church_id = $2`, [ref, c.id]);
    if (!rows[0]) throw new AppError('Unknown payment', 404);
    successResponse(res, await givingService.confirm(ref));
}));

// ---- Contact / prayer request ----------------------------------------------
router.post('/contact', catchAsync(async (req, res) => {
    const c = await church(req);
    successResponse(res, await website.contact(c.id, req.body || {}), 'Message sent', 201);
}));

export default router;
