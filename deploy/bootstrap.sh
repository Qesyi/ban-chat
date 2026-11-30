#!/usr/bin/env bash
# One-command setup for a FRESH Ubuntu 22.04/24.04 server (Oracle, Hetzner, DigitalOcean, ...).
#   sudo git clone https://github.com/Qesyi/ban-chat.git /opt/ban
#   cd /opt/ban && sudo bash deploy/bootstrap.sh your.domain
# Safe to run twice: it only adds what is missing and never overwrites .env.prod.
# Set USE_PREBUILT=1 to download ready-made images from GitHub instead of building on this server.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DOMAIN="${1:-}"
[ "$(id -u)" -eq 0 ] || { echo "Run it with sudo:  sudo bash deploy/bootstrap.sh your.domain" >&2; exit 1; }
[ -n "$DOMAIN" ] || { echo "Usage:  sudo bash deploy/bootstrap.sh your.domain" >&2; exit 1; }
export DEBIAN_FRONTEND=noninteractive
say() { printf '\n==> %s\n' "$*"; }

say "1/8 System packages"
apt-get update -y
apt-get install -y ca-certificates curl gnupg git cron openssl unattended-upgrades fail2ban

say "2/8 Docker"
if ! command -v docker >/dev/null 2>&1; then
  install -m 0755 -d /etc/apt/keyrings
  # shellcheck disable=SC1091
  . /etc/os-release
  curl -fsSL "https://download.docker.com/linux/${ID}/gpg" -o /etc/apt/keyrings/docker.asc
  chmod a+r /etc/apt/keyrings/docker.asc
  echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
    > /etc/apt/sources.list.d/docker.list
  apt-get update -y
  apt-get install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
fi
systemctl enable --now docker

say "3/8 Swap (a safety net on small servers)"
mem_mb="$(awk '/MemTotal/ {print int($2/1024)}' /proc/meminfo)"
if [ "$mem_mb" -lt 3000 ] && ! swapon --show | grep -q .; then
  fallocate -l 2G /swapfile
  chmod 600 /swapfile
  mkswap /swapfile
  swapon /swapfile
  grep -q '^/swapfile' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
fi

say "4/8 Firewall: allow web traffic (80, 443)"
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 443/udp
fi
# Oracle's Ubuntu images use plain iptables with a REJECT rule that comes before anything we add.
# (Docker-published ports usually bypass it, but opening them is harmless and avoids surprises.)
if command -v iptables >/dev/null 2>&1; then
  reject_line="$(iptables -L INPUT --line-numbers -n | awk '$2=="REJECT" {print $1; exit}')"
  if [ -n "${reject_line:-}" ]; then
    for rule in "tcp 80" "tcp 443" "udp 443"; do
      # shellcheck disable=SC2086
      set -- $rule
      if ! iptables -C INPUT -p "$1" --dport "$2" -j ACCEPT 2>/dev/null; then
        iptables -I INPUT "$reject_line" -p "$1" --dport "$2" -j ACCEPT
        reject_line=$((reject_line + 1))
      fi
    done
    echo iptables-persistent iptables-persistent/autosave_v4 boolean true | debconf-set-selections
    echo iptables-persistent iptables-persistent/autosave_v6 boolean true | debconf-set-selections
    apt-get install -y iptables-persistent netfilter-persistent
    netfilter-persistent save
  fi
fi

say "5/8 Automatic security updates"
dpkg-reconfigure -f noninteractive unattended-upgrades || true

say "6/8 Settings file (.env.prod, secrets are generated here and never leave this server)"
ENV_FILE="$ROOT/.env.prod"
if [ -f "$ENV_FILE" ]; then
  echo ".env.prod already exists: leaving it untouched"
else
  ( umask 077
    cat > "$ENV_FILE" <<EOF
POSTGRES_USER=chat
POSTGRES_PASSWORD=$(openssl rand -hex 24)
POSTGRES_DB=chat
JWT_SECRET=$(openssl rand -hex 32)
CLIENT_ORIGIN=https://${DOMAIN}
SITE_ADDRESS=${DOMAIN}
# Off-site backups (optional, see docs/DEPLOY.md): an rclone destination such as  b2crypt:ban-backups
BACKUP_REMOTE=
EOF
  )
fi
if [ "${USE_PREBUILT:-0}" = "1" ] && ! grep -q '^BAN_SERVER_IMAGE=' "$ENV_FILE"; then
  {
    echo "BAN_SERVER_IMAGE=ghcr.io/qesyi/ban-chat-server:latest"
    echo "BAN_CADDY_IMAGE=ghcr.io/qesyi/ban-chat-caddy:latest"
  } >> "$ENV_FILE"
fi

say "7/8 DNS check"
server_ip="$(curl -4 -fsS --max-time 5 https://ifconfig.me 2>/dev/null || true)"
dns_ip="$(getent ahostsv4 "$DOMAIN" 2>/dev/null | awk '{print $1; exit}' || true)"
if [ -n "$server_ip" ] && [ "$server_ip" != "$dns_ip" ]; then
  echo "WARNING: $DOMAIN points to '${dns_ip:-nothing}' but this server's address is $server_ip."
  echo "         HTTPS will not work until the DNS A record points here (it can take a few minutes to spread)."
fi

say "8/8 Nightly backup schedule (03:17 server time) and first start"
cat > /etc/cron.d/ban-backup <<EOF
17 3 * * * root cd $ROOT && bash deploy/backup.sh >> /var/log/ban-backup.log 2>&1
EOF
chmod 644 /etc/cron.d/ban-backup
cd "$ROOT"
SKIP_GIT=1 bash deploy/update.sh

echo
echo "Done. Open https://${DOMAIN}"
echo "Next: read docs/DEPLOY.md (off-site backups, SSH hardening, updating)."
