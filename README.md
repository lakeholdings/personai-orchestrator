# person.ai orchestrator

The service between every AI and every computer running the person.ai desktop app. It replaces
the desktop repo's mock backend (`tools/mock-backend` in `personai-rc`) for everything except
sign-in and billing, which the Replit website keeps.

```
AI service ──MCP (Bearer pai_…)──► /mcp ─┐  key check, rate limit, metering
                                          ├─► relay hub ──wss──► PC app (rules, confirms, admin helper)
Browser/phone ──user token──► /v1/… ──────┘
Replit ──signed internal API──► /internal/v1/…   (accounts, plans, user tokens)
```

**Design:** [orchestrator architecture and plan](https://claude.ai/artifact/3NkybjH5JpW1tV3Uq57rKu).
**The desktop app's contract:** `docs/personai/api-contracts.md` in `mlakedogg/personai-rc`.
**The Replit contract:** [docs/internal-api.md](docs/internal-api.md).

## What's in phase 1

| Area | Endpoints |
|---|---|
| Linking a computer | `POST /v1/devices/link/start`, `POST /v1/devices/link/poll` (app); `GET /v1/link/:code`, `POST /v1/link/:code/approve\|deny` (website, user token) |
| Desktop app | `GET /v1/device/state`, `POST /v1/device/keys`, `DELETE /v1/device/keys/:id`, `POST /v1/device/unlink`, `POST /v1/device/billing/portal`, `POST /v1/device/activity` |
| Relay | `GET /device` (WebSocket; `/relay` also works). All frames in api-contracts §4, including `sessions_alive`, `status` and `jobs` |
| MCP | `POST /mcp` (JSON, or SSE with keep-alives for `tools/call` when the client accepts it), `DELETE /mcp`. 401/403/404/429/503/504 as specified; `pai_jobs` list/get answered while the computer is offline |
| Website / phone | `GET /v1/me`, `GET /v1/devices`, `PATCH\|DELETE /v1/devices/:id`, `GET /v1/keys`, `POST /v1/devices/:id/keys`, `DELETE /v1/keys/:id`, `GET /v1/usage` |
| Replit (signed) | `PUT\|GET\|DELETE /internal/v1/accounts/:id`, `PUT /internal/v1/accounts/:id/entitlements`, `POST /internal/v1/user-tokens`, `POST /internal/v1/user-tokens/revoke` |
| Health | `GET /healthz`, `GET /readyz` |

Several copies can run at once: Redis tracks which copy holds each computer's socket and which
copy is waiting for each answer, so an AI request can land on any copy.

Every MCP request and tool call is written to the `usage_events` ledger (tool name, outcome, bytes,
time; never arguments, prompts or pictures). Keys, device tokens, poll tokens and user tokens are
stored only as SHA-256 hashes.

**Not yet here (next phases):** owner approvals (§8), files (§9), popup messages and the privacy
screen switch (§10), job news to the phone, Stripe meters, the hosted agent, model router, BYOK
vault and moderation. Until then the desktop app's mock backend still covers §8–§10 in development.

## Run it

```bash
npm ci
cp .env.example .env            # fill DATABASE_URL, REDIS_URL, INTERNAL_SECRET_REPLIT_TO_ORCH
npm run dev                     # or: docker compose up
```

Tests need Postgres and Redis (`TEST_DATABASE_URL`, `TEST_REDIS_URL`; defaults point at localhost):

```bash
npm test
```

To try it with the real desktop app, point the app at it: `PERSONAI_BACKEND_URL=http://<host>:8080`.

## Deploying

The image runs as a non-root user, migrates the database on start (advisory-locked), drains on
SIGTERM (computers are told to reconnect, usage is flushed) and exposes `/healthz` and `/readyz`.
Staging runs on the Gigacluster (server10) at `staging-relay.person.ai`, `staging-mcp.person.ai`
and `staging-api.person.ai`, behind Nginx Proxy Manager with WebSocket upgrade, 900 s read/send
timeouts and buffering off. The deploy workflow (GHCR image + Tailscale SSH to the staging VM) is
added once that VM and its deploy user exist.

## Local test server (Windows, nothing to install)

`scripts/build-test-kit.sh <out>` builds `person.ai-test-server-win-x64.zip`: the orchestrator with
an in-process Postgres (`DATABASE_URL=pglite:<folder>`), the official Node.js 22 for Windows, and
launchers. With `TEST_MODE=1` it serves a test console at `/test` that stands in for the website:
a test account, approving the app's link code, creating MCP keys, and calling tools like an AI.
`TEST_MODE` is refused in production, and the console only answers 127.0.0.1. See `test-kit/README.txt`.
