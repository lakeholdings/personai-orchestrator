#!/usr/bin/env bash
# One-time setup of the orchestrator staging VM (Ubuntu 24.04 on server10). Run as root by the
# server team, from a checkout of this folder. Safe to re-run. It never prints secret values.
#
#   sudo ./setup-vm.sh <vm-lan-ip> "<deploy public key>"
#
# Afterwards, by hand (values from the secret store, not from chat or tickets):
#   /etc/personai/postgres.env  POSTGRES_USER=personai POSTGRES_DB=personai_orchestrator POSTGRES_PASSWORD=...
#   /etc/personai/redis.env     REDIS_PASSWORD=...
#   /etc/personai/staging.env   see staging.env.example
#   root's GHCR pull login:     docker login ghcr.io -u <bot> --password-stdin   (read:packages token only)
#   Tailscale:                  tailscale up --advertise-tags=tag:personai-staging --ssh=false
set -euo pipefail
[[ $EUID -eq 0 ]] || { echo "run as root" >&2; exit 1; }
LAN_IP="${1:?vm LAN ip}"; PUBKEY="${2:?deploy public key}"
HERE="$(cd "$(dirname "$0")" && pwd)"
DEPLOY_USER=paideploy

# Packages: Docker from Docker's own repo, curl, Tailscale.
if ! command -v docker >/dev/null; then
  apt-get update -q && apt-get install -yq ca-certificates curl
  install -m 0755 -d /etc/apt/keyrings
  curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release; echo "$VERSION_CODENAME") stable" > /etc/apt/sources.list.d/docker.list
  apt-get update -q && apt-get install -yq docker-ce docker-ce-cli containerd.io docker-compose-plugin
fi
command -v tailscale >/dev/null || curl -fsSL https://tailscale.com/install.sh | sh

# Files: root-owned, so the deploy user can't change what it runs.
install -d -m 0755 -o root -g root /opt/personai /opt/personai/state
install -d -m 0700 -o root -g root /etc/personai
install -m 0644 -o root -g root "$HERE/compose.yml" /opt/personai/compose.yml
printf 'ORCH_BIND=%s\n' "$LAN_IP" > /opt/personai/.env; chmod 0644 /opt/personai/.env
install -m 0755 -o root -g root "$HERE/personai-deploy" /usr/local/sbin/personai-deploy
install -m 0755 -o root -g root "$HERE/personai-deploy-ssh" /usr/local/sbin/personai-deploy-ssh
for f in postgres.env redis.env staging.env; do [[ -e /etc/personai/$f ]] || install -m 0600 -o root -g root /dev/null /etc/personai/$f; done

# Deploy user: no shell use, not in the docker group, one sudo rule, one forced-command key.
id "$DEPLOY_USER" >/dev/null 2>&1 || useradd --system --create-home --shell /bin/bash "$DEPLOY_USER"
gpasswd -d "$DEPLOY_USER" docker >/dev/null 2>&1 || true
echo "$DEPLOY_USER ALL=(root) NOPASSWD: /usr/local/sbin/personai-deploy" > /etc/sudoers.d/personai-deploy
chmod 0440 /etc/sudoers.d/personai-deploy; visudo -cf /etc/sudoers.d/personai-deploy >/dev/null
install -d -m 0700 -o "$DEPLOY_USER" -g "$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh"
echo "restrict,from=\"100.64.0.0/10\",command=\"/usr/local/sbin/personai-deploy-ssh\" $PUBKEY" > "/home/$DEPLOY_USER/.ssh/authorized_keys"
chown root:"$DEPLOY_USER" "/home/$DEPLOY_USER/.ssh/authorized_keys"; chmod 0640 "/home/$DEPLOY_USER/.ssh/authorized_keys"

# sshd: key only, no forwarding or TTY. The key itself only works from Tailscale addresses (from= above).
cat > /etc/ssh/sshd_config.d/50-personai-deploy.conf <<CONF
Match User $DEPLOY_USER
    AuthenticationMethods publickey
    AllowTcpForwarding no
    X11Forwarding no
    PermitTTY no
CONF
sshd -t && systemctl reload ssh

echo "Setup done. Next: fill the three files in /etc/personai, log root in to GHCR, join Tailscale with tag:personai-staging."
