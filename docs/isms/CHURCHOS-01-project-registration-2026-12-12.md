# CHURCHOS-01 — Project registration

**Evidence item 1 · Gate G1 · Date:** 12 December 2026 · **Status:** for ISMS Manager approval

| Field | Entry |
| --- | --- |
| Project name | ChurchOS (formerly the RCCG HRA Lekki church app) |
| Project type | Software platform (multi-tenant SaaS) — internal build |
| Purpose | Lets churches manage members, first timers and follow-up, services and attendance, giving and accounting, and SMS/email/WhatsApp messaging, with a web app, an iOS/Android app and public pages (giving, check-in, forms) |
| First client | RCCG He Reigns Assembly (HRA), Lekki, Lagos |
| Other clients | Any church that registers; each church is a separate tenant with its own data |
| Business owner | *To confirm:* Global SJX Limited or Nifemi Joseph as platform operator |
| Developer | Nifemi Joseph |
| ISMS / DPO contact | ISMS Manager and DPO, Global SJX Limited |
| Go-live target | *To set at G3* |
| Repositories | `rccghralekkiBackend` (API), `rccg-hra-frontend` (web), `churchos-mobile` (app) — to move to the company GitHub organisation, private |

## Roles under data protection law

| Party | Role | Basis |
| --- | --- | --- |
| Each church | **Controller** of its members', visitors' and givers' data | It decides why and how the data is used |
| Platform operator | **Processor** for each church | Processes data only on the church's instructions; needs a data processing agreement (DPA) with each church |
| Platform operator | **Controller** for its own platform data | Church admin accounts, subscription billing, platform revenue, the community forum |
| Third-party services | **Sub-processors** | Listed in item 8; each needs a DPO decision and a DPA on file |

## Data held (summary — full inventory in item 3)

| Category | Examples | Sensitivity |
| --- | --- | --- |
| Identity and contact | Names, phone numbers, emails, addresses | Personal |
| Demographic | Gender, date of birth, marital status, wedding anniversary, occupation | Personal |
| **Children's data** | Members and visitors under 18, with guardian details | **High — NDPA s.31** |
| Religious affiliation (implied by membership of a church) | Membership, attendance, groups | **Sensitive personal data — NDPA s.30** |
| Financial | Gifts (amount, date, giver), offerings, church ledger, last 4 digits of payout accounts | High |
| Communications | SMS, email and WhatsApp content and delivery status | Personal |
| Technical | IP addresses, device info, push tokens, audit log | Personal |
| Not collected | Card numbers (Paystack hosted checkout), BVN, NIN, health data | — |

## Hosting and services

| Component | Where | Notes |
| --- | --- | --- |
| API (Node.js) | cPanel host, Phusion Passenger | `cpanel-entry.js` |
| Database (PostgreSQL) | Same cPanel host, localhost only | Location of the host's data centre: *to confirm* |
| Web app | Same cPanel host, static files | `.htaccess` sets HTTPS, CSP, HSTS |
| Mobile app | Apple App Store and Google Play (Expo/EAS builds) | |
| Files and backups | Cloudflare R2, local folder outside the web root, Zoho WorkDrive (optional) | Backups AES-256-GCM encrypted |
| Payments | Paystack (Nigeria) | Hosted checkout; split payments to church subaccounts |
| Messaging | Sendchamp (Nigeria); Zoho (mail, WhatsApp, voice, Campaigns); Brevo, Resend, SMTP as email fallbacks | |
| Accounting | Built-in ledger; Zoho Books optional mirror | |
| Push notifications | Expo push service → Apple/Google | |
| Bot check | Cloudflare Turnstile | |

## Risk level and gates

High-risk processing: children's data, sensitive (religious) data, financial records and payments. **A DPIA is required before go-live** (item 4), and a penetration test before live giving (item 10).

| Gate | Evidence | Status |
| --- | --- | --- |
| G1 — project registered | This document | Awaiting approval |
| G2 — design approved | Items 2–7 | Ready for review |
| G3 — go-live | Items 8–17, change record, independent co-sign | Blocked on: DPIA, penetration test, exception approval, production restore test |

**Approved by (ISMS Manager):** ____________________ **Date:** __________
