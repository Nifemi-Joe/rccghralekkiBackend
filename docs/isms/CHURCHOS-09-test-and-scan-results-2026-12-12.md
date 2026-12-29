# CHURCHOS-09 — Test results and scan reports

**Evidence item 9 · Gate G3 · Date:** 12 December 2026 · **Environment:** test environment, PostgreSQL 16, synthetic data only (no real member data used)
**Raw output:** `evidence/CHURCHOS-09b-test-run-2026-12-12.txt` (tests), `evidence/CHURCHOS-09a-npm-audit-{api,web,mobile}-2026-12-12.json` (dependency scans)

## 1. Automated security checks — 0 failures

The 42 numbered checks and the forum suite are recorded line by line in the test-run file. The CORS, form-guard and audit-chain checks were run during the audit (58 checks in all, as reported in the audit) and are listed here by result.

| Area | Checks | Result | How |
| --- | --- | --- | --- |
| Sessions and tokens | 19 | 19 pass | Real HTTP calls to the running API; API on Africa/Lagos time and database on Europe/London on purpose, to prove expiry works across time zones |
| Guardian consent, uploads, spreadsheet parsing, retention | 16 | 16 pass | Service calls against Postgres |
| Provider payouts | 7 | 7 pass | Fake Paystack server returning timeouts, pending, success and refusal |
| Community forum | full suite | pass | Posting, replies, moderation, cross-church visibility |
| Production CORS, public form guard, bot check | — | pass | Own origin allowed, other origin refused, `*` ignored; rate limit on 4th submission; refusal without bot token |
| Audit hash chain | — | pass | An edited row and a deleted row are both detected |
| Restore test | — | pass | Item 13 |

### What the session checks prove

- Login returns a 15-minute access token; the refresh token is never in the response body on web, only in an HttpOnly, SameSite=Strict cookie scoped to `/api/v1/auth`.
- The refresh cookie rotates on every use.
- A role change, password change, logout or "sign out everywhere" ends sessions at once; a refused refresh follows.
- An idle session cannot refresh; tokens issued before this release (no session) are refused.
- Mobile gets its refresh token in the body (kept in the device's secure storage), with a 60-day absolute limit.

## 2. Browser checks (web app)

| Check | Result |
| --- | --- |
| Refresh cookie flags in the browser | HttpOnly, Secure (production), SameSite=Strict |
| Token in localStorage/sessionStorage | Refresh token: none. Access token only |
| Silent refresh on expiry | Exactly 1 refresh call, request retried |
| Content-Security-Policy | 0 violations on landing, sign-in, privacy notice and documentation pages |
| Signed-in devices card | Lists sessions, signs out one or all |

## 3. Build and type checks

| App | Result |
| --- | --- |
| API | `tsc` — 0 errors |
| Web | `vite build` and `tsc` — 0 errors |
| Mobile | `tsc --noEmit` — 0 errors |

## 4. Dependency scan (`npm audit`, 12 December 2026)

| App | Critical | High | Moderate | Before this release |
| --- | --- | --- | --- | --- |
| API | 0 | 0 | 6 | 1 critical, 10 high |
| Web | 0 | **3** | 3 | 1 critical, 10 high |
| Mobile | 0 | 0 | 8 | — |

**Remaining high findings (web app) — exception E4:**

| Package | Advisory | Exposure | Fix |
| --- | --- | --- | --- |
| react-router 6 | Open redirect via backslash in links; related routing issues | Links in our own pages only; no user-supplied redirect targets | Upgrade to React Router 7 (major) |
| zod 3 | Memory exhaustion validating oversized collections | Validates the user's own form input in their browser | Upgrade to Zod 4 (major) |
| xlsx | Prototype pollution; ReDoS | Parses a file the user chose, in their own browser | Replace with exceljs in the browser |

**Moderate findings to note:** `quill`/`react-quill` (cross-site scripting in the rich-text editor — staff-only editor; check whether any editor content is shown to the public before go-live); API `exceljs` → `archiver`/`zip-stream`/`uuid`/`glob` (used only to write exports, not to read untrusted input); mobile findings are build-time tooling (`@expo/fingerprint`, `minimatch`, `css-select`).

## 5. Secret scan

gitleaks runs on every push (full history) once the repositories are on GitHub. A local check of the delivered source archives found no `.env` file, private key or token; `.env.example` files hold variable names and placeholder values only.

## 6. Not yet done

- Penetration test (item 10).
- Signed-off Paystack test-mode run of giving, unit purchases and payouts.
- Tests run in CI against a database built from a committed schema baseline (item 14, finding F1).
