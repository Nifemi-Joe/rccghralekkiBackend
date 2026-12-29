# CHURCHOS-10 — Penetration test: scope and fix log

**Evidence item 10 · Gate G3 · Date:** 12 December 2026 · **Status: not yet done.** Required before go-live and before live online giving (guide; DPIA item 4).

This document is the scope to send to testers for a quotation, and the fix log to fill in afterwards.

## 1. Targets

| Target | Address | Notes |
| --- | --- | --- |
| Web app | *production/staging web URL* | React single-page app; public pages and staff app |
| API | *API URL*`/api/v1` | REST, JSON; ~60 route groups |
| Mobile app | iOS and Android builds from EAS | Provide test builds (TestFlight / internal track) |
| Public pages | `/give/:slug`, `/check-in/:eventId`, `/checkin/:eventId`, `/register`, `/register/:eventId`, `/absence/:eventId`, `/privacy-policy`, `/privacy`, `/member/update/:memberId`, `/profile/update/:token`, `/complete-profile/:token` | No login; rate-limited; Turnstile |

**Test against staging** with Paystack **test** keys and synthetic data. No production member data is to be used.

## 2. Accounts to provide

Two churches (A and B), each with: admin, pastor, finance, staff, follow-up leader, follow-up coordinator, member. Plus one platform administrator account. Two-step verification on one admin.

## 3. Priority test areas

| # | Area | What to try |
| --- | --- | --- |
| P1 | **Tenant isolation** | Church A user reading or changing church B data by changing IDs in paths, bodies, query strings, exports and file links |
| P2 | Authorisation | Each role against every module and method; member role against staff APIs; approving own requests |
| P3 | Sessions | Token replay after logout/role change, refresh-token reuse, cookie flags, CSRF on cookie-based refresh |
| P4 | Authentication | Brute force, lockout bypass, account enumeration (sign-up currently reveals registered emails — known), two-step bypass, password reset flow |
| P5 | Payments | Forged or replayed Paystack webhooks; amount tampering; unit-purchase crediting without payment; payout settings |
| P6 | Public forms | Rate-limit bypass, Turnstile bypass, member enumeration through self-update and check-in |
| P7 | Uploads | Disguised files, oversized files, spreadsheet attacks, path traversal in file names, access to other churches' files |
| P8 | Injection and XSS | SQL injection on filters and sort parameters; stored XSS in names, notes, forum, rich-text editor content |
| P9 | Mobile | Token storage, certificate handling, QR card forgery, deep links |
| P10 | Configuration | Headers, CSP, CORS, TLS versions, exposed admin paths, directory listing on cPanel |

**Out of scope:** denial-of-service load testing; social engineering; third-party platforms (Paystack, Zoho, Sendchamp, Cloudflare) themselves.

## 4. Rules of engagement

Testing window agreed in writing; testers' IP addresses shared in advance; stop and report at once on any finding that exposes real data; findings sent encrypted; report to include severity (CVSS), reproduction steps and evidence.

## 5. Fix log (complete after the test)

| Finding ID | Title | Severity | Fix / change ref | Fixed on | Retested by | Retest result |
| --- | --- | --- | --- | --- | --- | --- |
| | | | | | | |

**Go-live condition:** no open Critical or High findings; Medium findings either fixed or in the Exception Register (item 17).
