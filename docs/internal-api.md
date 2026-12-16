# person.ai internal API (Replit ↔ orchestrator)

Version: draft 2026-12-12. Status: proposal for review.

## Who owns what

| Owner | Owns |
|---|---|
| **Replit** | Marketing site, sign-up and sign-in, Stripe checkout, subscriptions, invoices, the Stripe billing portal, marketing and billing emails |
| **Orchestrator (our servers)** | Computer linking, device tokens, `pai_` keys, relay, MCP endpoint, hosted agent, model router, BYOK keys, usage metering, moderation, approvals, files |

The desktop app's public contract (`docs/personai/api-contracts.md`) is now served by the orchestrator, not by Replit. The app does not change.

**Three rules:**

1. **No secrets cross this API.** Customer `pai_` keys, device tokens and BYOK provider keys never pass through Replit. The browser talks to the orchestrator directly for those, using a short-lived user token that Replit requests (§3).
2. **Every call is scoped to one account.** The orchestrator never returns another account's data, and every write names its `account_id`.
3. **The orchestrator keeps working if Replit is down.** It keeps the last entitlements it received, so AI control continues for paid accounts. Sign-in and checkout are what stop.

## 1. Authentication (both directions)

Every request is HTTPS and signed, the same way Stripe signs webhooks.

```
X-PAI-Timestamp: 1765510000            (unix seconds; reject if more than 300 s off)
X-PAI-Signature: v1=<hex HMAC-SHA256 of "<timestamp>.<method>.<path>.<sha256 hex of body>">
X-PAI-Idempotency-Key: <uuid>          (required on every POST/PUT/DELETE)
```

- There is one shared secret per direction and per environment: `PAI_INTERNAL_SECRET_REPLIT_TO_ORCH` and `PAI_INTERNAL_SECRET_ORCH_TO_REPLIT`, each for staging and for production. Each side keeps two current secrets during a rotation and accepts either.
- Repeating an idempotency key within 24 h returns the first answer without running the request again.
- **Base URLs:** orchestrator `https://staging-internal.person.ai/internal/v1` (production name TBD). Replit `https://<replit backend>/internal/v1`, an address still to be confirmed.
- Errors are JSON `{ "error": "<code>", "message": "<human text>" }` with a 4xx or 5xx status. A 5xx or timeout gets retried with backoff: 1 s, 5 s, 30 s, 2 min, 10 min, then every hour for 24 h.

## 2. Replit → orchestrator: accounts and entitlements

### Upsert an account
`PUT /accounts/{account_id}` on sign-up and on any profile change.
```json
{ "email": "…", "display_name": "…", "status": "active",          // active | suspended | deleted
  "stripe_customer_id": "cus_…", "created_at": "…", "updated_at": "…" }
```
← `200 { "ok": true }`. `account_id` is Replit's (`acct_…`) and is used unchanged everywhere.

### Set entitlements (after every Stripe change)
`PUT /accounts/{account_id}/entitlements`
```json
{
  "source_event_at": "2026-12-12T04:40:00Z",     // the Stripe event's time; older ones are ignored
  "plan": "personai_99_monthly",
  "status": "active",                            // trialing | active | past_due | unpaid | canceled | none
  "current_period_start": "…", "current_period_end": "…",
  "grace_ends_at": null, "cancel_at_period_end": false,
  "computers_allowed": 3,                        // = the subscription's computer quantity
  "hosted_ai": {
    "enabled": true,
    "monthly_allowance_cents": 3000,             // included usage at customer price, pooled across all computers
    "auto_topup": { "enabled": true, "amount_cents": 2000, "when_below_cents": 500 }
  },
  "byok_allowed": true,
  "max_file_mb": 512
}
```
← `200 { "ok": true, "applied": true }` (`applied: false` when an older event arrives late).
The orchestrator maps this to `subscription` in `GET /v1/device/state`. Within 60 s it also sends `state_changed` to the account's computers, so an AI is switched on or off right away.

**Pricing (freemium credits, 2026-12-14; figures are proposals until confirmed):** no subscription and no per-computer fee. An account with no entitlements is on the free tier: `status: "active"`, `plan: "free"`, 1 computer, 1 task at a time (server env `FREE_COMPUTERS`, `FREE_CONCURRENT_TASKS`). Any purchase makes it Plus: send `plan: "plus"`, `computers_allowed: 10`, `concurrent_tasks: 3`. Optional fields: `concurrent_tasks` (tasks the hosted agent runs at once across the account; one per computer always) and `auto_refill: { enabled, amount_cents, when_below_credits, monthly_cap_cents }`. The older $99/month plan is superseded.

### Add usage credits (after a top-up or purchase)
`POST /accounts/{account_id}/credits`
```json
{ "credit_id": "cs_…", "amount_cents": 1000, "reason": "purchase" | "auto_topup" | "refund" | "goodwill" | "welcome" | "monthly",
  "stripe_payment_intent": "pi_…", "at": "…" }
```
← `200 { "ok": true, "applied": true, "balance_cents": 2350 }`. 1 credit = 1 cent. `credit_id` counts once whatever the reason, so a repeated webhook or verification callback adds nothing (`applied: false`). Use the Checkout session id for a pack, the PaymentIntent id for a refill, `welcome_<account_id>` for the phone-verification bonus and `monthly_<account_id>_<yyyymm>` for the monthly grant. A refund is a negative amount; every other reason is positive.

Auto top-up works like this. When the balance falls below `when_below_cents`, the orchestrator sends a `credits_low` event (§4). Replit charges `amount_cents` to the saved card, then calls this endpoint. If the charge fails, Replit sends nothing. Hosted AI pauses at zero, with a "top up to continue" message, and outside AIs keep working because they don't use our models.

### Phone verification and the welcome bonus
`POST /accounts/{account_id}/phone/start` `{ "phone": "+15551234567" }` ← `200 { "ok": true, "phone": "+15551234567" }`. We text a 6-digit code (10 minutes, at most 5 codes an hour per account). Test servers without Sendblue also return `test_code`.
`POST /accounts/{account_id}/phone/verify` `{ "phone": "…", "code": "123456" }` ← `200 { "ok": true, "welcome_granted": true, "balance_cents": 500 }` or `400 bad_code`. The welcome bonus (`WELCOME_CREDITS`, default 500) is granted here, once per phone number across all accounts, so the website must not post a `welcome` credit itself. The verified number can also text the account's PCs (SMS requests).

### Monthly free credits and MCP billing
Post the monthly grant on the 1st (UTC) as a `monthly` credit with `credit_id` `monthly_<account_id>_<yyyymm>`. Free credits don't roll over: what's left of a month's grant after that month's use is taken back once (ledger kind `expire`) when the next grant arrives or within the hour after the month ends, so free credits are effectively spent first.
Outside AIs' MCP tool calls are free up to `MCP_FREE_ACTIONS_PER_MONTH` (1,000) per account per month, then cost `MCP_CREDITS_PER_10_ACTIONS` (1) per started group of 10 (ledger kind `mcp_use`). A call that would start an unpaid group is refused with HTTP 402 and JSON-RPC error -32002. The hosted agent and Talk are charged by model use instead.

### Delete an account
`DELETE /accounts/{account_id}` ← `202`. This unlinks every computer, revokes every key, deletes BYOK keys and files, and keeps only the usage records the law requires (with no prompts or pictures). It finishes within 30 days.

### Full sync (nightly, and after any outage)
`GET /accounts?updated_since=<RFC 3339>&cursor=` (orchestrator → Replit, §4) and the reverse `GET /accounts/{id}` both exist, so either side can repair missed events.

## 3. Replit → orchestrator: user tokens (the browser and phone talk to us directly)

When a signed-in person opens a page that needs their computers, keys, usage, BYOK, approvals or files, Replit asks for a short-lived token, and the browser then calls the orchestrator's public API with it.

`POST /user-tokens`
```json
{ "account_id": "acct_…", "session_id": "<Replit session id>", "scopes": ["owner"],
  "client": { "ip": "…", "user_agent": "…" } }
```
← `{ "token": "put_…", "expires_at": "<now + 15 min>" }`

- Replit hands the token to the page, which sends it as `Authorization: Bearer put_…` to `https://staging-api.person.ai/v1/...`.
- `POST /user-tokens/revoke { "session_id": "…" }` is called on sign-out or a password change, and kills every token for that session.
- Owner approvals (api-contracts §8) need a token minted within the last 5 minutes of a fresh sign-in or 2FA. Replit sets `"scopes": ["owner", "approve"]` only in that case.

What the browser does with it (public orchestrator API, documented separately): link a computer (`/link?code=`), list, rename and unlink computers, create and revoke `pai_` keys (the key is shown once in the browser and never passes through Replit), add and remove BYOK keys, approve or deny admin and "are you sure?" requests, see usage, upload and download files, and start a hosted-AI run.

The `/link?code=KQ7F-2M9D` page stays on the Replit website because it needs sign-in. It calls the orchestrator for the device details and to approve. The orchestrator enforces `computers_allowed`.

## 4. Orchestrator → Replit

### Billing portal for the desktop app
The app calls `POST /v1/device/billing/portal` on the orchestrator, which calls:

`POST {replit}/internal/v1/accounts/{account_id}/billing-portal { "return_url": "https://person.ai/billing/done" }` ← `{ "url": "https://billing.stripe.com/p/session/…" }`

### Events for email and marketing
`POST {replit}/internal/v1/events` with a batch of up to 100:
```json
{ "events": [ { "id": "evt_…", "type": "device_offline", "account_id": "acct_…", "at": "…",
                "data": { "device_id": "dev_…", "device_name": "Office PC", "offline_since": "…" } } ] }
```
These are types Replit may turn into email or push messages: `device_linked`, `device_offline` (down for over 30 min), `new_ai_client`, `usage_80_percent`, `usage_allowance_used`, `daily_cap_reached`, `byok_key_failed`, `account_flagged` (moderation hold), `credits_low` (data: `balance_cents`, `auto_refill`, `topup_cents`, `when_below_credits`: sent once when the balance drops under `auto_refill.when_below_credits`, default 200; charge and then post §2 credits when auto-refill is on and the monthly cap has room; sent again only after credits are added). Replit answers `200`, and duplicates (same `id`) are ignored.

### Read an account (repair path)
`GET {replit}/internal/v1/accounts/{account_id}` ← the same bodies as the two PUTs in §2 combined, which is used when the orchestrator sees an unknown account.

## 5. Usage billing

The orchestrator sends usage to Stripe Billing meters itself, using a restricted Stripe key that can only write meter events and read customers. It uses `stripe_customer_id` from §2. The plan's prices and meters are set up in Stripe by the Replit side. The meter names are `pai_hosted_ai_cents` and `pai_tool_calls`, to be confirmed. Replit shows the totals from `GET /v1/usage` (public API, user token).

## 6. Failure behaviour

| What breaks | What happens |
|---|---|
| Replit down | AI control continues on the last entitlements. New sign-ins, checkouts and billing-portal links fail with a clear message. |
| Orchestrator down | The website still loads, and pages that need computers or keys say "temporarily unavailable". Replit queues entitlement PUTs and retries them (§1). |
| A missed Stripe event | The nightly full sync fixes it. `source_event_at` stops an old event from overwriting a newer one. |
| A secret leaked | Rotate it. Both sides accept two secrets during the change. |

## Open items

- The Replit backend's production URL (the Replit agent will supply it).
- Which hostnames become production (`internal.person.ai`, `api.person.ai`).
- Decided: the plan includes $30 of AI usage a month at customer price (a 2x markup on our model cost), pooled per account. Still open: the default auto top-up amount. Pricing agreed 2026-12-12: $99/month includes some AI usage, then pay as you go; BYOK accounts pay $99/month and their provider directly (`byok_allowed: true`, no token billing).
