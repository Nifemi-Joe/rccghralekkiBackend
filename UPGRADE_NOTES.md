# Platform upgrade — deployment notes

## 1. Deploy
- `npm install && npm run build`, then start with `npm start` (now runs `dist/index.js`).
  **Previously `npm start` ran `dist/server.js`, so cron jobs (scheduled SMS/email, etc.) never started in production.**
- The database migration (`src/database/migrations/004_platform_upgrade.ts`) runs automatically on boot.
  It only uses `CREATE … IF NOT EXISTS` / `ADD COLUMN IF NOT EXISTS`, so it is safe on the live Neon DB.
  Disable with `RUN_MIGRATIONS=false`; run manually with `npm run migrate`.
- Back up the database before the first deploy anyway.

## 2. Environment variables (new / changed)
| Variable | Required | Purpose |
|---|---|---|
| `JWT_SECRET`, `JWT_REFRESH_SECRET` | **yes (≥32 random chars)** | The server now refuses to start in production with missing/weak secrets (the old `SecretKey123!` fallback is gone). |
| `ALLOWED_ORIGINS` | strongly recommended | Comma-separated frontend URLs for CORS, e.g. `https://app.yourchurch.org`. If unset, CORS stays open and a warning is logged. |
| `FRONTEND_URL` | yes | Used for the Paystack return URL (`/wallet?reference=…`). |
| `PLATFORM_ADMIN_EMAILS` | yes | Your email(s). Only these users see **Platform Billing** (pricing, markup, settlements). |
| `BREVO_API_KEY` | recommended | Email via Brevo's HTTP API (free plan: 300 emails/day). Falls back to `RESEND_API_KEY`, then SMTP. |
| `EMAIL_FROM_ADDRESS`, `EMAIL_FROM_NAME` | with Brevo | A sender verified in Brevo. |
| `PAYSTACK_SECRET_KEY`, `PAYSTACK_PUBLIC_KEY` | yes | Unit purchases. |
| `PROVIDER_TRANSFER_RECIPIENT_CODE` | optional | Paystack transfer recipient for the provider's wallet-funding bank account → enables "Pay via Paystack transfer". |
| `PROVIDER_AUTO_SETTLE=true`, `PROVIDER_TRANSFER_MIN` | optional | Weekly automatic settlement to the provider (Mondays 09:00 UTC). |
| `LOGIN_MAX_ATTEMPTS` (5), `LOGIN_LOCK_MINUTES` (15) | optional | Account lockout. |
| `ALLOW_PLATFORM_FLOAT_SENDING` | leave unset | Churches can no longer send on your Termii balance for free; they need purchased units. |
| `DISABLE_CRON=true` | optional | For a second web instance that shouldn't run jobs (jobs also take DB locks). |

## 3. Paystack
Set the webhook URL in the Paystack dashboard to
`https://<your-api>/api/v1/billing/webhook/paystack`. Payments are also verified when the
user returns to `/wallet`, and a job re-checks pending payments every 15 minutes, so credits are applied exactly once.

## 4. After deploy
1. Sign in with a `PLATFORM_ADMIN_EMAILS` account → **Administration → Platform Billing → Pricing & markup**: set Termii's cost per SMS page and your markup.
2. **Administration → Access Control**: adjust role defaults; grant departments (e.g. Ushering → Attendance).
3. **Approvals → Policies**: maker-checker defaults are on for finance entries, deletions, refunds and erasure.
4. **Celebrations → Automation & templates**: turn on greetings and choose channels.
5. Mark workers: members in groups whose *type* contains "Department", "Unit" or "Worker(s)/Workforce" are counted as workers automatically, or set `members.is_worker`.

---

# Upgrade 3: your own books, payments with your cut, and no single point of failure

Migration `005_ledger_payments_resilience` runs on boot like 004. It only adds tables and columns.
New variables are in `.env.example`. The most important ones: `DATA_ENCRYPTION_KEY`, `STORAGE_S3_*`, `PLATFORM_ADMIN_EMAILS`, `FRONTEND_URL`, `API_PUBLIC_URL`.

## 1. How you take a cut of every payment

There is one Paystack account: yours. Every payment on the portal goes through it, but there are three kinds of money, and each is handled differently.

| Payment | Where the money goes | Your cut | Why this way |
|---|---|---|---|
| **Messaging units** (SMS, WhatsApp, voice, email) | 100% into your Paystack balance | Markup on the provider's cost (Platform → Messaging units) | You resell. You pay Sendchamp from your balance, manually or with `PROVIDER_AUTO_SETTLE`, and keep the margin. |
| **Online giving** (tithes, offerings, donations) | Split by Paystack at payment time: your commission to you, the rest straight to the church's bank (T+1) | Commission % + flat fee, with a cap (Platform → Fees & plans) | You never hold church money. Holding it would make you a payment service provider in CBN's eyes and create trust and reconciliation problems. Paystack *subaccounts* do the split for you. |
| **Subscriptions** (Growth, Network plans) | 100% into your Paystack balance | The whole price | It's your software fee. |

Every naira you earn is recorded in `platform_revenue` and shown on **Platform → Revenue** by stream, by month and by church.

**Paying Sendchamp:** Paystack can't "bill" Sendchamp directly. Sendchamp is funded by a bank transfer to your Sendchamp wallet's funding account. Create that account once as a Paystack transfer recipient, set `PROVIDER_TRANSFER_RECIPIENT_CODE`, and the app can transfer what you owe from your Paystack balance (button, or weekly with `PROVIDER_AUTO_SETTLE=true`). Zoho CPaaS credits are bought by card in the Zoho console, so mark those settlements as paid manually.

**Paystack webhook:** keep a single URL, `https://<api>/api/v1/billing/webhook/paystack`. It routes unit purchases, gifts (`GIVE-` references) and subscriptions (`SUB-`) by itself. A job also re-checks unconfirmed payments every 15 minutes.

## 2. If you don't renew a subscription

| Service | What happens automatically | What you do |
|---|---|---|
| Zoho CPaaS email | Brevo → Resend → SMTP take over | Keep `BREVO_API_KEY` set |
| Zoho CPaaS WhatsApp / voice | Sendchamp takes over | Keep `SENDCHAMP_API_KEY` set; map templates in `SENDCHAMP_WHATSAPP_TEMPLATE_MAP` |
| Zoho Campaigns | Built-in bulk sender with a signed one-click unsubscribe link | Watch Brevo's daily limit |
| Zoho Books | Nothing breaks: **Financials → Accounting** is the book of record | Before expiry, run Accounting → Settings → **Import from Zoho Books** |
| Zoho WorkDrive | Backups and documents go to S3/R2 and/or server disk | Set `STORAGE_S3_*` before expiry |
| Sendchamp | Alert to you (SMS has no second provider) | Top up, or add a second SMS provider later |

How it decides: a 401/402/403, "subscription/plan expired", "insufficient balance" or a revoked key suspends that provider for 6 hours, moves traffic to its fallback and emails you. Five ordinary errors in a row pause it for 15 minutes. On **Platform → Providers** you can:
- record renewal dates, which send reminders 30/14/7/3/1 days before;
- switch a provider to **Disabled** if you're not renewing;
- press **Re-check** after you've paid.

## 3. Built-in accounting (replaces Zoho Books)

- **Double entry.** Offerings, tithes, donations and online gifts post automatically. Approved expenses post too, every 10 minutes and before every report.
- **Edits and deletes.** An edited record is reversed and posted again; a deleted or rejected one is reversed.
- **Funds.** General, Building, Missions and so on, with restricted funds supported.
- **Reports.** Opening balances, manual journals (maker-checker), a lock date, and trial balance, income statement, balance sheet and general ledger, all with CSV export.
- **Tamper evidence.**
  - Posted lines can't be edited or deleted; the database refuses.
  - Every entry carries a SHA-256 hash chained to the previous one. Use **Settings → Run check** to verify.
- **Zoho Books becomes optional.** The existing Books sync still works as a mirror if you keep it.

## 4. Backups

- **Every night at 01:10:**
  - a platform backup plus one backup per church;
  - encrypted (AES-256-GCM), test-restored, then written to every available destination: S3/R2, server disk and Zoho WorkDrive.
- **Retention:** 35 days by default, always keeping the newest 7.
- **Downloads:** platform admins can download any backup from **Platform → Backups**.
- **Restoring:** `npm run backup:decrypt -- file.enc out.json`.
- **Keep `DATA_ENCRYPTION_KEY` offline.** Without it no backup can be restored.
- Your Postgres host's point-in-time recovery is the third copy (the 3-2-1 rule).

## 5. Data protection notes

- **Giving page.** It collects only what a receipt needs (email, optional name and phone). Gifts can be anonymous.
- **Card details.** They never touch the platform; Paystack is PCI-DSS certified.
- **Payout accounts.** We store only the last 4 digits. Changing the account goes through maker-checker.
- **Erasure.** A member erasure request also anonymises their online-giving records. The amounts stay, because accounting records are a legal obligation.
- **Bulk email.** Every bulk email from the built-in sender has a signed unsubscribe link, which works for non-members too (`email_suppressions`).
- **Logs.** HTTP client errors are scrubbed, so API keys and Authorization headers never reach the logs. Before this upgrade, any failed Paystack call wrote the secret key (in the request's Authorization header) into `logs/error.log`. The logs in the zip you sent contain no keys. If your production logs were ever kept or shipped anywhere, check them, and rotate the Paystack secret key if it appears.

## 6. After deploying

1. Set the variables above, deploy, and check the boot log for `Migration applied: 005_ledger_payments_resilience`.
2. **Platform → Fees & plans:** set the giving commission (default 1%, max ₦2,000 per gift) and plan prices.
3. **Platform → Providers:** enter renewal dates for Zoho and Sendchamp.
4. **Platform → Backups:** press "Back up platform now" and confirm it is stored in S3.
5. Each church: **Financials → Online Giving** to link its bank, then share `https://<app>/give/<church-slug>`.
6. Each church: **Financials → Accounting → Settings**, then set "Only post finance records from" to their opening-balance date and enter opening balances.
