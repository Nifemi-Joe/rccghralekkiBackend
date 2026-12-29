# CHURCHOS-17 — Exceptions list

**Evidence item 17 · Date:** 12 December 2026 · **For:** the Exception Register. Each entry needs approval by the Managing Partner/CEO; without approval it counts as a nonconformity.

| ID | Requirement not met | Reason | Risk | Controls in place meanwhile | Fix and target date | Owner |
| --- | --- | --- | --- | --- | --- | --- |
| E1 | Encrypt sensitive personal data at rest (guide: encryption; ISO 27001 A.8.24) — **dates of birth and phone numbers are stored in plain text** | Birthday reminders, age checks (children's consent) and member search query these columns directly; field encryption needs a searchable blind index first | Medium: exposure if the database itself is copied | Database reachable only from the server (localhost); TLS in transit; backups AES-256-GCM; access by role with audit trail; masked in logs | Encrypt with AES-256-GCM plus HMAC blind index for search and month/day for birthdays — **31 March 2027** | Developer |
| E2 | Use the approved card partner (guide names **Wibmo**) | ChurchOS was built on Paystack hosted checkout before the guide named Wibmo | Low: card data never reaches ChurchOS | Paystack hosted checkout; Paystack is PCI-DSS Level 1; webhooks signature-checked; payments re-verified | **Permanent**: add Paystack to the guide's approved partners at the next review; file Paystack's PCI-DSS Attestation of Compliance | ISMS Manager |
| E3 | Maker-checker (second approver) on payouts | Weekly automatic transfer to the messaging provider has no second approver; only one platform administrator exists today | Medium: a wrong or fraudulent payout | One fixed recipient set in server settings (not editable in the app); per-transfer and daily limits; pause switch; status check before any retry; every run logged | Payout batches held for approval by a second platform admin — **28 February 2027** (needs a second named platform admin) | Developer + MD |
| E4 | No high-severity dependency advisories at release | 3 high advisories in the web app: React Router 6 (redirect handling), Zod 3 (memory use), xlsx (prototype pollution, ReDoS). Fixes need major-version upgrades and replacing the browser spreadsheet import | Low: all three run only in the user's own browser on pages and files they chose; no server exposure | CI blocks any new critical advisory; server no longer uses xlsx; CSP limits script sources | Upgrade to React Router 7 and Zod 4; replace browser xlsx with exceljs — **28 February 2027** | Developer |

## Approval

| ID | Decision (approve / reject / approve with conditions) | Conditions | Review date | Managing Partner/CEO signature | Date |
| --- | --- | --- | --- | --- | --- |
| E1 | | | | | |
| E2 | | | | | |
| E3 | | | | | |
| E4 | | | | | |

Exceptions are reviewed monthly in the ISMS report and closed when the fix is released and evidenced.
