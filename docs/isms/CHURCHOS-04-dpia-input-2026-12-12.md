# CHURCHOS-04 — DPIA input

**Evidence item 4 · Gate G2 · Date:** 12 December 2026 · **For:** the DPO, who completes the DPIA (NDPA s.28)

## Why a DPIA is required

ChurchOS meets three of the guide's DPIA triggers:

1. **Children's data** — members and visitors under 18.
2. **Sensitive personal data** — church membership and attendance reveal religious belief (NDPA s.30).
3. **Financial data at scale** — gifts, giver identities, church ledgers and payments for many churches.

## Description of the processing

Churches record members, visitors and givers; track attendance; send SMS, email and WhatsApp messages; take gifts online; and keep accounts. Data is entered by church staff, by members through self-service links, and by visitors on public forms. Full inventory and flows: item 3.

## Necessity and proportionality (developer's view)

| Question | Answer |
| --- | --- |
| Is every field needed? | Most member fields are optional. Each church should confirm which fields it needs; the DPO may want to remove or hide occupation, employer and free-text notes by default |
| Could less data do? | Check-in needs only name; giving needs only name and email for the receipt; the system does not ask for card numbers, BVN or NIN |
| How long is it kept? | Configurable retention (item 3); first-timer anonymisation is **off by default** and should be switched on |
| Are people told? | Privacy notice page names the controller and DPO; a short notice is on every public form |
| Can people exercise their rights? | Staff tools to export, correct and erase; public request form; 30-day due dates tracked |

## Risks to individuals and existing controls

| # | Risk | Likelihood | Impact | Controls in place | Residual |
| --- | --- | --- | --- | --- | --- |
| R1 | A staff member sees data they don't need (e.g. ushers seeing giving) | Medium | Medium | Role-based permissions on every API path; least-privilege role defaults (item 6); audit log | Low |
| R2 | A former staff member keeps access | Medium | High | Deactivation ends all sessions at once (token-version trigger); sessions expire after 60 min idle / 12 h; device list and "sign out everywhere" | Low |
| R3 | Children's data collected without a parent's agreement | Medium | High | Guardian name and consent required for anyone under 18; recorded with time, method and recorder | Low |
| R4 | Data breach of the database | Low | High | Database not reachable from the internet; parameterised queries; encrypted backups; tamper-evident audit log | Medium — DOB and phone are not encrypted at rest (exception E1) |
| R5 | Messages sent to people who opted out | Medium | Low | Separate SMS/email/WhatsApp opt-ins; email suppression list; one-click unsubscribe | Low |
| R6 | Giver identities or amounts exposed | Low | High | Finance-only permissions; card data never held; payout accounts store last 4 digits | Low |
| R7 | Transfers outside Nigeria without safeguards | High (currently) | Medium | Backups encrypted before upload | **High until** DPO decisions and DPAs are in place |
| R8 | Data kept longer than needed | Medium | Medium | Nightly retention job with a run log | Medium until each church sets retention and switches on first-timer anonymisation |
| R9 | Cross-church exposure in the community forum | Low | Medium | Only first name, last initial and church shown; posts are plain text; report and moderation queue; guidance not to post member data | Low |
| R10 | Bots abusing public forms (spam, enumeration) | Medium | Low | Rate limits on all public forms; Turnstile when keys are set | Low once keys set |

## Measures still needed (from this input)

- DPO decisions and DPAs for each processor outside Nigeria (R7).
- Each church to set retention periods and decide on first-timer anonymisation (R8).
- Penetration test before go-live (R4, R6).
- Consider encrypting date of birth and phone number with a searchable blind index (R4, exception E1).
- Consider self-hosting web fonts to stop sending visitor IP addresses to Google.

## DPO conclusion (to complete)

| | |
| --- | --- |
| Residual risk acceptable? | ☐ Yes ☐ Yes, with conditions ☐ No |
| Conditions | |
| Consult NDPC before processing? | ☐ Yes ☐ No |
| DPO name and signature | |
| Date | |
