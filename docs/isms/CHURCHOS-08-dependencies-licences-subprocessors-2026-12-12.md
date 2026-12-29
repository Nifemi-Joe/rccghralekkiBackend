# CHURCHOS-08 — Dependencies, licences and sub-processors

**Evidence item 8 · Gate G3 · Date:** 12 December 2026
**Full package lists:** `evidence/CHURCHOS-08a-licences-api-2026-12-12.csv`, `08b-licences-web`, `08c-licences-mobile` (app, package, version, licence, direct/transitive), taken from the committed lock files.

## 1. Open-source packages

| App | Packages | MIT | Apache-2.0 | ISC | BSD | Other | No version (optional, not installed) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| API | 370 | 258 | 70 | 23 | 12 | 5 | 2 |
| Web | 318 | 266 | 18 | 21 | 5 | 2 | 6 |
| Mobile | 156 | 136 | 1 | 11 | 0 | 1 | 7 |

The "no version" rows are optional or peer dependencies named in a lock file but **not installed** (for example `pg-native`, `fsevents`, `aws-crt`, `vue`); they are not shipped, so no licence applies.

### Licences that need a recorded decision

| Package | App | Licence | Use | Proposed decision |
| --- | --- | --- | --- | --- |
| jszip | API (via exceljs) | MIT **or** GPL-3.0 | Reads/writes .xlsx | Use under **MIT** (dual-licensed; choose MIT). No copyleft obligation |
| web-push | API | MPL-2.0 | Browser push notifications | Allowed: file-level copyleft only; we do not modify it. Keep its licence notice |
| pako | API | MIT **and** Zlib | Compression | Allowed: both permissive. Keep notices |
| nodemailer | API | MIT-0 | Email | Allowed (no attribution needed) |
| (Unlicense or Apache-2.0) package | Mobile | Unlicense or Apache-2.0 | Transitive | Allowed — choose Apache-2.0 |

No GPL, AGPL or SSPL-only package is used. The CI workflow (`.github/workflows/security.yml`) fails the build if a package with a licence outside the allow-list (MIT, ISC, Apache-2.0, BSD-2/3-Clause, 0BSD, BlueOak, CC0, CC-BY-4.0, Unlicense, Python-2.0, MPL-2.0; variants such as MIT-0 and the dual licences above match) is added. The check was run against all three apps on 12 December 2026 and passed.

### Direct runtime dependencies (main ones)

| App | Package | Purpose |
| --- | --- | --- |
| API | express, helmet, cors, express-rate-limit | Web server and security headers |
| API | pg | PostgreSQL client |
| API | jsonwebtoken, bcryptjs | Tokens and password hashing |
| API | joi | Input validation |
| API | nodemailer 10 | Email |
| API | exceljs (replaced xlsx) | Spreadsheet import/export |
| API | @aws-sdk/client-s3 | Cloudflare R2 storage |
| API | node-cron, winston | Jobs and logging |
| API | web-push | Browser push |
| Web | react 18, react-router-dom 6, @tanstack/react-query | Interface |
| Web | three / @react-three/fiber | Marketing-site 3D scene |
| Web | zod, react-hook-form | Form validation |
| Web | xlsx (browser only) | Spreadsheet import in the browser — exception E4 |
| Mobile | expo 58, expo-router, expo-secure-store, expo-local-authentication, expo-camera, expo-notifications | App, secure storage, biometrics, QR scan, push |

## 2. Known vulnerabilities (from `npm audit`, item 9)

| App | Critical | High | Moderate | Notes |
| --- | --- | --- | --- | --- |
| API | 0 | 0 | 6 | Before the audit: 1 critical, 10 high |
| Web | 0 | 3 | 3 | Highs in react-router 6, zod 3, xlsx — exception E4 |
| Mobile | 0 | 0 | 8 | Build-time tooling |

## 3. Sub-processors (third-party services that receive personal data)

| Service | Provider | What it receives | Data location | Status of DPA | DPO decision needed? |
| --- | --- | --- | --- | --- | --- |
| Online payments | Paystack (Nigeria) | Giver name, email, amount; card data on Paystack's page only | Nigeria | *To file* + PCI-DSS AoC | No transfer; file DPA and AoC |
| SMS, WhatsApp, voice | Sendchamp (Nigeria) | Phone numbers, message text | Nigeria | *To file* | No transfer; file DPA |
| Email, WhatsApp, Campaigns, Books, WorkDrive | Zoho | Email/phone, message text, ledger mirror, encrypted backups | Set by `ZOHO_DC` (e.g. EU/US/IN) — *confirm* | *To file* | **Yes** — transfer outside Nigeria |
| Email fallback | Brevo | Email address, content | EU | *To file* | **Yes** |
| Email fallback | Resend | Email address, content | US | *To file* | **Yes** |
| Email fallback | SMTP host (cPanel mail) | Email address, content | Host location — *confirm* | Hosting contract | Depends on host |
| File and backup storage | Cloudflare R2 | Encrypted backups, uploaded files | Bucket location hint — *confirm* | Cloudflare DPA (online) | **Yes** |
| Bot check | Cloudflare Turnstile | Browser signals, IP | Global | Cloudflare DPA | **Yes** |
| Push notifications | Expo → Apple APNs / Google FCM | Device token, notification text | US | Expo terms/DPA | **Yes** |
| Web fonts | Google Fonts | Visitor IP address on page load | US | Google terms | **Yes** — or self-host fonts to remove |
| Map lookup | OpenStreetMap Nominatim | Church address typed in settings (not member data) | EU | Usage policy | Low risk; record only |
| Hosting | cPanel provider | Everything (server and database) | *Confirm provider and country* | Hosting contract | Depends on host |

**Not used:** no analytics, advertising, session-replay or AI services in the web or mobile app.

## 4. Where credentials for these services are held

All keys and passwords are in the API's server environment file on the host (never in Git) and are to be recorded in **Zoho Vault › ChurchOS** (item 16 lists every variable name). None appear in this pack.
