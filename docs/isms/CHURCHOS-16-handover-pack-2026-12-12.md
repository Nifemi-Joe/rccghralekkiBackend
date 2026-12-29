# CHURCHOS-16 — Handover pack

**Evidence item 16 · Date:** 12 December 2026
Everything someone needs to run, support or take over ChurchOS. **This document holds no secret values.** Secrets are in **Zoho Vault › ChurchOS**; this list says which entry holds each one.

## 1. Systems and owners

| Item | Detail | Owner / admin |
| --- | --- | --- |
| Source code | `rccghralekkiBackend` (API), `rccg-hra-frontend` (web), `churchos-mobile` (mobile) — to move to the Global SJX GitHub organisation, private, branch protection on `main` | *to confirm* |
| Hosting | cPanel account (API, web app, PostgreSQL) — provider and plan *to record* | *to confirm* |
| Domain and DNS | *to record* (registrar, Cloudflare) | |
| Paystack | Platform account receiving the platform's share; churches have subaccounts | |
| Sendchamp | SMS, WhatsApp | |
| Zoho | One account: Mail/CPaaS, Campaigns, Books, WorkDrive; data centre `ZOHO_DC` | |
| Cloudflare | R2 bucket for files and backups; Turnstile widget; DNS | |
| Email fallbacks | Brevo, Resend, cPanel SMTP mailbox | |
| Apple App Store / Google Play | Developer accounts; Expo (EAS) project | |
| Platform administrators | Emails in `PLATFORM_ADMIN_EMAILS` | |

Every third-party account must have two-factor sign-in and at least two named administrators from Global SJX (no single person holding the only access).

## 2. How to run it

| Task | How |
| --- | --- |
| Install / redeploy | `DEPLOY_CPANEL.md`; Runbook 1 |
| Database tool on cPanel (no `psql`) | `node db-tool.js check \| extension \| tables \| load <file.sql> \| schema [out.sql]` |
| Migrations | Run at API start-up; or `npm run migrate` |
| Seed default prices | `npm run seed` (safe to re-run; `--force-prices` to overwrite) |
| Backups | Nightly at 01:10 (`BACKUP_CRON`), kept 35 days (`BACKUP_RETENTION_DAYS`); full manual backup now: `npm run backup:all`; platform-only: Platform console → Backups → *Back up platform now*; one church: its Integrations page |
| Restore | `npm run backup:restore` — Runbook 2 |
| Decrypt one backup | `npm run backup:decrypt -- <file.enc>` |
| Pause payouts | Platform console → *Outgoing transfers* → *Pause all transfers* — Runbook 5 |
| Scheduled jobs | Inside the API (node-cron), each under a database lock: reminders, ledger posting, reconciliation (every 15 min), backups, retention, payouts, provider health. `DISABLE_CRON=true` turns them off on a second instance |
| Logs | API log files (`LOG_FILE`), personal data masked; audit log in the database (`audit_logs`) |
| Health check | `GET /health` |

## 3. Environment variables (API)

The API reads all settings from its `.env` file on the host (never committed). `.env.example` in the repository lists them with safe placeholder values. Marked **Yes** = secret: keep it only in the server `.env` and in Zoho Vault.

### Core

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `ALLOWED_ORIGINS` | No | — |
| `API_PREFIX` | No | — |
| `API_PUBLIC_URL` | No | — |
| `API_VERSION` | No | — |
| `APP_NAME` | No | — |
| `DEFAULT_COUNTRY_CODE` | No | — |
| `DISABLE_CRON` | No | — |
| `FRONTEND_URL` | No | — |
| `LOG_FILE` | No | — |
| `LOG_LEVEL` | No | — |
| `NODE_ENV` | No | — |
| `PLATFORM_ADMIN_EMAILS` | No | — |
| `PORT` | No | — |
| `RUN_MIGRATIONS` | No | — |
| `SEED_PRICING` | No | — |
| `TZ` | No | — |
| `UPLOAD_DIR` | No | — |

### Database

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `DATABASE_URL` | **Yes** | ChurchOS › API › DATABASE_URL |
| `DB_POOL_MAX` | No | — |
| `DB_SSL` | No | — |
| `DB_SSL_REJECT_UNAUTHORIZED` | No | — |
| `TARGET_DATABASE_URL` | Yes (restore only, set by hand) | Not stored — set only while running a restore |

### Sessions and sign-in

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `ACCESS_TOKEN_TTL` | No | — |
| `COOKIE_DOMAIN` | No | — |
| `COOKIE_SAMESITE` | No | — |
| `JWT_REFRESH_SECRET` | **Yes** | ChurchOS › API › JWT_REFRESH_SECRET |
| `JWT_SECRET` | **Yes** | ChurchOS › API › JWT_SECRET |
| `LOGIN_LOCK_MINUTES` | No | — |
| `LOGIN_MAX_ATTEMPTS` | No | — |
| `MOBILE_SESSION_ABSOLUTE_HOURS` | No | — |
| `MOBILE_SESSION_IDLE_MINUTES` | No | — |
| `MFA_ISSUER` | No | — |
| `MFA_REQUIRED_ROLES` | No | — |
| `SESSION_ABSOLUTE_HOURS` | No | — |
| `SESSION_CACHE_MS` | No | — |
| `SESSION_IDLE_MINUTES` | No | — |

### Abuse protection

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `AUTH_RATE_LIMIT_MAX` | No | — |
| `CLAMAV_HOST` | No | — |
| `CLAMAV_PORT` | No | — |
| `PUBLIC_CHECKIN_RATE_LIMIT_MAX` | No | — |
| `PUBLIC_WRITE_RATE_LIMIT_MAX` | No | — |
| `RATE_LIMIT_MAX_REQUESTS` | No | — |
| `RATE_LIMIT_WINDOW_MS` | No | — |
| `TURNSTILE_SECRET_KEY` | **Yes** | ChurchOS › API › TURNSTILE_SECRET_KEY |

### Encryption keys

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `DATA_ENCRYPTION_KEY` | **Yes** | ChurchOS › API › DATA_ENCRYPTION_KEY |
| `MEMBER_CARD_SECRET` | **Yes** | ChurchOS › API › MEMBER_CARD_SECRET |
| `UNSUBSCRIBE_SECRET` | **Yes** | ChurchOS › API › UNSUBSCRIBE_SECRET |

### Payments

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `ALLOW_PLATFORM_FLOAT_SENDING` | No | — |
| `PAYSTACK_BASE_URL` | No | — |
| `PAYSTACK_PUBLIC_KEY` | No | — |
| `PAYSTACK_SECRET_KEY` | **Yes** | ChurchOS › API › PAYSTACK_SECRET_KEY |
| `PROVIDER_AUTO_SETTLE` | No | — |
| `PROVIDER_FAILURE_THRESHOLD` | No | — |
| `PROVIDER_SUBSCRIPTION_SUSPEND_MINUTES` | No | — |
| `PROVIDER_TRANSFER_DAILY_MAX` | No | — |
| `PROVIDER_TRANSFER_MAX` | No | — |
| `PROVIDER_TRANSFER_MIN` | No | — |
| `PROVIDER_TRANSFER_RECIPIENT_CODE` | No | — |
| `PROVIDER_TRANSIENT_SUSPEND_MINUTES` | No | — |

### Messaging

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `SENDCHAMP_API_KEY` | **Yes** | ChurchOS › API › SENDCHAMP_API_KEY |
| `SENDCHAMP_BASE_URL` | No | — |
| `SENDCHAMP_PUBLIC_KEY` | No | — |
| `SENDCHAMP_ROUTE` | No | — |
| `SENDCHAMP_SENDER_NAME` | No | — |
| `SENDCHAMP_WHATSAPP_NUMBER` | No | — |
| `SENDCHAMP_WHATSAPP_TEMPLATE_MAP` | No | — |
| `SMS_SENDER_ID` | No | — |
| `VOICE_PROVIDER` | No | — |
| `WHATSAPP_PROVIDER` | No | — |

### Messaging (legacy)

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `TERMII_API_KEY` | **Yes** | ChurchOS › API › TERMII_API_KEY |
| `TERMII_BASE_URL` | No | — |
| `TERMII_SENDER_ID` | No | — |
| `TWILIO_ACCOUNT_SID` | **Yes** | ChurchOS › API › TWILIO_ACCOUNT_SID |
| `TWILIO_AUTH_TOKEN` | **Yes** | ChurchOS › API › TWILIO_AUTH_TOKEN |
| `TWILIO_PHONE_NUMBER` | No | — |
| `TWILIO_WHATSAPP_NUMBER` | No | — |

### Email

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `BREVO_API_KEY` | **Yes** | ChurchOS › API › BREVO_API_KEY |
| `EMAIL_FROM_ADDRESS` | No | — |
| `EMAIL_FROM_NAME` | No | — |
| `RESEND_API_KEY` | **Yes** | ChurchOS › API › RESEND_API_KEY |
| `SMTP_DEBUG` | No | — |
| `SMTP_FROM` | No | — |
| `SMTP_FROM_EMAIL` | No | — |
| `SMTP_FROM_NAME` | No | — |
| `SMTP_HOST` | No | — |
| `SMTP_PASS` | **Yes** | ChurchOS › API › SMTP_PASS |
| `SMTP_PASSWORD` | **Yes** | ChurchOS › API › SMTP_PASSWORD |
| `SMTP_PORT` | No | — |
| `SMTP_SECURE` | No | — |
| `SMTP_USER` | No | — |

### Zoho

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `ZOHO_BOOKS_ORG_ID` | No | — |
| `ZOHO_CAMPAIGNS_ENABLED` | No | — |
| `ZOHO_CAMPAIGNS_FROM_EMAIL` | No | — |
| `ZOHO_CAMPAIGNS_MIN_RECIPIENTS` | No | — |
| `ZOHO_CLIENT_ID` | No | — |
| `ZOHO_CLIENT_SECRET` | **Yes** | ChurchOS › API › ZOHO_CLIENT_SECRET |
| `ZOHO_CPAAS_BASE_URL` | No | — |
| `ZOHO_CPAAS_BOUNCE_ADDRESS` | No | — |
| `ZOHO_CPAAS_FROM_ADDRESS` | No | — |
| `ZOHO_CPAAS_FROM_NAME` | No | — |
| `ZOHO_CPAAS_MAIL_TOKEN` | **Yes** | ChurchOS › API › ZOHO_CPAAS_MAIL_TOKEN |
| `ZOHO_CPAAS_PHONE_FORMAT` | No | — |
| `ZOHO_CPAAS_SMS_SENDER_KEY` | **Yes** | ChurchOS › API › ZOHO_CPAAS_SMS_SENDER_KEY |
| `ZOHO_CPAAS_SMS_TOKEN` | **Yes** | ChurchOS › API › ZOHO_CPAAS_SMS_TOKEN |
| `ZOHO_CPAAS_VOICE_AGENT` | No | — |
| `ZOHO_CPAAS_VOICE_FROM` | No | — |
| `ZOHO_CPAAS_VOICE_OTP_TEMPLATE` | No | — |
| `ZOHO_CPAAS_VOICE_TEMPLATE` | No | — |
| `ZOHO_CPAAS_VOICE_TOKEN` | **Yes** | ChurchOS › API › ZOHO_CPAAS_VOICE_TOKEN |
| `ZOHO_CPAAS_WHATSAPP_FROM` | No | — |
| `ZOHO_CPAAS_WHATSAPP_TEMPLATE` | No | — |
| `ZOHO_CPAAS_WHATSAPP_TOKEN` | **Yes** | ChurchOS › API › ZOHO_CPAAS_WHATSAPP_TOKEN |
| `ZOHO_DC` | No | — |
| `ZOHO_REFRESH_TOKEN` | **Yes** | ChurchOS › API › ZOHO_REFRESH_TOKEN |
| `ZOHO_WORKDRIVE_BACKUP_FOLDER_ID` | No | — |
| `ZOHO_WORKDRIVE_DOCS_FOLDER_ID` | No | — |

### Storage and backups

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `BACKUP_CRON` | No | — |
| `BACKUP_ENABLED` | No | — |
| `BACKUP_RETENTION_DAYS` | No | — |
| `STORAGE_LOCAL_DIR` | No | — |
| `STORAGE_LOCAL_ENABLED` | No | — |
| `STORAGE_S3_ACCESS_KEY_ID` | **Yes** | ChurchOS › API › STORAGE_S3_ACCESS_KEY_ID |
| `STORAGE_S3_BUCKET` | No | — |
| `STORAGE_S3_ENDPOINT` | No | — |
| `STORAGE_S3_FORCE_PATH_STYLE` | No | — |
| `STORAGE_S3_PREFIX` | No | — |
| `STORAGE_S3_REGION` | No | — |
| `STORAGE_S3_SECRET_ACCESS_KEY` | **Yes** | ChurchOS › API › STORAGE_S3_SECRET_ACCESS_KEY |
| `STORAGE_S3_SSE` | No | — |

### Push notifications

| Variable | Secret? | Vault entry |
| --- | --- | --- |
| `EXPO_ACCESS_TOKEN` | **Yes** | ChurchOS › API › EXPO_ACCESS_TOKEN |
| `VAPID_EMAIL` | No | — |
| `VAPID_PRIVATE_KEY` | **Yes** | ChurchOS › API › VAPID_PRIVATE_KEY |
| `VAPID_PUBLIC_KEY` | No | — |


The legacy Termii and Twilio settings should be empty in production (finding F7).
`MFA_REQUIRED_ROLES` (e.g. `admin,finance`) prompts those roles to set up two-step verification at sign-in; it does not yet block sign-in.

### Web app (build-time, none secret)

| Variable | Purpose |
| --- | --- |
| `VITE_API_URL` | API address |
| `VITE_TURNSTILE_SITE_KEY` | Turnstile site key (public) |
| `VITE_APP_NAME`, `VITE_APP_TAGLINE`, `VITE_COMPANY_NAME`, `VITE_SUPPORT_EMAIL` | Branding |

### Mobile app (build-time, none secret)

| Variable | Purpose |
| --- | --- |
| `EXPO_PUBLIC_API_URL` | API address |
| `EXPO_PUBLIC_WEB_URL` | Web app address (links) |
| `EXPO_PUBLIC_APP_NAME` | Branding |

## 4. Vault checklist

| Done | Item |
| --- | --- |
| ☐ | Every **Yes** variable above saved in Zoho Vault › ChurchOS › API, with the date set |
| ☐ | Every previous `DATA_ENCRYPTION_KEY` kept with its date range (needed to read old backups) |
| ☐ | cPanel, database, Paystack, Sendchamp, Zoho, Cloudflare, Brevo, Resend, Apple, Google, Expo, GitHub, domain registrar logins in Vault, shared with at least two named people |
| ☐ | Vault access reviewed when anyone leaves |

## 5. Known open items handed over

Findings F1, F4–F7 (item 14), exceptions E1–E4 (item 17), penetration test (item 10), production restore test (item 13), host hardening record (item 11).

## 6. Handover sign-off

| Handed over by | Received by | Date |
| --- | --- | --- |
| | | |
