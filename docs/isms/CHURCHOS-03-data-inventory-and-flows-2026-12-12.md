# CHURCHOS-03 — Data inventory and data flows

**Evidence item 3 · Gate G2 · Date:** 12 December 2026 · Feeds the Record of Processing Activities (ROPA)

![Personal data flows](diagrams/dataflow.png)

The database has 66 tables. The ones below hold personal data. "Controller" is the church unless marked *platform*.

## Data inventory

| Data set (tables) | Personal data held | Whose data | Purpose | Lawful basis (NDPA s.25) | Retention | Who can see it |
| --- | --- | --- | --- | --- | --- | --- |
| Members (`members`) | Name, phone, alternate phone, email, gender, date of birth, marital status, wedding anniversary, address, occupation, employer, photo, notes, **guardian name/phone and consent** | Members, including children | Membership records, pastoral care, celebrations | Legitimate interest of the church; consent for children via guardian | Until the member leaves or asks for erasure | Roles with *members* permission |
| First timers (`first_timers`, `first_timer_followups`) | Name, phone, email, address, how they heard, visit dates, follow-up notes, guardian details | Visitors | Welcome and follow-up | Legitimate interest; consent where the form asks | Anonymised after 730 days without conversion **if the church switches it on** | First-timer and follow-up roles |
| Families and groups (`families`, `group_members`, …) | Household links, group membership, meeting attendance | Members | Pastoral organisation | Legitimate interest | With the member record | Groups/families roles |
| Attendance (`attendance`, `event_registrations`, `event_absence_notices`, `attendance_flags`) | Check-ins, guest name/phone/email, absence reasons | Members, guests | Service attendance and care | Legitimate interest | With the member record | Attendance roles |
| Giving (`giving_payments`, `transactions`) | Giver name, email, phone, amount, date, note | Givers | Record gifts, receipts, statements | Contract / legal obligation (accounting) | As required for accounting records | Finance roles |
| Ledger (`journal_entries`, `journal_lines`, `ledger_*`) | Giver references in narrations | Givers | Accounts | Legal obligation | Permanent (immutable ledger) | Finance roles |
| Messaging (`sms_messages`, `whatsapp_messages`, `email_campaigns`, `email_suppressions`) | Phone/email, message text, delivery status, unsubscribes | Recipients | Communications | Legitimate interest / consent for marketing-type messages | Message text redacted after 365 days; suppression kept | Communication roles |
| Consent and privacy (`consent_records`, `data_subject_requests`) | Consent given/withdrawn, policy version, IP; request details | Members, requesters | Prove consent; handle rights requests | Legal obligation | Kept as evidence | Privacy role |
| Staff accounts (`users`, `user_mfa`, `user_sessions`) | Name, email, phone, role, sign-in times, IP, device, two-step settings | Church staff | Access to the system | Contract | While the account exists; ended sessions purged after 30 days | Admins; the user (own sessions) |
| Audit log (`audit_logs`) | User, IP, device, action, changed values | Staff, data subjects affected | Security and accountability | Legal obligation / legitimate interest | 1,095 days (configurable) | Audit-log role |
| Notifications and devices (`notifications`, `device_push_tokens`) | Messages to staff; push tokens | Staff, members | In-app and push notifications | Legitimate interest | Read notifications 12 months, all 24 months; unused devices 180 days | The user |
| Community forum (`forum_*`) — *platform* | Post text; author first name, last initial and church | Church staff | Peer support between churches | Legitimate interest (platform) | Until deleted by author or moderator | All signed-in users (cross-church) |
| Payout accounts (`church_payout_accounts`) | Bank name, account name, **last 4 digits only** | Church | Settling gifts | Contract | While the church uses online giving | Finance roles |

## Data flows to third parties

| Data | Sent to | Why | Location | Safeguard |
| --- | --- | --- | --- | --- |
| Phone numbers + SMS/WhatsApp text | Sendchamp | Deliver messages | Nigeria | TLS; DPA needed |
| Phone numbers + WhatsApp/voice; email + content | Zoho (CPaaS, Campaigns) | Deliver messages | Data centre set by `ZOHO_DC` (US/EU/IN…) — *confirm* | TLS; DPA needed; DPO decision (outside Nigeria) |
| Email address + content | Brevo, Resend, SMTP host | Email fallbacks | EU (Brevo), US (Resend), host country (SMTP) | TLS; DPA needed |
| Giver name, email, amount | Paystack | Take payment | Nigeria | Hosted checkout; PCI-DSS |
| Ledger entries | Zoho Books (optional) | Accounting mirror | `ZOHO_DC` | TLS |
| Encrypted backups, uploaded documents | Cloudflare R2, Zoho WorkDrive | Storage and backup | R2: region per bucket setting — *confirm* | AES-256-GCM before upload |
| Device token + notification text | Expo → Apple/Google | Push notifications | US | TLS |
| IP address (page load) | Google Fonts | Web fonts | US | Consider self-hosting fonts |
| Address typed into church settings | OpenStreetMap Nominatim | Map lookup of the church address | EU | Church address only, not members' |
| Browser signals | Cloudflare Turnstile | Bot check on public forms | Global | No personal data stored by ChurchOS |

## Data that never leaves ChurchOS

Password hashes, two-step secrets, session data, the audit log and the ledger stay in the database (backups are encrypted first). Card numbers never reach ChurchOS.
