# CHURCHOS-07 — Security requirements checklist

**Evidence item 7 · Gates G2/G3 · Date:** 12 December 2026 · **Source:** the guide's security, data protection and payments baselines, checked against the code
**Full audit write-up:** "ChurchOS — Secure Development Guide Audit" (https://claude.ai/artifact/Sbrsch3UqDYgsZC5BNTNrm)

## Summary — 34 requirements

| Status | Count | Meaning |
| --- | --- | --- |
| Met | 6 | Already in place before the audit |
| Fixed in this audit | 9 | Gap closed in code and tested |
| Partly met | 8 | Main control in place; a named part still missing |
| Exception | 3 | Cannot be met as written; needs an Exception Register entry (item 17) |
| Open | 4 | Needs work or a decision before go-live |
| Process item | 4 | Hosting, staging or client decisions, not code |

58 automated checks pass against a real Postgres database (item 9). The changes still need independent review before release.

## 1. Security baseline (ISO/IEC 27001:2022 Annex A)

| Area | ISO 27001 control | Status | Evidence and gaps |
| --- | --- | --- | --- |
| Authentication | 5.17, 8.5 | Partly met | Two-step verification available to everyone; lockout after 5 failures (15 min); bcrypt cost 12; same reply for wrong email or password. Missing: two-step verification is not compulsory for staff and admins, no passkeys for approvers, no alert on repeated failures, and sign-up says when an email is already registered. |
| Sessions | 8.5 | Fixed in this audit | Server sessions, 15-min access tokens, 60-min idle and 12-h absolute limits on web, HttpOnly SameSite=Strict cookie, all sessions end on password or role change. |
| Authorisation | 5.3, 5.15, 8.2, 8.3 | Met | Central module guard checks the caller's permission on every API path; maker-checker on deletes and other sensitive actions the church switches on; no one approves their own request. Role now read live from the database. |
| Input and output | 8.7, 8.28 | Partly met | Parameterised queries throughout (interpolated SQL limited to allow-listed columns); React escapes output; forum posts are plain text; no eval. Uploads fixed. Missing: schema validation (Joi) covers core routes but newer modules (ledger, giving, forum, platform) validate by hand in services. |
| Transport and headers | 8.20, 8.24 | Fixed in this audit | API: Helmet with CSP, HSTS (production), nosniff, frame and referrer policy. Web: CSP and Permissions-Policy added. CORS limited to own origins. TLS version is set by the host — confirm TLS 1.2+ in cPanel. |
| Encryption | 8.24 | Exception | Integration secrets and backups encrypted with AES-256-GCM; only the last 4 digits of payout accounts stored. Dates of birth and phone numbers are not encrypted at rest (needed in queries for birthdays and search). |
| Errors and logging | 8.15, 8.17 | Fixed in this audit | Generic 500 messages in production; audit log append-only with a hash chain; secrets redacted and personal identifiers masked in logs. Clock sync is a host setting. |
| Abuse protection | 8.20, 8.21, 8.22 | Partly met | Rate limits on login, codes and all 14 public forms; Turnstile wired in. Missing until configured: Turnstile keys, and admin areas behind Cloudflare or an IP allow-list. |
| Dependencies and secrets | 8.8, 8.28 | Fixed in this audit | Lock files committed; CI workflow runs gitleaks, npm audit (fails on critical) and a licence allow-list. 3 high-severity web-app advisories remain (Exceptions). |
| Environments | 8.31, 8.33 | Process item | Code reads all keys from the environment; a separate staging with Paystack test keys and synthetic data must be set up and recorded. |
| Servers and containers | 8.9, 8.20 | Process item | cPanel shared hosting: patching, firewall and SSH are the host's; Postgres is reached on localhost. Needs a hardening record. |
| Resilience | 8.13, 8.14, 8.16 | Partly met | Nightly encrypted backups to more than one destination; provider health monitoring with fallbacks. Restore tested on the test environment (item 13). Missing: a production restore test record, and uptime, disk and certificate-expiry alerts. |

## 2. Data protection baseline (NDPA 2023, GAID 2025)

| Requirement | Law | Status | Evidence and gaps |
| --- | --- | --- | --- |
| Privacy notice | NDPA s.27 | Fixed in this audit | Notice page now names the church as controller and gives the DPO contact (from Privacy settings), with purposes, lawful bases, recipients, retention and rights. A short notice with a link sits on every public form. The DPO still has to approve the wording. |
| Minimal collection | NDPA s.24 | Process item | Most fields are optional. Each church (the controller) should confirm which fields it actually needs before go-live. |
| Consent | NDPA s.26 | Met | Consent log stores purpose, granted or withdrawn, policy version, time, IP and who recorded it; SMS, email and WhatsApp opt-ins are separate; email has one-click unsubscribe with a suppression list. |
| Children | NDPA s.31 | Fixed in this audit | Under-18 records need a named parent or guardian and their consent; time, method and recorder are stored on the record and in the consent log. Applies to staff forms, self-service updates and first timers. |
| Data subject rights | NDPA s.34–38 | Met | Staff tools to find, export, correct and erase one person (erasure anonymises and keeps financial totals); requests logged with a 30-day due date and an overdue count; public request form. |
| Retention | NDPA s.24 | Fixed in this audit | Nightly job purges old audit rows, redacts old SMS and WhatsApp text, deletes old notifications and unused phone tokens, and logs every run with counts. Anonymising stale first timers is off by default — each church must switch it on in Privacy settings. |
| Breach readiness | NDPA s.40 | Met | Audit log records logins, access changes, exports and admin actions with user, IP and time; the hash chain shows if it was altered. |
| Location and sub-processors | NDPA Part VIII | Open | Processors outside Nigeria: Cloudflare R2 (storage), Zoho (email, WhatsApp, books, backups), Cloudflare Turnstile, Expo (mobile push notifications). Paystack and Sendchamp are Nigerian. Each needs a DPO decision and the provider's DPA on file. |
| No secondary use | Processor duty | Met | No analytics, tracking or AI SDKs in the web or mobile app; church data is not used for anything outside the church's own instructions. |
| DPIA | NDPA s.28 | Open | Required: the system holds children's data and financial records. DPIA input is item 4; the DPO must complete the DPIA. |

## 3. Payments and financial integrations

| Control | Status | Evidence and gaps |
| --- | --- | --- |
| Credentials | Partly met | Paystack secret key used only on the server, never sent to the browser (only the public key is) and redacted in logs. Missing: calls aren't restricted to an allow-listed server IP in the Paystack dashboard. |
| Card data | Exception | Cards are entered on Paystack's hosted checkout, so card data never touches ChurchOS. The guide names Wibmo as the card partner; Paystack needs recording as an approved PCI-DSS partner with its Attestation of Compliance on file. |
| Ledger | Partly met | Double-entry; posted entries can't be edited or deleted (database trigger); corrections are reversing entries; SHA-256 chain; lock date. Missing: the ledger doesn't use its own database role. |
| Safe transfers | Fixed in this audit | Unique reference saved before Paystack is called; an unclear result is checked with Paystack before any retry; webhooks checked with a timing-safe HMAC-SHA512 signature and duplicates ignored. |
| Name check | Partly met | Church payout accounts are verified by Paystack name enquiry before they're saved. Provider transfers go to one pre-set recipient whose name isn't shown again before each run. |
| Limits and pause switch | Fixed in this audit | Per-transfer and daily limits on provider transfers; a pause switch in the platform console stops every outgoing transfer at once. |
| Maker-checker on payouts | Exception | The weekly automatic transfer to the messaging provider has no second approver. |
| Refunds to the paying account | Process item | ChurchOS has no refund feature; refunds are made in the Paystack dashboard, which returns money to the original card or account. |
| Fraud rules | Open | No signed fraud rules specification or fraud case screen; only Paystack's own fraud checks apply. |
| Reconciliation | Partly met | Every Paystack payment and gift is re-verified every 15 minutes; items that fail to post wait in a posting-issues queue; bank statements can be imported and matched. Missing: a daily bank-against-ledger reconciliation that alerts on any difference. |
| Masking | Met | No BVN collected; only the last 4 digits of payout accounts are stored and shown; logs mask account-like numbers. |
| Testing before collections | Open | Needs a signed-off run in Paystack test mode and a penetration test before live giving is switched on. |

## 4. Gaps fixed in this audit and how each was tested

| Area | Gap found | Fix | Tested |
| --- | --- | --- | --- |
| Sessions | Access tokens lasted 7 days and refresh tokens 30; the role was read from the token, so a demoted user kept old rights; nothing could revoke a session | Server-side sessions: 15-minute access tokens, rotating refresh tokens, 60-minute idle and 12-hour absolute limits on web (14 and 60 days on mobile). A database trigger ends every session on a password, role, status, email or church change. Role is re-read from the database on each request. "Sign out everywhere" and a signed-in devices list | 19 checks over HTTP |
| Session cookies | Web refresh tokens would have sat in page-readable storage | Web refresh token kept only in a Secure, HttpOnly, SameSite=Strict cookie scoped to /api/v1/auth; the web app refreshes silently on expiry | In a browser: cookie flags, no token in storage, one silent refresh |
| CORS | ALLOWED_ORIGINS=* was honoured in production | * ignored in production; only ALLOWED_ORIGINS plus FRONTEND_URL; refused if neither is set | Own origin allowed, other origin blocked |
| Web headers | Web app sent no Content-Security-Policy | CSP and Permissions-Policy added to .htaccess | 0 violations across landing, sign-in, privacy and docs pages |
| Public forms | QR check-in, member self-update, profile links and QR sign-up had no rate limit; no bot check anywhere | One guard over all 14 public form endpoints: rate limits (a higher limit for check-in, since a congregation shares one Wi-Fi IP) and a Cloudflare Turnstile check once TURNSTILE_SECRET_KEY is set | Refused without bot token; 4th submission rate-limited |
| Uploads | Only the browser's declared file type was checked | File contents checked against an allow-list, name must match contents, ClamAV scan when CLAMAV_HOST is set | Disguised PNG and executable rejected; real CSV/XLSX accepted |
| Spreadsheet parsing | Server parsed uploaded bank statements with the unmaintained xlsx package (prototype pollution, ReDoS) | Replaced with exceljs and a strict CSV parser; __proto__ headers ignored | Dates, amounts, quoted commas; pollution attempt fails |
| Dependencies | API: 1 critical, 10 high. Web: 1 critical, 10 high | API: 0 critical, 0 high. Web: 0 critical, 3 high (see Exceptions). Mobile: 0 high | npm audit |
| Build checks | No dependency audit or secret scan on build | GitHub Actions workflow in all three repos: gitleaks, npm audit failing on critical, licence allow-list | Workflow written; runs once pushed to GitHub |
| Audit log | Rows could not be edited by the app, but removal or change by a database admin would not show | Per-church SHA-256 hash chain on every row and a verify_audit_chain() check | Detects an edited row and a deleted row |
| Logs | Full emails and phone numbers written to logs | Emails, phone numbers and long account-like numbers masked in every log line | Masked; IDs, dates and amounts untouched |
| Children | Under-18 records saved with no guardian | Parent or guardian name and consent required for under-18 members and first timers, on staff and self-service forms; time, method and recorder stored | 6 checks |
| Privacy notice | Notice didn't name the controller or DPO; public forms had no short notice | Controller and DPO contact on the notice page; a short notice on every public form | Type-checked and built |
| Retention | Runs not logged; notifications, phone tokens, WhatsApp history and ended sessions not covered | Each run logged with counts; those four data sets added | 2 checks |
| Provider payouts | A timeout after Paystack accepted a transfer reset it to owed, so the next weekly run could pay twice; no limits or pause | Status query before any retry; per-transfer and daily limits; a pause switch in the platform console | 7 checks with a fake Paystack |

## 5. Actions before go-live

**Configuration**

1. Put the web app and API on the same site (e.g. `app.` and `api.` of one domain) so the SameSite=Strict session cookie works; otherwise set `COOKIE_SAMESITE=none`.
2. Set `ALLOWED_ORIGINS` and `FRONTEND_URL` to the real web app address.
3. Create a Cloudflare Turnstile widget; set `TURNSTILE_SECRET_KEY` (API) and `VITE_TURNSTILE_SITE_KEY` (web).
4. Run ClamAV (clamd) where the API can reach it and set `CLAMAV_HOST`.
5. Tighten the web CSP `connect-src` from any HTTPS address to the API's own address.
6. Set `PROVIDER_TRANSFER_MAX` and `PROVIDER_TRANSFER_DAILY_MAX` to amounts finance agrees.
7. Each church: set its DPO contact and retention periods in Privacy settings; decide on anonymising stale first timers.

**Hosting and operations**

8. Push all three repositories to the company GitHub organisation (private) so the security workflow runs.
9. Restrict the Paystack secret key to the server's IP address in the Paystack dashboard.
10. Put admin access behind Cloudflare, IP-restricted where possible; confirm TLS 1.2+ and time sync on the host.
11. Set up a separate staging environment with Paystack test keys and synthetic data.
12. Add uptime, disk and certificate-expiry alerts.
13. Run and record a restore test on production backups (test-environment run done — item 13).
14. Give the ledger its own database role, if the host allows more than one.
15. Export the production schema (`node db-tool.js schema`) and commit it as the baseline (see item 14).

**ISMS decisions**

16. G1/G2 approval; DPO decisions and DPAs; DPIA; exception approvals; penetration test and Paystack test-mode sign-off; decide on compulsory two-step verification for admin/finance; independent review and G3 co-sign by the Risk Manager or MD/CEO.
