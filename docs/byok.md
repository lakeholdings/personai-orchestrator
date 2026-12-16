# Bring your own AI keys (enterprise)

Decided 2026-12-16: organizations licensed for **50 or more computers** (`entitlements.computers_allowed`,
threshold `BYOK_MIN_COMPUTERS`) may store their own Anthropic, OpenAI or Gemini key.

## What runs on the customer's key

Only the **actor**: the step-by-step model that looks at the screen and clicks and types. The
classifier, planner, target checks, final check, summary, moderation and routing stay on person.ai's
own keys, so the orchestration (prompts for those roles, routing, checks) never appears in the
customer's provider account. The customer's key goes first in every actor tier; if the provider
refuses it, the task carries on with person.ai's models and the key is marked `rejected` until it is
saved again. Actor calls on a customer key use no credits (event `model` with `byok: true`,
`credits: 0`); the other roles are charged as usual.

To keep the orchestrator hard to reverse engineer from provider logs:
- direct provider endpoints only (no resellers), OpenAI calls send `store: false`, Anthropic's
  server-side fallbacks are off;
- the console tells admins to turn off prompt logging in their provider account;
- the planner, checkers and router never run on the customer's key.

## Storage

`org_provider_keys` (migration `018_org_provider_keys`): one key per organization and provider,
sealed with AES-256-GCM under `BYOK_ENCRYPTION_KEY` (32 bytes, hex or base64), bound to the account
and provider. Only `…last4` is ever returned. Provider errors are scrubbed of the key before they are
stored in task events or `last_error`. **Production refuses new keys until `BYOK_ENCRYPTION_KEY` is
set**; test servers derive one from their own secret. Rotating the encryption key makes stored keys
unreadable: they are marked rejected and admins enter them again.

Keys stay stored if an organization drops below 50 computers, but are not used until it is back.

## API (owners and admins)

- `GET /v1/orgs/:org/ai-keys` → `{eligible, computers_allowed, min_computers, reason, configured, providers, keys}`
- `PUT /v1/orgs/:org/ai-keys/:provider` `{key, model?}` (provider = anthropic | openai | gemini). The
  key is checked with the provider's model list first (`BYOK_VERIFY=1`): a 400/401/403 refuses it;
  a network error saves it as `unverified`. 403 `not_eligible` under 50 computers, 503 `not_configured`
  without an encryption key.
- `DELETE /v1/orgs/:org/ai-keys/:provider`

Org events (audit + webhooks): `ai_key.set`, `ai_key.removed`, `ai_key.failed`.
Console: `/fleet` → Settings → "Your own AI keys".
Default actor models: Anthropic `claude-sonnet-5-5`, OpenAI `gpt-5.6-terra`, Gemini `gemini-3.8-flash`.
