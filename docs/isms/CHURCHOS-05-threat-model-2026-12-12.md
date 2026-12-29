# CHURCHOS-05 — Threat model

**Evidence item 5 · Gate G2 · Date:** 12 December 2026 · **Method:** STRIDE against the components in item 2

**Assets:** members' and children's personal data; givers' data and church ledgers; church wallets (messaging units); the platform's Paystack balance and payouts; staff accounts; the audit log; backups and the encryption key.

**Threat actors:** opportunistic attackers and bots; a malicious or careless church staff member; a former staff member; a member of one church trying to see another church's data; an attacker who gains database or host access; a compromised third-party service.

| ID | STRIDE | Threat | Where | Controls | Status |
| --- | --- | --- | --- | --- | --- |
| T01 | Spoofing | Password guessing / credential stuffing | `/auth/login` | Lockout after 5 failures for 15 min; bcrypt cost 12; rate limits; same reply for unknown email and wrong password | Mitigated |
| T02 | Spoofing | Stolen password used without second factor | Sign-in | Two-step verification available | **Partly** — not compulsory for admins (open decision) |
| T03 | Spoofing | Stolen or leaked access token reused | Any API call | 15-minute access tokens; refresh token HttpOnly + SameSite=Strict; sessions revocable | Mitigated |
| T04 | Spoofing | Forged Paystack webhook marks a gift as paid | `/billing/webhook/paystack`, `/payments/webhook/paystack` | HMAC-SHA512 signature, timing-safe compare; payment re-verified with Paystack | Mitigated |
| T05 | Spoofing | Forged member QR card | Mobile check-in | HMAC-signed card payload | Mitigated |
| T06 | Tampering | SQL injection | All database queries | Parameterised queries; interpolation only from fixed allow-lists | Mitigated |
| T07 | Tampering | Changing ledger history to hide theft | Ledger | Entries immutable (trigger), corrections by reversal, SHA-256 chain, lock date | Mitigated |
| T08 | Tampering | Deleting or editing audit entries | Audit log | Append-only trigger; hash chain detects edits and deletions (tested) | Mitigated |
| T09 | Tampering | Malicious spreadsheet exploiting the parser | Bank statement / profile upload | `xlsx` replaced by `exceljs`; content type checked; `__proto__` headers ignored | Mitigated |
| T10 | Tampering | Stored XSS through posts, names or notes | Web app | React escaping; forum is plain text; CSP blocks inline and third-party scripts | Mitigated |
| T11 | Repudiation | Staff deny making a change or approval | All writes | Audit log with user, IP, device and values; maker-checker records both people | Mitigated |
| T12 | Information disclosure | One church reads another church's data | All church routes | Church ID taken from the server session, never from the request; every query scoped by church | Mitigated — verify in penetration test |
| T13 | Information disclosure | Staff role sees more than needed | API | Permission guard per module and action on every path; role read live from the database | Mitigated |
| T14 | Information disclosure | Personal data in logs | Log files | Secrets redacted; emails, phones and account numbers masked | Mitigated |
| T15 | Information disclosure | Member lookup by name/email on public self-update page used to enumerate members | `/member-self-update` | Rate limits + bot check; code sent to the member's own contact | Mitigated |
| T16 | Information disclosure | Backup files stolen | R2 / WorkDrive / local | AES-256-GCM; key held separately (PRC-1038) | Mitigated |
| T17 | Information disclosure | Database copied by someone with host access | Host | Host access by named accounts with MFA | **Partly** — DOB/phone not encrypted at rest (exception E1) |
| T18 | Information disclosure | Cross-site requests from other origins | API | CORS limited to own origins in production; cookies SameSite=Strict | Mitigated |
| T19 | Denial of service | Form or check-in flooding | Public endpoints | Rate limits per IP (higher limit for shared church Wi-Fi); Turnstile | Mitigated once keys set |
| T20 | Denial of service | Spreadsheet or regular-expression bombs | Uploads | Size limits; maintained parsers; dependency audit in CI | Mitigated |
| T21 | Denial of service | A third-party service fails or a subscription lapses | Messaging, storage | Provider health with automatic fallback; backups to several destinations | Mitigated |
| T22 | Elevation of privilege | A member account (mobile) calls staff APIs | API | Member role defaults to dashboard and events view only | Mitigated |
| T23 | Elevation of privilege | Demoted user keeps admin rights | Sessions | Role change ends all sessions at once (trigger) | Mitigated |
| T24 | Elevation of privilege | Approving one's own request | Approvals | Maker cannot approve their own request | Mitigated |
| T25 | Elevation of privilege | Malicious upload executed on the server | Uploads | Content-type allow-list by file signature; files never in the web root; ClamAV scan when configured | Mitigated (scan needs `CLAMAV_HOST`) |
| T26 | Financial | Provider payout sent twice after a timeout | Weekly transfer | Status query before any retry; reference saved before the call | Mitigated (tested) |
| T27 | Financial | Large fraudulent payout | Weekly transfer | Per-transfer and daily limits; pause switch; fixed recipient | **Partly** — no second approver (exception E3) |
| T28 | Financial | Fake gifts or unit purchases | Payments | Webhook signature + server-side verification before crediting | Mitigated |
| T29 | Supply chain | Vulnerable or malicious npm package | All apps | Lock files; `npm audit` and gitleaks in CI; licence allow-list | Mitigated (3 web-app advisories: exception E4) |
| T30 | Supply chain | Secret committed to Git | Repositories | gitleaks scans full history on every push | Mitigated once repos are on GitHub |

## Accepted or open threats

- T02 — decide whether two-step verification is compulsory for admin and finance roles.
- T17 — exception E1 (field encryption).
- T27 — exception E3 (second approver).
- T12 — to be tested specifically in the penetration test (item 10).
