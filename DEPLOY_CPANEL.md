# Deploying on cPanel (API, PostgreSQL database and file storage)

What runs where:

| Part | cPanel location |
|---|---|
| API (Node.js) | `api.rccghralekki.com` via **Setup Node.js App**, folder `/home/rccghral/churchos-api` |
| Database | **PostgreSQL Databases**, on `localhost` (never exposed to the internet) |
| Backups and documents | `/home/rccghral/churchos-storage` (outside `public_html`), plus Cloudflare R2 as an off-site copy |
| Web app | `app.rccghralekki.com` (static files) |
| Giving link | `giving.rccghralekki.com` redirects to the app's `/give/<slug>` page |

## 0. Check your plan first (2 minutes)

In cPanel, search the tools box for each of these:

1. **PostgreSQL Databases**. If it's missing, ask your host to enable PostgreSQL. **MySQL won't work**: the app uses PostgreSQL features (JSONB, triggers, advisory locks).
2. **Setup Node.js App**. If it's missing, ask your host for "CloudLinux Node.js Selector". Without it, the API can't run on cPanel; keep it on Render and keep the database on Neon. Shared cPanel PostgreSQL normally refuses connections from other servers.
3. **Terminal** (or SSH access). It's needed to load the database and run checks.
4. **Cron Jobs**.

## 1. Create the database

1. **PostgreSQL Databases → Create New Database:** `churchos`. cPanel names it `rccghral_churchos`.
2. **Create New User:** `churchos` (becomes `rccghral_churchos`). Use a long generated password and save it in your password manager.
3. **Add User to Database:** choose that user and database, then submit.
4. **Terminal.** Many cPanel servers don't have `psql`, so use the included `db-tool.js` instead. Do step 6 (create the Node.js app) first so Node is available, then:
   ```bash
   source /home/rccghral/nodevenv/churchos-api/20/bin/activate && cd ~/churchos-api
   export DATABASE_URL='postgresql://rccghral_churchos:<password>@localhost:5432/rccghral_churchos'
   node db-tool.js check
   node db-tool.js extension
   ```
   - The version must be 9.6 or newer; 12+ is recommended.
   - If `CREATE EXTENSION` says *permission denied*, open a ticket: "Please run `CREATE EXTENSION IF NOT EXISTS "uuid-ossp";` in database rccghral_churchos." Hosts do this routinely.

## 2. Move your current data from Neon

On your Mac (`brew install libpq && brew link --force libpq` if you don't have `pg_dump`):
```bash
pg_dump "postgresql://<neon-user>:<neon-pass>@<neon-host>/<db>?sslmode=require" \
  --no-owner --no-privileges --format=plain --inserts --file=churchos.sql
```
1. Upload `churchos.sql` with **File Manager** into `/home/rccghral/` (not `public_html`).
2. In **Terminal**:
   ```bash
   node db-tool.js load ~/churchos.sql
   node db-tool.js tables
   rm ~/churchos.sql
   ```
   The load runs in one transaction: if anything fails, nothing is kept, so you can fix the problem and run it again.
3. Delete `churchos.sql` from your Mac too: it contains members' personal data.

New install with no data? Skip this step. Migrations 004 and 005 run when the API starts, but you need the full base schema from your current database. The old `001_initial_schema.sql` is out of date.

## 3. Create the storage folder

**File Manager**, in `/home/rccghral`:
1. Create `churchos-storage` and set permissions to `700`.
2. Inside it, create `db` and set permissions to `700`.

## 4. Create the API subdomain and SSL

1. **Domains → Create A New Domain:** `api.rccghralekki.com`. Untick "Share document root".
2. **SSL/TLS Status:** tick `api.`, `app.` and `giving.`, then **Run AutoSSL**.

## 5. Upload the API

On your Mac, in the backend folder:
```bash
npm ci && npm run build
zip -r churchos-api.zip . -x "node_modules/*" ".git/*" "logs/*" "storage/*" ".env"
```
1. **File Manager:** create `/home/rccghral/churchos-api`, upload the zip there and **Extract** it.
2. Check that `dist/` and `cpanel-entry.js` are there.

## 6. Create the Node.js app

**Setup Node.js App → Create Application**:

| Field | Value |
|---|---|
| Node.js version | 20.x (anything 18 or newer) |
| Application mode | Production |
| Application root | `churchos-api` |
| Application URL | `api.rccghralekki.com` |
| Application startup file | `cpanel-entry.js` |

Click **Create**, then add **Environment variables** with **Add Variable**. The minimum is:

```
NODE_ENV=production
DATABASE_URL=postgresql://rccghral_churchos:<password>@localhost:5432/rccghral_churchos
DB_SSL=false
DB_POOL_MAX=5
JWT_SECRET=<random>
JWT_REFRESH_SECRET=<random>
DATA_ENCRYPTION_KEY=<random base64, keep an offline copy>
ALLOWED_ORIGINS=https://app.rccghralekki.com
FRONTEND_URL=https://app.rccghralekki.com
API_PUBLIC_URL=https://api.rccghralekki.com
PLATFORM_ADMIN_EMAILS=<your email>
PAYSTACK_SECRET_KEY=...
PAYSTACK_PUBLIC_KEY=...
SENDCHAMP_API_KEY=...
BREVO_API_KEY=...
EMAIL_FROM_ADDRESS=noreply@rccghralekki.com
EMAIL_FROM_NAME=RCCG He Reigns Assembly
STORAGE_LOCAL_ENABLED=true
STORAGE_LOCAL_DIR=/home/rccghral/churchos-storage
# Off-site copy (strongly recommended: the same server holding the DB and its backups isn't a backup)
STORAGE_S3_BUCKET=...
STORAGE_S3_ACCESS_KEY_ID=...
STORAGE_S3_SECRET_ACCESS_KEY=...
STORAGE_S3_ENDPOINT=https://<accountid>.r2.cloudflarestorage.com
STORAGE_S3_REGION=auto
```
Generate each random value with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. The rest (Zoho and so on) are in `.env.example`.

1. Click **Run NPM Install**.
2. Click **Save**, then **Restart**.
3. Check that `https://api.rccghralekki.com/health` returns `{"status":"ok"...}`.
4. Read `stderr.log` in `/home/rccghral/churchos-api` (or the "Passenger log file" set on the app page) and look for `Migration applied: 005_ledger_payments_resilience`.

## 7. Cron jobs

cPanel's Node.js runner can put an idle app to sleep, which would pause scheduled jobs (birthdays, backups, payment checks). **Cron Jobs → Add New Cron Job**:

| Schedule | Command |
|---|---|
| Every minute | `curl -fsS https://api.rccghralekki.com/health > /dev/null 2>&1` |
| `15 2 * * *` | see the database dump below |

Nightly full database dump (a second safety net next to the app's encrypted backups). This needs `pg_dump` on the server: check with `ls /usr/pgsql-*/bin/pg_dump /usr/bin/pg_dump`. If it's missing, skip this; the app's nightly encrypted backups to the storage folder and R2 still run.
1. Create `~/.pgpass` containing `localhost:5432:rccghral_churchos:rccghral_churchos:<password>`, then run `chmod 600 ~/.pgpass`.
2. Add the cron command:
```
pg_dump -h localhost -U rccghral_churchos -Fc rccghral_churchos > /home/rccghral/churchos-storage/db/churchos-$(date +\%F).dump && find /home/rccghral/churchos-storage/db -name '*.dump' -mtime +14 -delete
```

## 8. Upload the web app

On your Mac, in the frontend folder:
```bash
echo "VITE_API_URL=https://api.rccghralekki.com/api/v1" > .env.production.local
npm ci && npm run build
```
1. Upload **everything inside `dist/`**, including the hidden `.htaccess`, into the document root of `app.rccghralekki.com`. You'll find it in **Domains**, usually `/home/rccghral/app.rccghralekki.com`.
2. In File Manager, turn on *Settings → Show Hidden Files* to check `.htaccess` is there.

## 9. Giving link and Paystack

1. **Domains → Redirects:** `giving.rccghralekki.com` → `https://app.rccghralekki.com/give/<church-slug>` (permanent 301).
2. **Paystack Dashboard → Settings → API Keys & Webhooks:** set the webhook URL to `https://api.rccghralekki.com/api/v1/billing/webhook/paystack`.

## 10. After go-live

1. Sign in, then go to **Platform → Backups → Back up platform now**. Confirm it shows `local` and `s3`.
2. Keep Neon for a week as a fallback, then delete it.
3. Remove the `database.rccghralekki.com` subdomain unless you use it for something else. The database must never be reachable from the web.
4. Known shared-hosting limits:
   - RAM and process caps.
   - Restarts when you change variables.
   - The host's own backups may not cover PostgreSQL. Your R2 copy and the nightly dump cover that.
