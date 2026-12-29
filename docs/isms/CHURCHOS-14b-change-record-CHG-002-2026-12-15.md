# Change record CHG-CHURCHOS-2026-002 — Community features and church website

| Field | Value |
| --- | --- |
| Change ID | CHG-CHURCHOS-2026-002 |
| System | ChurchOS (API, web app) + new RCCG HRA public website |
| Requested by | RCCG He Reigns Assembly (church office) |
| Developer | Nifemi Joseph |
| Date prepared | 15 December 2026 |
| Type | Normal change — new features, new personal data, new sub-processor (Zoom) |
| Risk rating | Medium (payments, personal data, public uploads) |
| Independent approver | Risk Manager or MD/CEO, Global SJX Limited (developer is also ISMS Manager, so cannot self-approve) |

## 1. What changes

1. **Members' marketplace**: vendor enrolment (monthly/annual fee, admin approval), public/private seller details, products with stock, cart, delivery (pickup / local / nationwide, free-over threshold), online payment through Paystack sub-accounts (money settles to the seller) or pay-the-seller-directly, order tracking, buyer–seller messaging, reviews, favourites, sharing, admin oversight. Unpaid orders auto-cancel and stock is released.
2. **House fellowships**: directory, join requests with leader approval, member roles, meetings (in-person / online / hybrid), attendance (manual and automatic on "Join"), reminders, guests.
3. **Zoom integration**: each leader connects their own Zoom account (OAuth). Meetings are created in the leader's account; the host link is fetched fresh at "Start" and never stored. Tokens encrypted at rest (AES-256-GCM with DATA_ENCRYPTION_KEY). Webhook signature verified.
4. **Testimonies**: written, photo, audio, video (uploads or YouTube), moderation queue, publish consent, likes, shares, website display.
5. **Scheduled communications**: recurring SMS / WhatsApp / email / in-app messages (daily, weekly, monthly, nth weekday) with end date, number of sends, or duration in months.
6. **Member logins**: "Send login details" sends a one-time link (SHA-256 stored, 14-day expiry; no passwords sent). "Make staff" assigns a role; only admins can create admins; audited.
7. **First-timer auto-conversion** by number of visits within a window; optional login invite and staff notification.
8. **Church website CMS** + new public website (separate React project) reading `/api/v1/site/:slug`. Content editors submit changes; an admin approves before publishing. Contact and prayer requests stored in `website_messages`.
9. Public **giving** endpoints for the website with return address restricted to the church's own origins.
10. Bug fix: CORS now allows the `cf-turnstile-response` header (Turnstile checks from browsers on other origins previously failed).

## 2. New personal data and processing (update RoPA / DPIA)

| Data | Subjects | Purpose | Retention (proposed) |
| --- | --- | --- | --- |
| Vendor business details, phone, WhatsApp, address, payout bank (last 4 digits stored; full number only sent to Paystack) | Member sellers | Run the marketplace, pay sellers | While store active + 6 years for transactions |
| Orders: buyer name, email, phone, delivery address | Members and website guests | Fulfil orders, receipts | 6 years (financial records) |
| Buyer–seller messages | Members, guests | Order communication | 2 years after last message |
| Testimony text, photos, audio, video, name (or anonymous), contact | Members, website visitors | Publish testimonies with consent | Until consent withdrawn |
| Fellowship membership and attendance | Members | Pastoral care | While member |
| Zoom OAuth tokens (encrypted), Zoom user email | Fellowship leaders | Create meetings in their account | Until disconnected / app deauthorised |
| Contact & prayer requests | Website visitors | Respond and pray | 2 years, then delete |

Lawful basis: legitimate interests (church administration) and consent (testimony publishing). Prayer/counselling requests may contain special-category data — access limited to admin/pastor roles.

## 3. New sub-processor

**Zoom Video Communications, Inc.** (US) — online meetings for house fellowships. Data sent: meeting title, time, agenda. Leaders sign in to their own Zoom; ChurchOS does not create Zoom accounts. Add to the sub-processor register (08) and DPIA (04). International transfer: Zoom DPA / SCCs.

Existing sub-processors reused: Paystack (marketplace and vendor fees), Cloudflare R2 (media), Zoho/SMTP and Sendchamp (messages).

## 4. Security controls added

- Role-based permissions: new modules `marketplace`, `fellowships`, `testimonies`, `website`, enforced server-side.
- Payments: webhook HMAC-SHA512, amount and currency checked against the stored order, idempotent confirmation, reconcile job every 10 minutes.
- Uploads: type checked by magic bytes (not file name), size limits (40 MB public, MEDIA_VIDEO_MAX_MB in app), `nosniff`, served from the API with a fixed content type.
- Public forms: rate limits, honeypot, Cloudflare Turnstile.
- CMS output rendered as safe Markdown (no HTML execution); links restricted to site paths, http(s), mailto, tel.
- Guest order pages use a 128-bit random token; vendor private fields and platform figures removed from guest responses.
- Fellowship host addresses and leader phone numbers not exposed publicly.
- Scheduled jobs use Postgres advisory locks and `FOR UPDATE SKIP LOCKED` (safe with more than one server).

## 5. Testing (synthetic data only)

- API end-to-end suite: **124 checks passed, 0 failed** (marketplace fees/approval/payout/checkout/webhook/stock/statuses/reviews/messaging, guest checkout, testimonies, CMS approvals, fellowships + Zoom OAuth/create/start/join/cancel/webhook against a fake Zoom, invites and make-staff, schedules, auto-conversion).
- Background jobs: schedule send and next-run calculation, stale order cancellation with stock release, fellowship reminders (no duplicates).
- Web app: TypeScript 0 errors; production build OK; pages loaded in a headless browser with no runtime errors.
- Website: TypeScript 0 errors; build OK; browser tests of checkout (pay seller directly), giving (redirect to Paystack with the website return address; foreign return address rejected), contact/prayer form, testimony with photo upload.
- Not yet done (before go-live): live Paystack test-mode transaction, live Zoom app test, Turnstile on production domains, ZAP baseline scan of the website.

## 6. Deployment and rollback

Deploy: API (`npm ci && npm run build`, migration 009 runs on start — additive tables only), web app build to cPanel, website build to the church domain. Set env vars (ZOOM_*, MEDIA_VIDEO_MAX_MB, ALLOWED_ORIGINS includes the website) and the website address in ChurchOS.

Rollback: redeploy the previous API and web builds. Migration 009 only adds tables and columns, so the previous version runs unchanged with them present. Restore the old WordPress backup to the church domain if the website must be rolled back. Take a full backup (`npm run backup:all`) before deploying.

## 7. Approvals

| Role | Name | Decision | Date | Signature |
| --- | --- | --- | --- | --- |
| Developer | Nifemi Joseph | Submitted | 15/12/2026 | |
| Independent reviewer (Risk Manager or MD/CEO) | | Approve / Reject | | |
| Church data owner (RCCG HRA) | | Approve / Reject | | |
