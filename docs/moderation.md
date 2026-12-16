# Task moderation

Decided by the owner on 2026-12-16: person.ai checks **requests in plain words** and nothing else.
The PC is the person's own, so raw clicks and keystrokes an outside AI sends over MCP are not
screened (remote-desktop principle).

## Covered entry points

| Entry point | What is checked | When refused |
|---|---|---|
| Ask person.ai (`POST /v1/tasks`, website, phone) | the prompt | `422 {"error":"refused","message"}`, no task is created |
| SMS (`/v1/sms/webhook`) | the texted request | texted back the reason, no task is created |
| Talk mode | each thing the person says (final transcript) or types | the PC actions, `do_steps`, `hand_off_task` and `remember` for that request are refused; the overlay shows "person.ai can't do that" and the AI says so. The next request is checked fresh. |
| MCP `pai_task` `op:"start"` | the title and plan the outside AI gives | a tool error with the reason; nothing reaches the PC |

## Refused categories

Only requests that clearly fall in one of these (`src/moderation/policy.ts`):
child_safety, attacks (on systems or accounts the person doesn't own or control), fraud, mass_harm
(weapons of mass harm), violence, harassment (including stalking, doxxing and non-consensual
intimate images), spam (unsolicited bulk messages) and illegal_trade.

Everything else is allowed, including security testing of the person's own systems and legal adult
content. When unsure, the model allows. A refusal must name a listed category, or it is ignored.

## How it runs

The cheap classifier models screen each request (results cached per text). Talk actions wait for
the verdict on what the person just said. If no model answers, the request goes ahead and the
server logs `moderation: no model answered`. Refusals are logged with their category (never the
request text) and, for MCP, recorded in the usage ledger as `refused` with reason `moderation:<category>`.
