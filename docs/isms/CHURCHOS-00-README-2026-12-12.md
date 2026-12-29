# ChurchOS — ISMS evidence pack

**Prepared:** 12 December 2026 · **Prepared by:** Nifemi Joseph (developer) · **For:** ISMS Manager and DPO, Global SJX Limited
**Follows:** Global SJX Secure Development Guide (POL-5086, PRC-1039, PRC-1038, PRC-1010, PRC-1040, POL-5087)
**System:** ChurchOS — church management platform (API, web app, iOS/Android app)

This folder is the evidence pack the guide asks every project to keep under `docs/isms/` and export to *ISMS › 06 Evidence › ChurchOS* on SharePoint. Each item is a separate file named `CHURCHOS-<item>-<name>-<date>`. No file contains a secret value; where a secret matters, the file says where it is held.

## Status of every evidence item

| # | Item | File | Status |
| --- | --- | --- | --- |
| 1 | Project registration | CHURCHOS-01-project-registration | Drafted — ISMS Manager to approve (G1) |
| 2 | Architecture diagram with trust boundaries | CHURCHOS-02-architecture | Complete |
| 3 | Data inventory and data flow (feeds the ROPA) | CHURCHOS-03-data-inventory-and-flows | Complete |
| 4 | DPIA input | CHURCHOS-04-dpia-input | Developer input complete — DPO to complete the DPIA |
| 5 | Threat model | CHURCHOS-05-threat-model | Complete |
| 6 | Role and permission matrix | CHURCHOS-06-role-permission-matrix | Complete (generated from code) |
| 7 | Security requirements checklist | CHURCHOS-07-security-requirements-checklist | Complete — 34 requirements scored |
| 8 | Dependency, licence and sub-processor list | CHURCHOS-08-dependencies-licences-subprocessors + evidence/08a–c CSVs | Complete — 3 licence decisions needed |
| 9 | Test results and scan reports | CHURCHOS-09-test-and-scan-results + evidence/09a–b | Complete for this release |
| 10 | Penetration test report and fix log | CHURCHOS-10-penetration-test-scope | **Not done** — scope ready for quotation |
| 11 | Hardening record | CHURCHOS-11-hardening-record | Partly filled — host settings to record from cPanel |
| 12 | Runbooks | CHURCHOS-12-runbooks | Complete (release/rollback, restore, key rotation, incident, pausing payments) |
| 13 | Restore test record | CHURCHOS-13-restore-test-record + evidence/13a–c | Done on the test environment — production test still required |
| 14 | Change records | CHURCHOS-14-change-record | CHG-CHURCHOS-2026-001 raised — awaiting approval |
| 15 | User and admin guides | CHURCHOS-15-user-and-admin-guides | Complete (links + admin security guide) |
| 16 | Handover pack | CHURCHOS-16-handover-pack | Complete — credentials referenced by Vault location only |
| 17 | Exceptions list | CHURCHOS-17-exceptions | 4 exceptions — CEO approval needed |
| — | Monthly report, December 2026 | CHURCHOS-MR-2026-12-monthly-report | Drafted — production figures to add |

Supporting files: `diagrams/` (architecture and data flow, source and images) and `evidence/` (licence lists, `npm audit` output, test-run output, restore output).

## Decisions needed from the ISMS Manager, DPO or MD

1. **G1 and G2 approval** for the project registration and design pack (items 1–7).
2. **DPO:** approve the privacy-notice wording; decide on each processor outside Nigeria (Cloudflare, Zoho, Expo, Brevo, Resend, Google Fonts, OpenStreetMap) and file their DPAs; complete the DPIA (item 4).
3. **MD/CEO:** approve the four exceptions in item 17, or direct the fixes.
4. **Commission a penetration test** (item 10) before live online giving.
5. **Independent review and G3 co-sign:** the developer is also the ISMS Manager, so the Risk Manager or MD/CEO must review this change and co-sign go-live (guide: independent sign-off).
6. **Licence decisions** for three packages (item 8): `jszip` (MIT or GPL-3.0 — choose MIT), `web-push` (MPL-2.0), `pako` (MIT and Zlib).

## What changed in this release, in one paragraph

The security hardening release (CHG-CHURCHOS-2026-001) brings ChurchOS in line with the guide: server-side sessions with short tokens and revocation, HttpOnly cookies, production CORS limits, a Content-Security-Policy, rate limits and a bot check on public forms, upload content checks and virus-scan hook, a tamper-evident audit log, masked logs, guardian consent for children, a fuller retention job, safe provider payouts with limits and a pause switch, a build-time secret and dependency scan, and a tested backup-restore procedure. Building the evidence pack also found and fixed four backup defects and a time-zone defect (see item 14).
