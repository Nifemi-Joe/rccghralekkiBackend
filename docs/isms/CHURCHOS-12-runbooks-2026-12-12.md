# CHURCHOS-12 — Runbooks

**Evidence item 12 · Gate G3 · Date:** 12 December 2026
Runbooks: (1) release and rollback, (2) restore from backup, (3) key rotation, (4) security incident, (5) pausing payments. All commands run from the API folder on the host unless stated. No secret values appear here; they are in Zoho Vault › ChurchOS.

---

## Runbook 1 — Release and rollback

**Before release**

1. Change record approved (item 14 template); independent review done; G3 co-sign if the change touches payments, security or personal data.
2. CI green on `main`: build, gitleaks, `npm audit` (no critical), licence check.
3. Take a full manual backup: `npm run backup:all` (platform + every church; exits 1 if any failed). Check Platform console → Backups shows every run *succeeded*.
4. Export the schema: `node db-tool.js schema schema-before-<date>.sql`.
5. Keep the current build: copy `dist/` to `dist-previous/` and the web app folder to `public_html-previous/`.

**Release**

6. API: upload the new code (no `.env`), `npm install --omit=dev`, `npm run build`, then restart the Node.js app in cPanel (*Setup Node.js App → Restart*). Migrations run at start-up (`RUN_MIGRATIONS` not `false`); watch the log for "Migration … completed".
7. Web: upload the new `dist/` contents to `public_html`, keeping `.htaccess`.
8. Mobile: publish the matching EAS build / update **at the same time** as the API when the change affects sign-in.

**Check (smoke test, 10 minutes)**

9. `GET /health` on the API returns OK; sign in on web and mobile; open members, events, giving; run a test check-in; send one test SMS to a staff phone; open Privacy → Retention runs.
10. Logs show no repeated errors for 15 minutes.

**Rollback** (if the smoke test fails)

11. Put back `dist-previous/` and `public_html-previous/`, restart the app.
12. Migrations only add tables and columns, so the old code runs against the newer schema. If a migration must be undone, restore the backup from step 3 into a new database (Runbook 2) and switch `DATABASE_URL` — **CEO decision**, because data entered since the backup would be lost.
13. Record the rollback in the change record and, if users were affected, raise an incident (Runbook 4).

---

## Runbook 2 — Restore from backup

**When:** database lost or corrupted, host lost, or the quarterly restore test.
**Who:** ISMS Manager or a named deputy, with the data encryption key from Zoho Vault.
**Tested:** 12 December 2026 on the test environment (item 13).

1. **Get the backup files.** From the R2 bucket, the WorkDrive folder or the local backup folder (Platform console → Backups lists each run with its file name, checksum and key fingerprint). You need the **platform** file and **every church** file from the same run (`.enc` files).
2. **Prepare an empty database** (never the live one). Create a new PostgreSQL database on the target host.
3. **Load the schema.** Use the latest committed schema baseline: `DATABASE_URL=<new db> node db-tool.js load schema.sql`, then run the migrations: `DATABASE_URL=<new db> npm run migrate`.
4. **Set the key.** `DATA_ENCRYPTION_KEY` in the environment must be the key that was active when the backup was made (from Zoho Vault, with its date).
5. **Dry run:** `TARGET_DATABASE_URL=<new db> npm run backup:restore -- platform-….enc church-….enc … --dry-run`
6. **Restore:** the same command without `--dry-run`. All files go in **one** transaction; if anything fails nothing is written.
7. **Read the output.** It must end with every table matching the manifest and exit code 0. It also reports any audit-log rows that were altered before the backup was taken — report those to the ISMS Manager as a possible incident.
8. **Verify:** `SELECT * FROM verify_audit_chain();` returns no breaks; ledger check returns no unbalanced entries; spot-check five members against a recent export.
9. **Switch over:** set `DATABASE_URL` to the restored database, restart the API.
10. **Tell users:** everyone must reset their password (backups never hold password hashes, two-step secrets or tokens). Users cannot sign in with their old password; they use **Forgot password** (email code) to set a new one. Mobile devices re-register for push notifications on next sign-in.
11. **Record:** restore date, backup run used, duration (RTO), data lost since the backup (RPO), result — in a new restore test record (item 13 format).

**Decrypt a single file to inspect it:** `npm run backup:decrypt -- <file.enc>`.

---

## Runbook 3 — Key and secret rotation

**When:** yearly, when a person with access leaves, or at once on any suspected leak.

| Secret (variable name) | How to rotate | Effect on users |
| --- | --- | --- |
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | Generate 64 random bytes each; update `.env`; restart | Everyone signs in again |
| `DATA_ENCRYPTION_KEY` | **Do not replace blindly**: integration secrets and backups use it. Keep the old key in Vault (dated) to read old backups; re-enter integration keys in Settings after rotation; take a fresh backup | Integrations need re-saving |
| `MEMBER_CARD_SECRET` (falls back to a value derived from `JWT_SECRET` if unset) | New random value; restart | QR cards already shown are no longer accepted; members open their card again in the app |
| `UNSUBSCRIBE_SECRET` | New random value | Old unsubscribe links stop working — rotate only on a leak |
| `PAYSTACK_SECRET_KEY` | Paystack dashboard → Settings → API keys → regenerate; update `.env`; check webhook still verifies | Brief payment interruption |
| `SENDCHAMP_API_KEY`, Zoho tokens, `BREVO_API_KEY`, `RESEND_API_KEY`, SMTP password | Regenerate in each dashboard; update `.env`; send a test message | None |
| `STORAGE_S3_ACCESS_KEY_ID` / `…SECRET_ACCESS_KEY` | Cloudflare → R2 → API tokens → create new, then delete old | None |
| `TURNSTILE_SECRET_KEY` | Cloudflare → Turnstile → rotate | None |
| `VAPID_PRIVATE_KEY` | New key pair | Browsers re-subscribe for push |
| `EXPO_ACCESS_TOKEN` | expo.dev → access tokens | None |
| Database password | cPanel → PostgreSQL → change; update `DATABASE_URL` | Restart |

After any rotation: update Zoho Vault (with date), restart, smoke test (Runbook 1 step 9), note it in the change log.

---

## Runbook 4 — Security incident

**Report at once** to the ISMS Manager/DPO. A personal data breach must be reported to the NDPC **within 72 hours** of becoming aware (NDPA s.40) and to affected people without delay where the risk is high. Each affected church (as controller) must be told at once so it can meet its own duty.

1. **Contain.** Choose what fits:
   - A user account: Administration → Users → deactivate (ends all their sessions at once).
   - Everyone: rotate `JWT_SECRET` and `JWT_REFRESH_SECRET` (all sessions end).
   - Payments: Runbook 5.
   - A leaked key: Runbook 3 for that key.
   - Site under attack: Cloudflare "Under attack" mode; tighten rate limits.
2. **Preserve evidence.** Copy the API log files and export the audit log for the period; run `SELECT * FROM verify_audit_chain();` and save the output. Do not delete or edit anything.
3. **Assess.** What data, which churches, how many people, children involved?, financial impact? Use the audit log (who, what, when, from which IP).
4. **Notify.** DPO decides on NDPC notification (72 hours) and on telling individuals; MD/CEO informed; churches informed.
5. **Fix and recover.** Patch, test, release (Runbook 1); restore if needed (Runbook 2).
6. **Review.** Incident record with timeline, root cause, actions; update the risk register and this runbook.

---

## Runbook 5 — Pausing payments

| What to stop | How | Effect |
| --- | --- | --- |
| Outgoing provider payouts | Platform console → **Outgoing transfers → Pause all transfers** (sets `payouts_paused`; give a reason) | Weekly transfer does nothing until resumed; owed amounts keep accumulating |
| Automatic settlement only | Set `PROVIDER_AUTO_SETTLE=false`, restart | Payouts run only when started by hand |
| All Paystack activity | Paystack dashboard → disable API keys, or rotate the secret key | Online giving and unit purchases fail; manual offerings still work |
| One church's online giving | Remove or deactivate that church's payout account (Paystack subaccount) | That church's giving page stops taking payments |

**Resume:** confirm the cause is fixed; check Paystack transfer history matches the ChurchOS payout batches (any batch still *processing* is re-checked with Paystack automatically before anything is re-sent); then switch payouts back on and watch the next run.
