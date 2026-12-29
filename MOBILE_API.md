# Mobile app API (upgrade 006)

Migration `006_mobile_app` adds two things:
- `device_push_tokens` (Expo push tokens per user and device);
- `notifications.pushed_at`.

It runs on boot.

| Route | Auth | What it does |
|---|---|---|
| `GET /mobile/services?days=1` | any signed-in user | Services from yesterday to N days ahead, with check-in counts |
| `GET /mobile/services/:instanceId/recent` | attendance:view | Latest check-ins for a service |
| `GET /mobile/me/card` | any | The user's member card: `CHURCHOS1.<memberId>.<HMAC>`, signed per church |
| `POST /mobile/checkin/self` `{ scanned }` | any | Self check-in by scanning the service QR (URL or code). Only for the user's own linked member record and their own church |
| `POST /mobile/checkin/card` `{ instanceId, card }` | attendance:create | Staff scan a member card. The signature is verified, so forged and other-church cards are rejected |
| `POST /mobile/checkin/member` `{ instanceId, memberId }` | attendance:create | Check in from search |
| `POST /mobile/devices` `{ token, platform }` / `DELETE /mobile/devices/:token` | any | Register or remove a phone for push |

**Push:** a job runs every minute and sends every new row in `notifications` to that user's phones through Expo's push service. Tokens rejected as `DeviceNotRegistered` are removed.

**Optional variables:**
- `EXPO_ACCESS_TOKEN`: needed if "enhanced push security" is on in Expo.
- `MEMBER_CARD_SECRET`: signs member cards; defaults to a value derived from `JWT_SECRET`. Changing it invalidates every card already issued (they refresh automatically in the app).

**Accounts:** the app signs in with the same staff/user accounts as the web app. Member cards and self check-in need the account linked to a member record (`users.member_id`). This happens automatically the first time someone opens their card or checks in: the member record in the same church with the same email is linked, but only when exactly one matches. Otherwise set `users.member_id` yourself.
