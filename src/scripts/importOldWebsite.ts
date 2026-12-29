// src/scripts/importOldWebsite.ts
// One-off import of the church's old WordPress website into ChurchOS, word for word:
// pages, ministries, schools, events pages, blog posts, pictures, leaders, the home
// page slideshow, contact details and (optionally) the bookshop products.
//
// Run it on a computer with internet access, BEFORE the old site is switched off:
//
//   npm run build
//   npm run import:website -- --church <church-slug> --site https://www.rccghralekki.com
//
// Options
//   --church <slug>            ChurchOS church slug (required)
//   --site <url>               old website address (default https://www.rccghralekki.com)
//   --admin <email>            ChurchOS user recorded as the author (default: first admin of the church)
//   --bookshop-owner <email>   also import the old shop's products into a church "HRA Bookshop" store owned by this user
//   --draft                    import as drafts instead of publishing
//   --overwrite                replace items that already exist (default: only fill in what is missing)
//   --dry-run                  read the old site and print what would be imported; write nothing
//
// Safe to run more than once: pictures are only downloaded once, and existing items are
// left alone unless --overwrite is given.
import '../registerAliases';
import dotenv from 'dotenv';
import * as cheerio from 'cheerio';
import TurndownService from 'turndown';

dotenv.config();

type Module = 'page' | 'ministry' | 'school' | 'blog' | 'leadership' | 'media' | 'announcement';
interface Target { path: string; module: Module; slug: string; meta?: Record<string, string>; sort?: number }

// Old address → where it lives in ChurchOS. "section" decides the website menu it appears under.
const TARGETS: Target[] = [
    { path: '/about-us/', module: 'page', slug: 'about', meta: { section: 'about' }, sort: 1 },
    { path: '/fundamental-beliefs/', module: 'page', slug: 'beliefs', meta: { section: 'about' }, sort: 2 },
    { path: '/the-pastorate/', module: 'page', slug: 'pastorate', meta: { section: 'about' }, sort: 3 },
    { path: '/the-excellent-men-ministry/', module: 'ministry', slug: 'excellent-men', sort: 1 },
    { path: '/good-women-ministry/', module: 'ministry', slug: 'good-women', sort: 2 },
    { path: '/the-teens-ministry/', module: 'ministry', slug: 'teens', sort: 3 },
    { path: '/the-youth-ministry/', module: 'ministry', slug: 'youth', meta: { form: 'mobile_church_report' }, sort: 4 },
    { path: '/the-children-ministry/', module: 'ministry', slug: 'children', sort: 5 },
    { path: '/contact-us/', module: 'page', slug: 'contact-us', meta: { section: 'hidden' }, sort: 10 },
    { path: '/prayers-and-counselling/', module: 'page', slug: 'prayers-and-counselling', meta: { section: 'contact', form: 'prayer' }, sort: 11 },
    { path: '/missions/', module: 'page', slug: 'missions', meta: { section: 'contact', form: 'missions' }, sort: 12 },
    { path: '/national-services/', module: 'page', slug: 'national-services', meta: { section: 'events' }, sort: 20 },
    { path: '/monthly-national-holy-ghost-service/', module: 'page', slug: 'monthly-national-holy-ghost-service', meta: { section: 'events' }, sort: 21 },
    { path: '/annual-rccg-convention/', module: 'page', slug: 'annual-rccg-convention', meta: { section: 'events' }, sort: 22 },
    { path: '/annual-holy-ghost-congress/', module: 'page', slug: 'annual-holy-ghost-congress', meta: { section: 'events' }, sort: 23 },
    { path: '/childrens-weekend/', module: 'page', slug: 'childrens-weekend', meta: { section: 'events' }, sort: 24 },
    { path: '/mens-conference/', module: 'page', slug: 'mens-conference', meta: { section: 'events' }, sort: 25 },
    { path: '/sisters-conference/', module: 'page', slug: 'sisters-conference', meta: { section: 'events' }, sort: 26 },
    { path: '/carol-service/', module: 'page', slug: 'carol-service', meta: { section: 'events' }, sort: 27 },
    { path: '/download-center/', module: 'page', slug: 'download-center', meta: { section: 'shop' }, sort: 30 },
    { path: '/sunday-school/', module: 'school', slug: 'sunday-school', meta: { form: 'school_registration', school: 'Sunday School', schedule: 'Sundays 8:10am – 9:00am' }, sort: 1 },
    { path: '/baptismal-class/', module: 'school', slug: 'baptismal-class', meta: { form: 'school_registration', school: 'Baptismal Class' }, sort: 2 },
    { path: '/school-of-disciples/', module: 'school', slug: 'school-of-disciples', meta: { form: 'school_registration', school: 'School of Disciples' }, sort: 3 },
    { path: '/workers-in-training/', module: 'school', slug: 'workers-in-training', meta: { form: 'school_registration', school: 'Workers-in-Training' }, sort: 4 },
    { path: '/bible-college/', module: 'school', slug: 'bible-college', meta: { form: 'school_registration', school: 'Bible College' }, sort: 5 },
    { path: '/live-services/', module: 'page', slug: 'live-services', meta: { section: 'media' }, sort: 40 },
    { path: '/messages/', module: 'page', slug: 'messages', meta: { section: 'media' }, sort: 41 },
    { path: '/photo-gallery/', module: 'page', slug: 'photo-gallery', meta: { section: 'media' }, sort: 42 },
];

// New addresses for links inside the imported text
const NEW_PATH: Record<string, string> = {
    '/': '/', '/about-us/': '/about', '/fundamental-beliefs/': '/p/beliefs', '/the-pastorate/': '/p/pastorate', '/contact-us/': '/contact',
    '/prayers-and-counselling/': '/p/prayers-and-counselling', '/missions/': '/p/missions', '/testimonies/': '/testimonies', '/events/': '/events',
    '/shop/': '/shop', '/cart/': '/shop/cart', '/school/': '/school', '/media/': '/media', '/blog/': '/blog', '/give/': '/give',
    '/the-excellent-men-ministry/': '/ministries/excellent-men', '/good-women-ministry/': '/ministries/good-women', '/the-teens-ministry/': '/ministries/teens',
    '/the-youth-ministry/': '/ministries/youth', '/the-children-ministry/': '/ministries/children',
};
for (const t of TARGETS) {
    if (!NEW_PATH[t.path]) NEW_PATH[t.path] = t.module === 'school' ? `/school/${t.slug}` : t.module === 'ministry' ? `/ministries/${t.slug}` : `/p/${t.slug}`;
}

// What the old home page showed, used when it can't be read from the page itself
const HOME_FALLBACK = {
    slides: [
        { title: 'Prayers and Counselling', subtitle: 'Kindly complete the form below You can also call any of our prayers and counselling help lines – 08022913883', ctaLabel: 'Read more', ctaUrl: '/p/prayers-and-counselling', image: '/wp-content/uploads/2020/08/counselling_r.jpg' },
        { title: 'The Teens Ministry', subtitle: 'Ages 13 to 20', ctaLabel: 'Read more', ctaUrl: '/ministries/teens', image: '/wp-content/uploads/2020/08/teens.jpg' },
        { title: 'Missions', subtitle: 'Missions and outreach', ctaLabel: 'Read more', ctaUrl: '/p/missions', image: '/wp-content/uploads/2020/08/outreach_prayers.jpg' },
        { title: 'Shop', subtitle: 'Books and resources', ctaLabel: 'Read more', ctaUrl: '/shop', image: '/wp-content/uploads/2020/08/Library.jpg' },
    ],
    ministryCovers: {
        'excellent-men': '/wp-content/uploads/2020/07/IMG_9861.jpg',
        'good-women': '/wp-content/uploads/2020/07/Good-women.jpg',
        children: '/wp-content/uploads/2020/07/IMG_3877.jpg',
        teens: '/wp-content/uploads/2020/08/teens.jpg',
    } as Record<string, string>,
    leaders: [
        { slug: 'pastors-kemi-and-sina-joseph', title: 'Pastors Kemi and Sina Joseph', role: 'P-I-C-Parish', image: '/wp-content/uploads/2020/07/pas.jpg', body: 'Pastor Sina Joseph is the resident pastor of RCCG He Reigns Assembly Parish, Lekki-Lagos; a unique man of God with full potentials in the service' },
        { slug: 'pastors-bukola-and-femi-salako', title: 'Pastors Bukola and Femi Salako', role: 'Pastor', image: '/wp-content/uploads/2020/07/IMG_5621.jpg', body: '' },
        { slug: 'pastor-and-ap-fatukasi', title: 'Pastor and A.P Fatukasi', role: 'Pastor', image: '/wp-content/uploads/2020/07/Fatukasi.jpg', body: '' },
    ],
    departmentsIntro: 'The Church is made up different departments and ministries working together in one purpose towards the unification and growth of the body of Christ',
    logo: '/wp-content/uploads/2020/07/cropped-logo.png',
    contact: { phone: '08022913883', email: 'hraevangelism@rccghralekki.com' },
    social: { facebook: 'https://www.facebook.com/rccg.hra', instagram: 'https://www.instagram.com/rccghra', youtube: 'https://www.youtube.com/@rccghra' },
    serviceTimes: [
        { label: 'Sunday Service', day: 'Sundays', time: '8:00am – 11:30am', note: 'Also live online' },
        { label: 'Sunday School', day: 'Sundays', time: '8:10am – 9:00am', note: '' },
    ],
};

// ---------------------------------------------------------------------------
const args = process.argv.slice(2);
const opt = (name: string) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const flag = (name: string) => args.includes(`--${name}`);
const SITE = (opt('site') || 'https://www.rccghralekki.com').replace(/\/+$/, '');
const SITE_HOST = new URL(SITE).hostname.replace(/^www\./, '');
const DRY = flag('dry-run');
const OVERWRITE = flag('overwrite');
const STATUS = flag('draft') ? 'draft' : 'published';
const UA = 'Mozilla/5.0 (ChurchOS website importer)';

const log = (...a: unknown[]) => console.log(...a);
const warnings: string[] = [];
const warn = (m: string) => { warnings.push(m); console.warn(`  ! ${m}`); };

const abs = (u: string, base = SITE) => { try { return new URL(u, base).toString(); } catch { return u; } };
const isOld = (u: string) => { try { const h = new URL(u, SITE).hostname.replace(/^www\./, ''); return h === SITE_HOST || h === 'rccghralekki.com'; } catch { return false; } };

async function get(url: string, tries = 3): Promise<Response | null> {
    for (let i = 0; i < tries; i++) {
        try {
            const r = await fetch(url, { headers: { 'User-Agent': UA, Accept: '*/*' }, redirect: 'follow', signal: AbortSignal.timeout(30_000) });
            if (r.ok) return r;
            if (r.status === 404) return null;
        } catch { /* retry */ }
        await new Promise((res) => setTimeout(res, 1000 * (i + 1)));
    }
    return null;
}
const html = async (url: string) => { const r = await get(url); return r ? await r.text() : null; };

// Turn WordPress HTML into the safe Markdown the website renders
const td = new TurndownService({ headingStyle: 'atx', bulletListMarker: '-', emDelimiter: '*', strongDelimiter: '**', codeBlockStyle: 'fenced' });
td.remove(['script', 'style', 'noscript', 'form', 'iframe', 'button', 'input', 'select', 'textarea', 'svg']);
td.addRule('images', { filter: 'img', replacement: () => '' });
td.addRule('links', {
    filter: (n) => n.nodeName === 'A' && !!(n as any).getAttribute('href'),
    replacement: (content, n) => {
        const label = content.trim();
        if (!label) return '';
        let href = String((n as any).getAttribute('href') || '');
        if (isOld(href)) {
            const p = new URL(href, SITE).pathname.replace(/\/?$/, '/');
            href = NEW_PATH[p] || NEW_PATH[p.toLowerCase()] || (p.startsWith('/wp-content/') ? new URL(href, SITE).toString() : `/blog/${p.split('/').filter(Boolean).pop() || ''}`);
        }
        if (!/^(https?:|mailto:|tel:|\/)/.test(href)) return label;
        return `[${label.replace(/[[\]]/g, '')}](${href.replace(/\s/g, '%20')})`;
    },
});
const toMarkdown = (h: string) => td.turndown(h).replace(/\n{3,}/g, '\n\n').replace(/^\s*\\-\s*$/gm, '').replace(/[ \t]+\n/g, '\n').trim();

const MAIN = ['.entry-content', 'article .post-content', '.page-content', '.post-content', 'article', 'main', '#content'];
const STRIP = [
    '.wpforms-container', '.wpcf7', '.nf-form-cont', '.gform_wrapper', 'form', '.sharedaddy', '.jp-relatedposts', '.sd-sharing', '.wp-block-buttons:has(form)',
    '.comments-area', '#comments', '.post-navigation', '.navigation', '.entry-meta', '.entry-footer', 'script', 'style', 'noscript',
];

interface Scraped { title: string; markdown: string; images: string[]; videos: string[]; date: string | null; author: string | null; summary: string | null }

function scrape(page: string, url: string): Scraped {
    const $ = cheerio.load(page);
    const title = ($('h1.entry-title').first().text() || $('meta[property="og:title"]').attr('content') || $('title').text()).replace(/\s*[|–-]\s*RCCG.*$/i, '').trim();
    let root = $('body');
    for (const s of MAIN) {
        const el = $(s).first();
        if (el.length && el.text().trim().length + el.find('img').length > 0) { root = el as any; break; }
    }
    const videos: string[] = [];
    root.find('iframe').each((_, el) => {
        const src = $(el).attr('src') || $(el).attr('data-src') || '';
        const m = /(?:youtube(?:-nocookie)?\.com\/embed\/|youtu\.be\/)([\w-]{11})/.exec(src);
        if (m) videos.push(`https://youtu.be/${m[1]}`);
    });
    root.find(STRIP.join(',')).remove();
    const images: string[] = [];
    root.find('img').each((_, el) => {
        const best = bestImage($(el).attr('srcset') || $(el).attr('data-srcset'), $(el).attr('data-src') || $(el).attr('src'));
        if (best && !/emoji|gravatar|spinner|loading|logo/i.test(best)) images.push(abs(best, url));
    });
    const featured = $('.post-featured-image img, .featured-image img, .wp-post-image').first();
    const featuredUrl = featured.length ? bestImage(featured.attr('srcset'), featured.attr('data-src') || featured.attr('src')) : $('meta[property="og:image"]').attr('content');
    if (featuredUrl && !/logo/i.test(featuredUrl)) images.unshift(abs(featuredUrl, url));
    const markdown = toMarkdown(root.html() || '');
    const date = $('time.entry-date').attr('datetime') || $('meta[property="article:published_time"]').attr('content') || $('time').first().attr('datetime') || null;
    const author = $('.author a, .byline a, .author.vcard').first().text().trim() || null;
    const firstPara = markdown.split('\n\n').find((p) => p.length > 40 && !p.startsWith('#')) || null;
    return { title, markdown, images: Array.from(new Set(images.map(fullSize))), videos, date, author, summary: firstPara ? firstPara.replace(/[*#>[\]()]/g, '').slice(0, 240) : null };
}

function bestImage(srcset?: string, src?: string): string | undefined {
    if (srcset) {
        const best = srcset.split(',').map((s) => s.trim().split(/\s+/)).map(([u, w]) => ({ u, w: parseInt(w || '0', 10) })).sort((a, b) => b.w - a.w)[0];
        if (best?.u) return best.u;
    }
    return src || undefined;
}
// WordPress thumbnails end in -400x350.jpg; the original is the same name without it
const fullSize = (u: string) => u.replace(/-\d{2,4}x\d{2,4}(?=\.(jpe?g|png|webp|gif)(\?|$))/i, '').replace(/-e\d{10,}(?=\.(jpe?g|png|webp|gif))/i, '');

// ---------------------------------------------------------------------------
async function main() {
    const church = opt('church');
    if (!church) { console.error('Usage: npm run import:website -- --church <church-slug> [--site https://www.rccghralekki.com] [--bookshop-owner you@example.com] [--overwrite] [--draft] [--dry-run]'); process.exit(1); }
    const { pool } = await import('@config/database');
    const { mediaService } = await import('@services/MediaService');

    const c = (await pool.query(`SELECT id, name FROM churches WHERE slug = $1`, [church])).rows[0];
    if (!c) throw new Error(`No church with slug "${church}". Check Settings → Church profile, or: SELECT name, slug FROM churches;`);
    const adminEmail = opt('admin');
    const actor = (await pool.query(
        adminEmail ? `SELECT id FROM users WHERE church_id = $1 AND lower(email) = lower($2)` : `SELECT id FROM users WHERE church_id = $1 AND role IN ('super_admin','admin') ORDER BY created_at LIMIT 1`,
        adminEmail ? [c.id, adminEmail] : [c.id]
    )).rows[0];
    if (!actor) throw new Error(adminEmail ? `No user ${adminEmail} in this church` : 'No admin user found for this church; pass --admin <email>');
    log(`Importing ${SITE} into "${c.name}"${DRY ? ' (dry run — nothing will be saved)' : ''}\n`);

    // ---- pictures (downloaded once; re-runs reuse them) ----
    const mediaCache = new Map<string, string | null>();
    async function image(u: string | undefined | null): Promise<string | null> {
        if (!u) return null;
        const url = abs(u);
        if (mediaCache.has(url)) return mediaCache.get(url)!;
        const existing = (await pool.query(`SELECT id FROM media_files WHERE church_id = $1 AND original_name = $2 AND deleted_at IS NULL LIMIT 1`, [c.id, url.slice(0, 200)])).rows[0];
        if (existing) { mediaCache.set(url, existing.id); return existing.id; }
        if (DRY) { mediaCache.set(url, 'dry-run'); return 'dry-run'; }
        let r = await get(url);
        if (!r && fullSize(url) !== u) r = await get(abs(u)); // original not found: use the size that was on the page
        if (!r) { warn(`picture not found: ${url}`); mediaCache.set(url, null); return null; }
        try {
            const buffer = Buffer.from(await r.arrayBuffer());
            const name = decodeURIComponent(new URL(url).pathname.split('/').pop() || 'image.jpg');
            const m = await mediaService.upload({ churchId: c.id, userId: actor.id, purpose: 'website' }, { originalname: name, buffer, mimetype: r.headers.get('content-type') || 'image/jpeg' });
            await pool.query(`UPDATE media_files SET original_name = $2 WHERE id = $1`, [m.id, url.slice(0, 200)]);
            mediaCache.set(url, m.id);
            return m.id;
        } catch (e: any) {
            warn(`picture skipped (${e.message}): ${url}`);
            mediaCache.set(url, null);
            return null;
        }
    }

    // ---- save one content item ----
    const counts = { created: 0, updated: 0, kept: 0, failed: 0 };
    async function save(module: Module, slug: string, d: { title: string; summary?: string | null; body?: string | null; cover?: string | null; gallery?: string[]; links?: Array<{ label: string; url: string }>; meta?: Record<string, any>; sort?: number; publishedAt?: string | null }) {
        const ex = (await pool.query(`SELECT id, body, cover_media_id, gallery, meta FROM website_content WHERE church_id = $1 AND module = $2 AND slug = $3 AND deleted_at IS NULL`, [c.id, module, slug])).rows[0];
        const label = `${module}/${slug}`;
        if (DRY) { log(`  ${ex ? (OVERWRITE ? 'would update' : 'would keep  ') : 'would create'} ${label} — "${d.title}" (${(d.body || '').length} chars, ${(d.gallery || []).length + (d.cover ? 1 : 0)} pictures)`); return; }
        const gallery = (d.gallery || []).filter((g) => g && g !== d.cover).slice(0, 40);
        if (ex && !OVERWRITE && !ex.meta?.starter) {
            // Only fill in what is missing, so nothing the office already edited is lost
            const fills: string[] = [];
            const params: any[] = [ex.id];
            if (!ex.body && d.body) { params.push(d.body); fills.push(`body = $${params.length}`); }
            if (!ex.cover_media_id && d.cover) { params.push(d.cover); fills.push(`cover_media_id = $${params.length}`); }
            if (!(ex.gallery || []).length && gallery.length) { params.push(JSON.stringify(gallery)); fills.push(`gallery = $${params.length}`); }
            params.push(JSON.stringify({ ...(d.meta || {}), ...(ex.meta || {}) })); fills.push(`meta = $${params.length}`);
            await pool.query(`UPDATE website_content SET ${fills.join(', ')}, updated_at = NOW() WHERE id = $1`, params);
            counts.kept++;
            log(`  kept    ${label}${fills.length > 1 ? ' (filled in missing parts)' : ''}`);
            return;
        }
        if (ex?.meta?.starter) d.meta = { ...(ex.meta || {}), ...(d.meta || {}), starter: undefined };
        const values = [d.title.slice(0, 160), d.summary?.slice(0, 400) || null, d.body || null, d.cover || null, JSON.stringify(gallery), JSON.stringify(d.links || []), JSON.stringify(d.meta || {}), d.sort ?? 0, STATUS, d.publishedAt || null, actor.id];
        if (ex) {
            await pool.query(
                `UPDATE website_content SET title=$2, summary=$3, body=$4, cover_media_id=$5, gallery=$6, links=$7, meta=$8, sort_order=$9, status=$10::varchar,
                        published_at = CASE WHEN $10::varchar = 'published' THEN COALESCE($11::timestamptz, published_at, NOW()) ELSE published_at END, updated_by=$12, updated_at=NOW()
                  WHERE id=$1`,
                [ex.id, ...values]
            );
            counts.updated++;
            log(`  updated ${label}`);
        } else {
            await pool.query(
                `INSERT INTO website_content (church_id, module, slug, title, summary, body, cover_media_id, gallery, links, meta, sort_order, status, published_at, created_by, updated_by)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12::varchar, CASE WHEN $12::varchar = 'published' THEN COALESCE($13::timestamptz, NOW()) END, $14, $14)`,
                [c.id, module, slug, ...values]
            );
            counts.created++;
            log(`  created ${label}`);
        }
    }

    // ---- 1. Home page: slideshow, departments, leaders, contact details ----
    log('Home page');
    const homeHtml = await html(`${SITE}/`);
    if (!homeHtml) throw new Error(`Could not open ${SITE}. Check the address and your internet connection.`);
    const $h = cheerio.load(homeHtml);
    const slides: Array<{ title: string; subtitle: string; ctaLabel: string; ctaUrl: string; image: string }> = [];
    $h('[class*="slide"]').each((_, el) => {
        const $s = $h(el);
        const img = $s.find('img').first();
        const bg = ($s.attr('style') || '').match(/url\(['"]?([^'")]+)/)?.[1];
        const image = bestImage(img.attr('srcset'), img.attr('data-src') || img.attr('src')) || bg;
        const title = $s.find('h1,h2,h3,.slider-title,.caption-title').first().text().trim();
        if (!image || !title || slides.some((x) => x.title === title)) return;
        const link = $s.find('a').last().attr('href') || '';
        slides.push({
            title, subtitle: ($s.find('p').first().text() || $s.find('.caption-desc').first().text()).replace(/\s+/g, ' ').trim(),
            ctaLabel: $s.find('a').last().text().trim() || 'Read more',
            ctaUrl: link && isOld(link) ? NEW_PATH[new URL(link, SITE).pathname.replace(/\/?$/, '/')] || '/' : link || '/',
            image: fullSize(abs(image)),
        });
    });
    const heroSource = slides.length >= 2 ? slides : HOME_FALLBACK.slides.map((s) => ({ ...s, image: abs(s.image) }));
    log(`  slideshow: ${heroSource.length} slides${slides.length >= 2 ? ' (read from the page)' : ' (from the known banners)'}`);
    const hero = [];
    for (const s of heroSource) hero.push({ title: s.title, subtitle: s.subtitle, ctaLabel: s.ctaLabel, ctaUrl: s.ctaUrl, mediaId: await image(s.image) });

    // P-I-C text and leader cards
    const picText = $h('*:contains("resident pastor")').filter((_, el) => $h(el).children().length === 0).first().text().replace(/\s+/g, ' ').trim();
    const deptIntro = $h('*:contains("departments and ministries working together")').filter((_, el) => $h(el).children().length === 0).first().text().replace(/\s+/g, ' ').trim();

    if (!DRY) {
        const { rows } = await pool.query(`SELECT * FROM website_settings WHERE church_id = $1`, [c.id]);
        const s = rows[0] || {};
        const empty = (v: any) => !v || (Array.isArray(v) ? !v.length : typeof v === 'object' ? !Object.keys(v).length : false);
        const logoId = !s.logo_media_id ? await image(abs(HOME_FALLBACK.logo)) : s.logo_media_id;
        const next = {
            site_name: s.site_name || 'RCCG He Reigns Assembly',
            tagline: s.tagline || 'My Place of Comfort',
            logo_media_id: logoId,
            hero: OVERWRITE || empty(s.hero) ? hero.filter((x) => x.mediaId) : s.hero,
            welcome: empty(s.welcome) ? { title: 'Welcome to He Reigns Assembly', subtitle: 'My Place of Comfort', body: '' } : s.welcome,
            service_times: empty(s.service_times) ? HOME_FALLBACK.serviceTimes : s.service_times,
            live: empty(s.live) ? { isLive: false, url: null, youtube: HOME_FALLBACK.social.youtube, facebook: HOME_FALLBACK.social.facebook, title: 'Live Services', schedule: 'Sundays 8:00am – 11:30am' } : s.live,
            contact: { ...HOME_FALLBACK.contact, ...(s.contact || {}) },
            social: { ...HOME_FALLBACK.social, ...(s.social || {}) },
            sections: s.sections || { testimonies: true, shop: true, events: true, blog: true, give: true, school: true, fellowships: true },
            announcement: s.announcement || {},
            departments_intro: deptIntro || HOME_FALLBACK.departmentsIntro,
        };
        await pool.query(
            `INSERT INTO website_settings (church_id, site_name, tagline, logo_media_id, hero, welcome, service_times, live, contact, social, sections, announcement, updated_by, updated_at)
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,NOW())
             ON CONFLICT (church_id) DO UPDATE SET site_name=$2, tagline=$3, logo_media_id=$4, hero=$5, welcome=$6, service_times=$7, live=$8, contact=$9, social=$10, sections=$11, announcement=$12, updated_by=$13, updated_at=NOW()`,
            [c.id, next.site_name, next.tagline, next.logo_media_id, JSON.stringify(next.hero), JSON.stringify({ ...next.welcome, departmentsIntro: next.departments_intro }), JSON.stringify(next.service_times),
                JSON.stringify(next.live), JSON.stringify(next.contact), JSON.stringify(next.social), JSON.stringify(next.sections), JSON.stringify(next.announcement), actor.id]
        );
        log('  website settings: logo, slideshow, service times, contact and social links saved');
    }

    log('\nLeaders');
    for (const [i, l] of HOME_FALLBACK.leaders.entries()) {
        await save('leadership', l.slug, { title: l.title, summary: l.role, body: i === 0 && picText ? picText : l.body, cover: await image(abs(l.image)), meta: { role: l.role }, sort: i + 1 });
    }

    // ---- 2. Pages, ministries, schools, events, media ----
    log('\nPages');
    for (const t of TARGETS) {
        const url = `${SITE}${t.path}`;
        const page = await html(url);
        if (!page) { warn(`could not open ${url}`); counts.failed++; continue; }
        const s = scrape(page, url);
        const imgIds: string[] = [];
        for (const u of s.images.slice(0, 40)) { const id = await image(u); if (id) imgIds.push(id); }
        const cover = imgIds[0] || (t.module === 'ministry' && HOME_FALLBACK.ministryCovers[t.slug] ? await image(abs(HOME_FALLBACK.ministryCovers[t.slug])) : null);
        const meta: Record<string, any> = { ...(t.meta || {}), sourceUrl: url };
        if (s.videos[0]) meta.videoUrl = s.videos[0];
        await save(t.module, t.slug, { title: s.title || t.slug, summary: s.summary, body: s.markdown || null, cover, gallery: imgIds.slice(1), meta, sort: t.sort });
    }

    // ---- 3. Blog posts ----
    log('\nBlog');
    const postUrls = new Set<string>();
    for (let p = 1; p <= 20; p++) {
        const listing = await html(p === 1 ? `${SITE}/blog/` : `${SITE}/blog/page/${p}/`);
        if (!listing) break;
        const $l = cheerio.load(listing);
        const before = postUrls.size;
        $l('article h2 a, article h3 a, .entry-title a, h2.post-title a').each((_, a) => { const href = $l(a).attr('href'); if (href && isOld(href)) postUrls.add(abs(href)); });
        if (postUrls.size === before) break;
    }
    if (!postUrls.size) warn('no blog posts found on /blog/');
    for (const u of postUrls) {
        const page = await html(u);
        if (!page) { warn(`could not open ${u}`); continue; }
        const s = scrape(page, u);
        const slug = new URL(u).pathname.split('/').filter(Boolean).pop() || '';
        const imgIds: string[] = [];
        for (const im of s.images.slice(0, 20)) { const id = await image(im); if (id) imgIds.push(id); }
        await save('blog', slug.slice(0, 100), {
            title: s.title, summary: s.summary, body: s.markdown, cover: imgIds[0] || null, gallery: imgIds.slice(1),
            meta: { author: s.author && !/admin/i.test(s.author) ? s.author : 'RCCG HRA', sourceUrl: u, ...(s.videos[0] ? { videoUrl: s.videos[0] } : {}) }, publishedAt: s.date,
        });
    }

    // ---- 4. Bookshop (optional) ----
    const ownerEmail = opt('bookshop-owner');
    if (ownerEmail) {
        log('\nBookshop');
        const owner = (await pool.query(`SELECT id FROM users WHERE church_id = $1 AND lower(email) = lower($2)`, [c.id, ownerEmail])).rows[0];
        if (!owner) warn(`--bookshop-owner ${ownerEmail} is not a user of this church; shop skipped`);
        else {
            const shop = await html(`${SITE}/shop/`);
            const $s = shop ? cheerio.load(shop) : null;
            const items: Array<{ url: string; title: string; price: number; image?: string }> = [];
            $s?.('li.product, .products .product').each((_, el) => {
                const $p = $s(el);
                const title = $p.find('.woocommerce-loop-product__title, h2, h3').first().text().trim();
                const priceText = ($p.find('.price ins .amount').first().text() || $p.find('.price .amount').first().text()).replace(/[^\d.]/g, '');
                const img = $p.find('img').first();
                const link = $p.find('a').first().attr('href');
                if (title && link) items.push({ url: abs(link), title, price: Number(priceText) || 0, image: bestImage(img.attr('srcset'), img.attr('data-src') || img.attr('src')) });
            });
            log(`  ${items.length} products found`);
            if (!DRY && items.length) {
                let vendor = (await pool.query(`SELECT id FROM marketplace_vendors WHERE church_id = $1 AND user_id = $2`, [c.id, owner.id])).rows[0];
                if (!vendor) {
                    vendor = (await pool.query(
                        `INSERT INTO marketplace_vendors (church_id, user_id, slug, business_name, tagline, description, category, plan, status, accepts_offline, offline_instructions)
                         VALUES ($1,$2,'hra-bookshop','HRA Bookshop','Books and resources from the church','Christian books and resources sold by RCCG He Reigns Assembly.','Books','free','active',true,'Pay at the church bookshop after service, or contact the church office.')
                         RETURNING id`,
                        [c.id, owner.id]
                    )).rows[0];
                    log('  created store "HRA Bookshop"');
                }
                for (const it of items) {
                    const page = await html(it.url);
                    const $p = page ? cheerio.load(page) : null;
                    const descHtml = $p ? $p('.woocommerce-product-details__short-description').html() || $p('#tab-description').html() || '' : '';
                    const description = descHtml ? toMarkdown(descHtml).replace(/^#+\s*Description\s*/i, '').slice(0, 5000) : null;
                    const images: string[] = [];
                    const gal = $p ? $p('.woocommerce-product-gallery img').map((_, im) => bestImage($p(im).attr('srcset'), $p(im).attr('data-large_image') || $p(im).attr('src'))).get() : [];
                    for (const u of [...gal, it.image].filter(Boolean).slice(0, 6) as string[]) { const id = await image(fullSize(abs(u))); if (id && !images.includes(id)) images.push(id); }
                    const slug = new URL(it.url).pathname.split('/').filter(Boolean).pop() || it.title.toLowerCase().replace(/[^a-z0-9]+/g, '-');
                    const exists = (await pool.query(`SELECT id FROM marketplace_products WHERE church_id = $1 AND slug = $2`, [c.id, slug])).rows[0];
                    if (exists && !OVERWRITE) { log(`  kept    ${it.title}`); continue; }
                    if (exists) await pool.query(`UPDATE marketplace_products SET title=$2, description=$3, price=$4, images=$5, updated_at=NOW() WHERE id=$1`, [exists.id, it.title, description, it.price, JSON.stringify(images)]);
                    else await pool.query(
                        `INSERT INTO marketplace_products (church_id, vendor_id, slug, title, description, category, price, images, status) VALUES ($1,$2,$3,$4,$5,'Books',$6,$7,'active')`,
                        [c.id, vendor.id, slug, it.title.slice(0, 150), description, it.price, JSON.stringify(images)]
                    );
                    log(`  ${exists ? 'updated' : 'added  '} ${it.title} — ₦${it.price}`);
                }
            }
        }
    }

    log(`\nDone. ${counts.created} created, ${counts.updated} updated, ${counts.kept} kept, ${counts.failed} pages could not be opened.`);
    if (warnings.length) log(`${warnings.length} warning(s) above.`);
    log('Next: open ChurchOS → Settings → Church Website to review the pages and the slideshow.');
    await pool.end();
}

main().catch((e) => { console.error(`\nImport failed: ${e.message}`); process.exit(1); });
