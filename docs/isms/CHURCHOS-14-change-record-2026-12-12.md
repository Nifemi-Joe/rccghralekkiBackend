# CHURCHOS-14 — Change record

**Evidence item 14 · Procedure PRC-1010 (change management)**

## CHG-CHURCHOS-2026-001 — Security hardening release

| Field | Entry |
| --- | --- |
| Change ID | CHG-CHURCHOS-2026-001 |
| Raised | 12 December 2026 by Nifemi Joseph (developer) |
| Type | Normal change — **security, personal data and payments** (needs independent review and co-sign) |
| Systems | API, web app, mobile app, database (migration 008) |
| Reason | Bring ChurchOS in line with the Global SJX Secure Development Guide (audit: item 7) |
| Risk | Medium. Everyone must sign in again; the mobile app must be updated with the API; the database gets new tables, columns and triggers |
| Rollback | Runbook 1 (previous build kept; migration 008 only adds objects) |
| Tested | Item 9 (automated checks, browser checks, builds) and item 13 (restore test) |

### What changes

**Accounts and sessions** — server-side sessions (new `user_sessions` table); access tokens 15 min; web refresh token in an HttpOnly SameSite=Strict cookie; idle/absolute limits; sessions end on password, role, status, email or church change (trigger on `users`); "sign out everywhere" and signed-in devices list; minimum password 10 characters everywhere.

**Web protection** — production CORS limited to own origins; Content-Security-Policy and Permissions-Policy on the web app; rate limits and Cloudflare Turnstile on 14 public form endpoints.

**Files and parsing** — upload content checks and ClamAV hook; `xlsx` replaced with `exceljs` on the server; strict CSV parser; dependency overrides; nodemailer 10.

**Data protection** — guardian name and consent for under-18 members and first timers; privacy notice names controller and DPO; short notice on public forms; retention job extended and every run logged (`retention_runs`); personal identifiers masked in logs.

**Integrity** — audit log hash chain per church (`verify_audit_chain()`).

**Payments** — provider payouts: reference saved first, status check before retry, per-transfer and daily limits, pause switch (`platform_flags`).

**Backups and recovery** — backups now include every non-deleted church and platform rows with no church; dates and times stored exactly; `backup_runs.external_id` widened; new `npm run backup:restore` and `npm run backup:all`; new `node db-tool.js schema` export.

**Time handling** — session expiry compared in the database; API adopts the database time zone at start-up.

**Build** — GitHub Actions workflow in all three repositories: gitleaks, `npm audit` (fails on critical), licence allow-list.

**Other (same release)** — documentation page, community forum (migration 007), help FAQs, sidebar highlight fix.

### Deployment steps

1. Backup and schema export (Runbook 1, steps 3–5).
2. API: `npm install` (dependencies changed), `npm run build`, restart — migrations 007 and 008 run automatically.
3. Add the new settings to the API environment: `SESSION_*`, `MOBILE_SESSION_*`, `ACCESS_TOKEN_TTL`, `COOKIE_SAMESITE`, `COOKIE_DOMAIN`, `TURNSTILE_SECRET_KEY`, `CLAMAV_HOST`/`CLAMAV_PORT`, `PROVIDER_TRANSFER_MAX`, `PROVIDER_TRANSFER_DAILY_MAX`, correct `ALLOWED_ORIGINS` and `FRONTEND_URL` (names only; values in Zoho Vault).
4. Web: build with `VITE_TURNSTILE_SITE_KEY`, upload with `.htaccess`.
5. Mobile: publish the new build at the same time.
6. Smoke test (Runbook 1 step 9); confirm sign-in on web and mobile and silent refresh.
7. **Take a fresh full backup** (`npm run backup:all`) and keep it as the new baseline (item 13 §4).
8. Export the production schema and commit it: `node db-tool.js schema docs/isms/schema-baseline-<date>.sql` (finding F1).
9. Tell users they will need to sign in once more.

### Findings raised while preparing this release

| ID | Finding | Action | Status |
| --- | --- | --- | --- |
| F1 | The production schema cannot be rebuilt from the migrations: `001_initial_schema.sql` is not run by `migrate.ts`, and some tables used by the code are in no migration | Export the production schema after deployment and commit it as the baseline; build test databases from it | Open — after deploy |
| F2 | Backup defects D1–D4 (item 13) | Fixed in this release | Closed |
| F3 | Time-zone defect in session expiry (D6) | Fixed in this release | Closed |
| F4 | Older backups may hold shifted dates | Fresh baseline backup after deploy | Open — after deploy |
| F5 | Public QR check-in page shows hard-coded sample event data | Load the real event before go-live | Open |
| F6 | Password-reset and sign-up codes held in server memory | Move to the database | Open |
| F7 | Older SMS/WhatsApp provider code (Termii, Twilio) is still in the code base | Confirm it is switched off in production (no keys set) and remove it; if either is used, add it to the sub-processor list (item 8) | Open |

### Approvals

| Role | Name | Decision | Date |
| --- | --- | --- | --- |
| Developer (requester) | Nifemi Joseph | Submitted | 12 Dec 2026 |
| Independent code reviewer (not the developer) | | | |
| ISMS Manager | | | |
| Risk Manager or MD/CEO — **co-sign required** (developer is also ISMS Manager) | | | |

### Post-implementation review

| Item | Result |
| --- | --- |
| Deployed on | |
| Smoke test | |
| Issues | |
| Baseline backup taken | |
| Schema baseline committed | |
| Closed by / date | |

---

## Template for future changes

| Field | Entry |
| --- | --- |
| Change ID | CHG-CHURCHOS-YYYY-NNN |
| Raised by / date | |
| Type | Standard / Normal / Emergency; tick if security, payments or personal data |
| Description | |
| Reason | |
| Risk and impact | |
| Test evidence | |
| Rollback plan | |
| Reviewer (not the author) | |
| Approver(s) | |
| Deployed / PIR | |
