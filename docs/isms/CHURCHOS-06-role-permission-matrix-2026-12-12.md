# CHURCHOS-06 — Role and permission matrix

**Evidence item 6 · Gate G2 · Date:** 12 December 2026 · **Source:** `src/config/permissions.ts` (generated from the code, not typed by hand)

Each church assigns its staff a role. Admins (and the church's super admin) have full access. Other roles get the defaults below, which each church can change per person in **Administration → Access Control**; custom roles can be created. The API checks the permission on every request, using the role read from the database at that moment.

**Key:** V view · C create · E edit · D delete · A approve · X export · — no access

| Module | admin | pastor | finance | staff | follow up leader | follow up coordinator | member |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Dashboard | VCEDAX | V | V | V | V | V | V |
| Members | VCEDAX | VCEDX | V | VCE | V | V | — |
| First Timers | VCEDAX | VCEDX | — | VCE | VCE | VE | — |
| Follow-up | VCEDAX | VCEDAX | — | VCE | VCEDA | VCE | — |
| Groups & Departments | VCEDAX | VCEDAX | — | V | — | — | — |
| Families | VCEDAX | VCEDX | — | VCE | — | — | — |
| Events | VCEDAX | VCEDAX | V | VCE | V | V | V |
| Attendance | VCEDAX | VCEDX | — | VCE | — | — | — |
| Service Reports | VCEDAX | VCEDAX | — | VC | — | — | — |
| Celebrations | VCEDAX | VCEX | — | V | V | — | — |
| Communication | VCEDAX | VCEX | — | VC | VC | VC | — |
| Wallet | VCEDAX | VCX | V | V | — | — | — |
| Financials | VCEDAX | VAX | VCEDX | — | — | — | — |
| Reports | VCEDAX | VX | VX | V | — | — | — |
| Approvals | VCEDAX | VA | V | V | V | — | — |
| Audit Logs | VCEDAX | VX | — | — | — | — | — |
| Privacy & Data Protection | VCEDAX | VCEA | — | — | — | — | — |
| Church Settings | VCEDAX | VE | — | — | — | — | — |
| Access Control | VCEDAX | V | — | — | — | — | — |

## How the matrix is enforced

| Layer | Mechanism |
| --- | --- |
| API | `moduleGuard` maps every path prefix to a module and the HTTP method to an action (GET → view, POST → create, PUT/PATCH → edit, DELETE → delete); refused with 403 if not granted |
| Approvals | Sensitive actions the church switches on (e.g. deletes) go to maker-checker; the maker can never approve their own request |
| Sessions | The role in the token is ignored; the current role is read from the database, and any role change ends the user's sessions at once |
| Web app | Menu items and buttons hidden when the permission is missing (convenience only — the API is the control) |
| Platform staff | Platform console and forum moderation limited to emails in `PLATFORM_ADMIN_EMAILS` |
| Public pages | Giving, check-in, absence, privacy request and self-update pages need no login; rate limits and the bot check apply |

## Segregation of duties (ISO 27001 A.5.3)

| Duty | Who does it | Who checks it |
| --- | --- | --- |
| Record offerings and expenses | Finance | Pastor (approve), audit log |
| Delete records | Any role with delete | Second person when the church turns approval on |
| Change roles and permissions | Admin | Audit log; access review every 3 months for privileged roles (guide) |
| Platform payouts | Automatic weekly job | Limits and pause switch; **no second approver** (exception E3) |
| Code changes to production | Developer | Independent reviewer + G3 co-sign (Risk Manager or MD/CEO) |
