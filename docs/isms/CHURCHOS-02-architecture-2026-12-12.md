# CHURCHOS-02 — Architecture and trust boundaries

**Evidence item 2 · Gate G2 · Date:** 12 December 2026

![ChurchOS architecture](diagrams/architecture.png)

Source: `diagrams/architecture.dot` (Graphviz). Regenerate with `dot -Tpng -Gdpi=160 architecture.dot -o architecture.png`.

## Trust zones

| Zone | Contains | Trusts | Controls at the boundary |
| --- | --- | --- | --- |
| Public internet (untrusted) | Staff browsers, member phones, public visitors | Nothing | HTTPS only; every request authenticated or rate-limited |
| Edge | Cloudflare Turnstile (bot check); Cloudflare proxy *to confirm* | — | Bot check on 14 public form endpoints when `TURNSTILE_SECRET_KEY` is set |
| Application host (trusted) | Web app files, API, local backup folder | Its own configuration | TLS (host certificate), HSTS, CSP, CORS limited to own origins, session checks, permission guard |
| Data | PostgreSQL | API only | Listens on localhost; parameterised queries; ledger and audit tables append-only by trigger |
| Third-party processors (separate zones) | Paystack, Sendchamp, Zoho, email providers, Cloudflare R2, Expo | Signed/verified exchanges only | Secrets server-side only; Paystack webhooks verified by HMAC-SHA512; backups encrypted before upload |

## Components

| Component | Technology | Responsibility | Key security controls |
| --- | --- | --- | --- |
| Web app | React 18, TypeScript, Vite | Staff interface; public pages (giving, check-in, forms, privacy notice) | Access token (15 min) in memory/local storage; refresh token only in HttpOnly SameSite=Strict cookie; CSP; output escaped by React |
| Mobile app | Expo SDK 58, React Native | Check-in, member QR card, people search, notifications | Tokens in the device's secure storage (Keychain/Keystore); biometric unlock; HMAC-signed member card |
| API | Node.js 20, Express, TypeScript | All business logic and data access | Server sessions (idle 60 min, absolute 12 h on web); permission guard on every path; maker-checker approvals; rate limits; upload content checks; masked logs; Helmet headers |
| Scheduled jobs | node-cron inside the API, each under a database advisory lock | Reminders, ledger posting, reconciliation, backups, retention, payouts | Locks stop double runs; every run logged |
| Database | PostgreSQL | Church data, ledger, audit log | Ledger immutable and balanced (triggers); audit log append-only with SHA-256 hash chain per church; token-version trigger ends sessions on password/role change |
| Backups | JSON → gzip → AES-256-GCM | Nightly per church + platform | Self-test before storing; stored to every configured destination; restore script tested (item 13) |

## Main request paths

1. **Staff sign-in:** browser → API `/auth/login` → session row created → 15-minute access token in the body, refresh token in an HttpOnly cookie scoped to `/api/v1/auth` → silent refresh before expiry.
2. **Any staff action:** access token → session checked (not revoked, token version current) → role read from the database → module permission checked for the HTTP method → action → audit log entry.
3. **Online gift:** public giving page → API creates a Paystack transaction with the church's subaccount → giver enters card on Paystack's hosted page → Paystack webhook (signature verified, duplicates ignored) → gift recorded → ledger posting → reconciliation re-checks every 15 minutes.
4. **Messaging:** staff compose → unit cost checked against the church wallet → sent through Sendchamp or Zoho (fallback order: Zoho → Brevo → Resend → SMTP for email) → delivery status stored.
5. **Backup:** nightly job → export per church (secrets removed, dates as exact text) → encrypt → self-test → store to R2/local/WorkDrive → run logged → alert if any church fails.

## Single points of failure and fallbacks

| Dependency | If it fails | Fallback |
| --- | --- | --- |
| cPanel host / database | Service down | Restore from encrypted backups into a new host (runbook 2) |
| Email provider | Email not sent | Automatic fallback through the next configured provider; provider health suspends failing providers |
| Sendchamp / Zoho messaging | SMS/WhatsApp not sent | Provider health marks it down; alternative channel where configured |
| Paystack | No online giving or unit purchases | Manual offering entry continues; pending payments reconciled when back |
| Zoho Books | No mirror | Built-in ledger is the record; mirror catches up |
| Cloudflare R2 | One backup destination lost | Local folder and WorkDrive destinations |
