# ChurchOS — ISMS monthly report, December 2026

**Period:** 1–12 December 2026 (to be completed at month end) · **Prepared by:** Nifemi Joseph (developer) · **For:** ISMS Manager, Management review
Fields marked *[to fill]* need production figures that only the live system or host can give.

## 1. Headline

ChurchOS was audited against the Global SJX Secure Development Guide this month. A security hardening release (CHG-CHURCHOS-2026-001) closes 9 gaps; 6 requirements were already met; 8 are partly met; 4 exceptions are raised for approval; 4 items are open before go-live. The full evidence pack (items 1–17) is in `docs/isms/` and on SharePoint (ISMS › 06 Evidence › ChurchOS). **Go-live (G3) is not yet approved.**

## 2. Gate status

| Gate | Status | Blocking items |
| --- | --- | --- |
| G1 Registration | Submitted | ISMS Manager approval |
| G2 Design | Pack ready (items 2–7) | ISMS Manager approval; DPO DPIA |
| G3 Go-live | Not ready | DPIA, penetration test, exception approvals, production restore test, host hardening record, independent review and co-sign |

## 3. Security metrics

| Metric | This month | Target |
| --- | --- | --- |
| Critical/high dependency advisories (API / web / mobile) | 0 / 3 / 0 (was 11 / 11 / –) | 0 critical; high under exception |
| Automated security checks passing | 58 of 58 | 100% |
| Secrets found in code | 0 (gitleaks in CI once on GitHub) | 0 |
| Security incidents | *[to fill]* | — |
| Personal data breaches reported to NDPC | *[to fill]* | — |
| Failed sign-in lockouts | *[to fill — audit log]* | Watch |
| Audit-log chain breaks (`verify_audit_chain()`) | *[to fill — production]* | 0 |
| Accounts deactivated for leavers within 1 day | *[to fill]* | 100% |
| Privileged-role access review done | Not yet (first due March 2027) | Every 3 months |

## 4. Data protection metrics

| Metric | This month | Target |
| --- | --- | --- |
| Data subject requests received / closed / overdue | *[to fill — Privacy & data protection → Data requests]* | 0 overdue (30 days) |
| Under-18 records without guardian consent | 0 possible for new/edited records (enforced) — older records *[to fill]* | 0 |
| Retention job runs logged | *[to fill — Retention runs]* | Nightly |
| Churches with DPO contact and retention set | *[to fill]* | All |
| Processors with DPA on file | *[to fill]* (11 listed in item 8) | All |

## 5. Backup and resilience

| Metric | This month | Target |
| --- | --- | --- |
| Nightly backups succeeded / partial / failed | *[to fill — Platform console → Backups]* | 100% succeeded |
| Restore test | Passed on test environment 12 Dec (item 13); production test outstanding | Quarterly, production |
| Defects found by the restore test | 4 backup defects + 1 time-zone defect, all fixed | — |
| Uptime | *[to fill — monitoring not yet set up]* | 99.5% |

## 6. Payments

| Metric | This month | Target |
| --- | --- | --- |
| Online gifts / failed / unreconciled after 24 h | *[to fill]* | 0 unreconciled |
| Ledger posting issues open | *[to fill — ledger posting-issues queue]* | 0 |
| Provider payouts: batches / amount / paused | *[to fill]* | — |
| Ledger unbalanced entries | *[to fill — production]* (0 in restore test) | 0 |

## 7. Changes

| Change | Status |
| --- | --- |
| CHG-CHURCHOS-2026-001 Security hardening release | Awaiting independent review and co-sign |

## 8. Exceptions (item 17)

| ID | Item | Target | Status |
| --- | --- | --- | --- |
| E1 | DOB and phone not encrypted at rest | 31 Mar 2027 | Awaiting CEO approval |
| E2 | Paystack instead of Wibmo | Permanent (guide update) | Awaiting CEO approval |
| E3 | No second approver on provider payouts | 28 Feb 2027 | Awaiting CEO approval |
| E4 | 3 high advisories in web app | 28 Feb 2027 | Awaiting CEO approval |

## 9. Open findings and actions

| # | Action | Owner | Due |
| --- | --- | --- | --- |
| 1 | Approve G1/G2; record decisions | ISMS Manager | Dec 2026 |
| 2 | DPO: processor decisions and DPAs; approve privacy notice; complete DPIA | DPO | Jan 2027 |
| 3 | Approve or reject exceptions E1–E4 | MD/CEO | Dec 2026 |
| 4 | Commission penetration test; Paystack test-mode sign-off | ISMS Manager | Before live giving |
| 5 | Deploy release; fresh baseline backup; commit schema baseline (F1, F4) | Developer | On deploy |
| 6 | Production restore test (Runbook 2) | ISMS Manager + developer | Before G3 |
| 7 | Host hardening record; Paystack IP restriction; Turnstile and ClamAV set up; monitoring alerts | Host admin / developer | Before G3 |
| 8 | Repositories to company GitHub; CI running | Developer | Dec 2026 |
| 9 | Fix public check-in mock data (F5); move codes to database (F6); remove legacy providers (F7) | Developer | Jan 2027 |
| 10 | Decide on compulsory two-step verification for admin/finance roles | ISMS Manager | Jan 2027 |
| 11 | Name a second platform administrator (needed for E3 and segregation of duties) | MD/CEO | Jan 2027 |

## 10. Independence note

The developer of ChurchOS is also the ISMS Manager. Under the guide's independent sign-off rule, this report and the G3 decision must be reviewed and co-signed by the Risk Manager or MD/CEO.

**Reviewed by:** ____________________ **Date:** __________
