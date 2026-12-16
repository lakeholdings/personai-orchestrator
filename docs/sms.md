# SMS requests (Sendblue)

People text person.ai's Sendblue number from a phone they confirmed on their account. The request
runs on one of their PCs through the hosted agent, with the same checks as `/v1/tasks` (credits,
one task per PC, PC online, the owner's approvals), and the result is texted back.

## Setup (server env)

| Variable | What |
|---|---|
| `SENDBLUE_API_KEY_ID`, `SENDBLUE_API_SECRET_KEY` | Sendblue API credentials (`sb-api-key-id`, `sb-api-secret-key`) |
| `SENDBLUE_FROM_NUMBER` | Our Sendblue line, E.164 |
| `SENDBLUE_WEBHOOK_SECRET` | The secret set on the Sendblue receive webhook (16+ characters) |

In Sendblue: Developer > Webhooks > receive webhook = `https://<api host>/v1/sms/webhook`, with the
same secret. Sendblue sends it back in the `x-webhook-secret` header. SMS is off until all four are set.

## Confirming a phone (user token, for the website)

- `GET /v1/sms` returns `{available, number, phones:[{phone, verified, device_id}]}`.
- `POST /v1/sms/phones {phone}` texts a 6-digit code (10 minutes, 5 tries). `409 taken` if the
  number is confirmed on another account.
- `POST /v1/sms/phones/confirm {phone, code}` confirms it.
- `DELETE /v1/sms/phones/:phone` removes it.

## What people can text

- Anything else is a request: "open Calculator".
- `Office PC: open Notepad` sends one request to the PC with that name.
- `pcs` lists the computers, `use 2` (or just `2`) picks where texts go.
- `status` and `cancel` act on the account's running task. `help` explains.
- With several PCs and none picked, the request waits while person.ai asks which one.

Texts from numbers nobody confirmed start nothing and get no answer. A webhook retry with the same
`message_handle` is ignored. Group chats and outbound echoes are ignored.
