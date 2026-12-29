# CHURCHOS-15 — User and admin guides

**Evidence item 15 · Date:** 12 December 2026

## 1. Where the guides are

| Guide | Audience | Location |
| --- | --- | --- |
| ChurchOS User & Testing Guide | Church staff, testers, new admins | https://claude.ai/artifact/R4GqfUp432v9TgtrvBXTTM (export to PDF for SharePoint) |
| In-app documentation | All staff | Web app → Help → Documentation (`/help/docs`) |
| Help and FAQs | All staff | Web app → Help (`/help`) |
| Community forum | Church admins across ChurchOS | Web app → Help → Community (`/help/community`) |
| Deployment guide (cPanel) | Developer / host admin | API repository `DEPLOY_CPANEL.md` |
| Mobile API notes | Developer | API repository `MOBILE_API.md` |
| Upgrade notes | Developer | API repository `UPGRADE_NOTES.md` |
| Runbooks | ISMS Manager, on-call | Item 12 |

## 2. Security guide for church admins

Give this section to every church admin at onboarding.

**Your church owns its data.** Your church is the data controller for your members' information. ChurchOS processes it for you. Set your DPO contact in **Privacy & data protection** (the Privacy page in the menu) so it shows on your privacy notice.

**Staff accounts**

- Give each person their own account. Never share a login.
- Give the lowest role that lets them do their job (ushers: attendance only; finance team: finance). Review roles every three months.
- When someone leaves a role or the church, deactivate their account the same day. This signs them out on every device at once.
- Turn on two-step verification for yourself and your finance team (**Profile → Two-step verification**).
- Check **Profile → Signed-in devices** if you think someone else is using your account, and use "Sign out everywhere".

**Children**

- For anyone under 18 you must record a parent or guardian and their consent. ChurchOS will not save the record without it.

**Privacy settings (do this before go-live)**

- Set retention periods in **Privacy & data protection** (the Privacy page in the menu): how long to keep audit records, message history and first-timer records.
- Decide whether to anonymise first timers who never joined after two years (off until you switch it on).
- Only collect the fields you really need; leave the rest blank.

**Requests from members**

- If a member asks to see, correct or delete their data, log it under **Privacy & data protection → Data requests**. You have 30 days to respond. Export, correct or erase from the member's record; erasure keeps financial totals but removes the person's details.

**Messages**

- Members choose SMS, email and WhatsApp separately. Respect opt-outs; ChurchOS blocks email to anyone who unsubscribed.

**Money**

- Turn on approvals for deleting records and other sensitive actions; nobody can approve their own request.
- Ledger entries cannot be edited or deleted; correct mistakes with a reversal.
- Never ask givers for card numbers — online gifts go through Paystack's secure page.

**Forum**

- The community forum is visible to admins of other churches. Never post member names, phone numbers or screenshots with personal data.

**If something goes wrong**

- Lost phone, suspected break-in, data sent to the wrong person: tell your ChurchOS contact at once. Personal data breaches may need reporting within 72 hours.

## 3. Message to send all users on release day

> We've strengthened security in ChurchOS. You'll be asked to sign in once more today. On the mobile app, please update to the latest version. Sessions now end after 60 minutes of inactivity on the web, and you can see and sign out your devices under Profile → Signed-in devices. Passwords must now be at least 10 characters.
