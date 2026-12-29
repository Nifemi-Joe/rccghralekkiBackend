# CHURCHOS-11 — Hardening record

**Evidence item 11 · Gate G3 · Date:** 12 December 2026 · **Status:** application settings recorded; host settings to be filled in from cPanel by the person with host access.

## 1. Application hardening (set in code — verified)

| Setting | Value | Where |
| --- | --- | --- |
| HTTPS redirect (web) | All HTTP → HTTPS (301) | `public/.htaccess` |
| HSTS | `max-age=31536000; includeSubDomains` (web); Helmet HSTS on the API in production | `.htaccess`, `src/server.ts` |
| Content-Security-Policy (web) | `default-src 'self'`; scripts only from self and `challenges.cloudflare.com` (Turnstile) | `.htaccess` |
| Permissions-Policy (web) | camera self, geolocation self, microphone and payment off | `.htaccess` |
| Other headers | `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: SAMEORIGIN` | `.htaccess`; Helmet on the API |
| CORS (API) | Production: only `ALLOWED_ORIGINS` + `FRONTEND_URL`; `*` ignored | `src/server.ts`, `src/config/security.ts` |
| Cookies | Refresh cookie `churchos_rt`: HttpOnly, Secure in production, SameSite=Strict, path `/api/v1/auth` | `src/middleware/refreshCookie.ts` |
| Sessions | Access 15 min; web idle 60 min / absolute 12 h; mobile idle 14 days / absolute 60 days | `.env` (`ACCESS_TOKEN_TTL`, `SESSION_*`, `MOBILE_SESSION_*`) |
| Login protection | 5 failures → 15-minute lock; bcrypt cost 12; minimum password 10 characters | `LOGIN_MAX_ATTEMPTS`, `LOGIN_LOCK_MINUTES` |
| Rate limits | General API, auth, public writes, check-in (600 per 10 min) | `RATE_LIMIT_*`, `AUTH_RATE_LIMIT_MAX`, `PUBLIC_*_RATE_LIMIT_MAX` |
| Errors | Generic messages in production; stack traces only in logs | `NODE_ENV=production` |
| Logs | Secrets redacted; emails, phones and long numbers masked | `src/config/logger.ts` |
| Database connection | Pool max 20; SSL optional (`DB_SSL`) — not needed on localhost | `src/config/database.ts` |
| Time zone | API adopts the database time zone at start-up and warns if it differs | `alignTimeZoneWithDatabase()` |
| Production key check | API refuses to start in production without a valid 32-byte `DATA_ENCRYPTION_KEY` | `src/utils/crypto.ts` |
| Upload storage | Outside the web root; content-type allow-list; ClamAV when `CLAMAV_HOST` is set | `src/utils/fileSafety.ts` |

## 2. Host hardening (cPanel) — to record

| Item | Required (guide) | Actual setting | Checked by / date |
| --- | --- | --- | --- |
| Hosting provider and data-centre country | Recorded | | |
| cPanel account access | Named accounts; MFA on cPanel login | | |
| SSH | Key-only, or disabled if unused | | |
| TLS | TLS 1.2+ only; valid certificate with auto-renew (AutoSSL / Let's Encrypt) | | |
| PostgreSQL | Listens on localhost only; app user is not a superuser; remote access off | | |
| Database users | Separate role for the app; ideally a separate role for the ledger | | |
| File permissions | `.env` 600, owned by the account; not in `public_html` | | |
| Directory listing | Off (`Options -Indexes`) | | |
| Node.js version | 20 LTS, patched | | |
| Server clock | NTP sync on; server and database time zones recorded | | |
| Firewall / ModSecurity | Enabled at host | | |
| Backups by host | Host backups on, as a second layer to ChurchOS's encrypted backups | | |
| Admin access | Behind Cloudflare, IP-restricted where possible | | |
| Monitoring | Uptime, disk space and certificate-expiry alerts | | |
| Cloudflare | DNS proxied (orange cloud), SSL mode Full (strict), WAF on | | |

## 3. Third-party dashboards — to record

| Service | Setting | Actual | Checked |
| --- | --- | --- | --- |
| Paystack | Secret key restricted to server IP; webhook URL set; 2FA on dashboard; team members named | | |
| Cloudflare | 2FA; R2 token limited to one bucket, read/write only | | |
| Zoho | 2FA; OAuth client limited to needed scopes; data centre recorded | | |
| Sendchamp | 2FA; sender ID approved | | |
| Apple / Google developer accounts | 2FA; named team members | | |
| GitHub organisation | 2FA required; repositories private; branch protection on `main` | | |
