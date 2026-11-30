# Deployment runbook

The whole app runs from `docker-compose.prod.yml` on **any Ubuntu 22.04 / 24.04 server** (x86 or ARM):
Caddy (HTTPS + the React app), the Fastify server, a one-shot migration job, PostgreSQL and Redis.
The host does not matter, so Oracle Cloud, a cheap VPS or anything else can be swapped in.

CI proves the important parts on every push: the stack builds, a user can register and log in through
Caddy, the WebSocket upgrades, and a **backup → disaster → restore drill** brings the data back.

## 1. Rebuild everything on a fresh server (about 30 minutes)

1. Create an Ubuntu server (2 GB RAM or more is comfortable; 1 GB works with the swap the script adds,
   but use prebuilt images, see section 4). Note its public IP. Make sure ports 80 and 443 are reachable
   (cloud firewall / security list).
2. Point DNS at it (section 2).
3. SSH in and run:

```bash
sudo apt-get update && sudo apt-get install -y git
sudo git clone https://github.com/Qesyi/ban-chat.git /opt/ban
cd /opt/ban
sudo bash deploy/bootstrap.sh ban.ameeraqasyah.dev      # add  USE_PREBUILT=1  in front to skip compiling
```

`bootstrap.sh` installs Docker, adds swap on small machines, opens the web ports, turns on automatic
security updates, generates **new random secrets** into `/opt/ban/.env.prod` (permissions 600; it never
overwrites an existing file), installs the nightly backup job and starts the stack. Caddy then gets the
HTTPS certificate by itself. Open `https://ban.ameeraqasyah.dev`.

4. To bring the old data back, follow section 5 ("Restore on a new server").

## 2. DNS at Namecheap

Namecheap → **Domain List** → *Manage* next to `ameeraqasyah.dev` → **Advanced DNS** → **Add New Record**:

| Type | Host | Value | TTL |
|---|---|---|---|
| A Record | `ban` | the server's public IPv4 address | Automatic |

Check from your PC: `nslookup ban.ameeraqasyah.dev` should print the server's IP (can take a few minutes).
Caddy cannot get a certificate until this is correct.

## 3. Updating the running site

```bash
cd /opt/ban && bash deploy/update.sh
```

Pulls the latest code, rebuilds (or downloads prebuilt images), restarts, waits until the server reports
healthy. Database migrations run automatically (the `migrate` job).

## 4. Prebuilt images (optional, good for small servers)

After CI succeeds on `main`, the **Release images** workflow publishes
`ghcr.io/qesyi/ban-chat-server` and `ghcr.io/qesyi/ban-chat-caddy` for both x86 and ARM.
To use them, run bootstrap with `USE_PREBUILT=1` (or uncomment `BAN_SERVER_IMAGE` / `BAN_CADDY_IMAGE`
in `.env.prod`). **One-time step:** GitHub creates these packages as private. Open your GitHub profile →
**Packages** → each package → *Package settings* → *Change visibility* → **Public**, so servers can
download them without logging in.

## 5. Backups and restore

- **Nightly at 03:17 (server time)** `deploy/backup.sh` dumps the database, checks the file, keeps 14 days
  in `/var/backups/ban` and logs to `/var/log/ban-backup.log`.
- **Local backups die with the server**, so copy them off it. Install rclone
  (`curl https://rclone.org/install.sh | sudo bash`), run `sudo rclone config` and create a remote on
  Backblaze B2 (10 GB free) or Google Drive (15 GB free). The dumps contain every user's data, so also
  create a **crypt** remote on top of it (encrypted before upload), then set in `/opt/ban/.env.prod`:
  `BACKUP_REMOTE=yourcryptremote:ban-backups`. Test it: `sudo bash deploy/backup.sh`.
  **Keep the rclone password somewhere safe, without it the backups cannot be read.**
- **Restore on the same server:** `sudo bash deploy/restore.sh /var/backups/ban/ban-<date>.sql.gz`
  (asks you to type RESTORE; it replaces the current database).
- **Restore on a new server:** run section 1 first, then
  `sudo rclone copy yourcryptremote:ban-backups /tmp/ban-restore --max-age 3d` and
  `sudo bash deploy/restore.sh /tmp/ban-restore/<newest file>`. People will be logged out once, because
  the new server generated a new `JWT_SECRET` (copy the old `.env.prod` over if you want to keep sessions).
- Everything else (code, migrations, config) is in git, so a database backup is all you need to keep.

## 6. Hardening checklist

- **SSH keys only.** Log in with your key in a second terminal to prove it works, then create
  `/etc/ssh/sshd_config.d/99-hardening.conf` containing `PasswordAuthentication no` and run
  `sudo systemctl reload ssh`. (Oracle images already disable passwords.) `fail2ban` is installed by the script.
- Only Caddy publishes ports; Postgres, Redis and the app are reachable only inside the Docker network.
- Security updates install automatically; reboot occasionally (`sudo reboot`), all containers restart by themselves.

## 7. Everyday commands

```bash
cd /opt/ban
docker compose -f docker-compose.prod.yml --env-file .env.prod ps            # what is running
docker compose -f docker-compose.prod.yml --env-file .env.prod logs -f server # live server log
docker inspect -f '{{.State.Health.Status}}' ban-server-1                    # healthy?
```

## Notes on hosts

- **Oracle Cloud Always Free (ARM, 2 OCPU / 12 GB):** free, but Oracle may reclaim an idle Always Free
  machine and capacity can be short. Everything here exists so a replacement takes about 30 minutes.
- **Any paid VPS:** same steps; nothing is host-specific.
- **A home PC:** possible with a tunnel service, but the site is only online while the PC is on.
