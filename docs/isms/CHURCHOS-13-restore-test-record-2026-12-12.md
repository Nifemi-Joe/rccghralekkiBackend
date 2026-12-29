# CHURCHOS-13 — Restore test record

**Evidence item 13 · ISO 27001 A.8.13 · Date of test:** 12 December 2026 · **Environment:** test environment (PostgreSQL 16, API on Africa/Lagos time), synthetic data only
**Performed by:** Nifemi Joseph (developer) · **Witnessed/reviewed by:** *to sign* (must not be the developer)
**Raw output:** `evidence/CHURCHOS-13a-restore-output-2026-12-12.txt`, `13b-restore-verification`, `13c-backup-run`

> **Result: PASS on the test environment.** A production restore test is still required (see section 6).

## 1. What was tested

The full path a real recovery would take: nightly backup job → encrypted files → empty database built from an exported schema → restore script → data compared with the source.

## 2. Steps and timings

| Step | Command / action | Result | Time |
| --- | --- | --- | --- |
| 1. Backup | Backup job (same code as the nightly run) | 8 church files (281 rows, 34,723 bytes) + 1 platform file (124 rows, 9,731 bytes); all *succeeded*; each file self-tested after encryption | 1.01 s |
| 2. Schema | `node db-tool.js schema` on the source, loaded into an empty database `church_restore` | Schema rebuilt | 0.35 s |
| 3. Restore | `TARGET_DATABASE_URL=… npm run backup:restore -- <platform> <7 church files>` | 250 rows in one transaction; every table matches its manifest; exit code 0 | ~0.27 s |
| 4. Verify | Comparison queries source vs restored (`13b`) | All PASS | — |

One church file (test church "Grace", ID 2222…) was **left out on purpose**: an earlier tamper test had deliberately unbalanced one of its ledger entries, and the restore correctly refused to load an unbalanced ledger. This shows the integrity check works.

Each backup file's SHA-256 checksum and the key fingerprint used (not the key) are recorded in `13a`.

## 3. Verification results

| Check | Result |
| --- | --- |
| Members — every field, including guardian consent | Identical to source (checksum match) |
| Users — every field except password | Identical |
| Forum threads and posts | Identical |
| Consent records | Identical |
| Giving payments | Identical |
| Platform audit rows (no church) | 24 of 24 restored |
| Users who must reset their password | 16 of 16 — **no password hashes are in backups** |
| Usable password hashes restored | 0 |
| Audit hash chain on the restored copy | 0 breaks |
| Ledger — unbalanced entries in the restored copy | 0 |
| Altered audit row detected in the backup | Yes — 1 row (church fd8a841c, seq 24), altered by an earlier tamper test; the restore flagged it as a possible incident |

**Recovery time (RTO) for the test data:** under 2 seconds of processing; a real recovery is dominated by getting the files, the key and a new database — estimate **under 2 hours** for a production restore (to be confirmed by the production test).
**Recovery point (RPO):** up to 24 hours (nightly backups; `BACKUP_CRON`). A manual backup can be run before any risky change.

## 4. Defects found by this test — all fixed before this record

| # | Defect | Impact before the fix | Fix |
| --- | --- | --- | --- |
| D1 | `backup_runs.external_id` was 120 characters; a church's storage path is ~127 | Church backups were stored but the run was marked **failed** | Column widened to 500 (migration 008) |
| D2 | Churches that had not finished setup were skipped | Their data was in no backup | Every church that is not deleted is backed up |
| D3 | Dates and timestamps were written through the JavaScript clock | Dates of birth could restore **one day early** in a UTC+1 zone; timestamps lost microseconds | Dates and times exported as exact database text (`backupSelectList`) |
| D4 | Platform rows with no church (platform audit entries) were in no backup | Those rows could not be restored | Added to the platform backup |
| D5 | No restore tool existed | Recovery would have been manual | `npm run backup:restore` (multi-file, one transaction, foreign-key order, refuses the live database and existing churches) |
| D6 | Session expiry compared database times in the API's time zone | With different API and database time zones, sessions could expire early or late | Expiry compared inside the database; API adopts the database time zone at start-up |

**Consequence for existing backups:** backups made **before** this release may hold shifted dates of birth and timestamps (D3) and miss unfinished churches (D2). Take a fresh full backup straight after deploying this release and keep it as the new baseline.

## 5. Known limits of a restore

- Everyone sets a new password after a restore (by design: secrets are never in backups).
- Two-step verification must be set up again; mobile devices re-register for push notifications.
- Integration keys saved in Settings are encrypted with `DATA_ENCRYPTION_KEY`; the same key is needed (Zoho Vault).
- The schema must come from an exported baseline — the migrations alone cannot rebuild the production schema (item 14, finding F1).

## 6. Still required

| Action | Owner | Due |
| --- | --- | --- |
| Restore the latest **production** backup into a separate database on staging, following Runbook 2, and record it here | ISMS Manager + developer | Before G3 |
| Repeat the restore test every quarter | ISMS Manager | Quarterly |

**Reviewed by:** ____________________ **Date:** __________
