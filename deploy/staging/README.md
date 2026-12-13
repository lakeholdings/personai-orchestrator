# Gigacluster staging

Staging only: one VM on server10, synthetic data, no customer traffic. Production stays blocked
until HA timing, PBS backups (Ticker #79) and monitoring (#77) are fixed. Leave `relay.person.ai`,
VM103/104 (Dokploy), the Gateway, capture and StarNet guests alone.

## What runs where

| Piece | Where |
|---|---|
| Orchestrator, Postgres 17, Valkey 8 | Docker Compose on the staging VM (`/opt/personai`). Only the orchestrator port is published, on the VM's LAN IP. |
| TLS + public names | Nginx Proxy Manager on VM200: `staging-api`, `staging-relay`, `staging-mcp.person.ai` → VM:8080 (`npm-advanced.conf`) |
| DNS | Cloudflare, three proxied records to the existing ingress |
| Images | `ghcr.io/lakeholdings/personai-orchestrator`, deployed by immutable digest only |
| Deploys | `.github/workflows/deploy-staging.yml` on every push to main: test → build/push → Tailscale (workload identity) → SSH as `paideploy` → `personai-deploy deploy <digest>` |

## One-time setup (server team)

1. Create the VM on server10: Ubuntu 24.04, 4 vCPU, 8 GiB, 80 GiB on `ceph-ssd`, private LAN only. Include it in the nightly PBS job.
2. Make a deploy key pair (`ssh-keygen -t ed25519 -N '' -f personai-staging-deploy`). The private half goes only into the GitHub `staging` environment secret `STAGING_DEPLOY_SSH_KEY`.
3. On the VM: `sudo ./setup-vm.sh <vm-lan-ip> "$(cat personai-staging-deploy.pub)"`, then fill `/etc/personai/{postgres,redis,staging}.env` from the secret store, log root in to GHCR with a read-only token, and join Tailscale with `tag:personai-staging`.
4. Tailscale ACL: allow `tag:ci` → `tag:personai-staging:22` and nothing else. Create a federated identity for GitHub (repo `lakeholdings/personai-orchestrator`, branch `main`, scope `auth_keys`, tag `tag:ci`).
5. GitHub repo → Settings → Environments → `staging`: secrets `TS_OAUTH_CLIENT_ID`, `TS_AUDIENCE`, `STAGING_DEPLOY_SSH_KEY`; variables `STAGING_HOST` (the VM's Tailscale name) and `STAGING_KNOWN_HOSTS` (`ssh-keyscan` of that name, checked against the VM's real host key).
6. NPM on VM200: three proxy hosts with Websockets on, Let's Encrypt, Force SSL, and `npm-advanced.conf` in Advanced. Cloudflare: three proxied A records to the existing ingress; set Full (strict) for these names once the origin certs check out.

The deploy job is skipped until `STAGING_HOST` is set, so pushes before setup only build and publish the image.

## Day to day

- Deploy: push to main (or run the workflow by hand).
- Roll back: `ssh paideploy@<host> rollback` (from a tailnet device holding the deploy key), or re-run an older workflow.
- Status: `ssh paideploy@<host> status`. History: `/opt/personai/state/history.log`.
- A failed readiness check rolls back automatically to the previous digest.

The deploy user is not in the `docker` group. Its key is forced to `personai-deploy-ssh`, only works from Tailscale addresses, and can only run `deploy <digest>`, `rollback` or `status`.
