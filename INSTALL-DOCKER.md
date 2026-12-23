# Run the match bot on a server with Docker

This guide installs the match bot as an always-on Docker service on a Linux server, for example
a home server, a NAS that runs Docker, or a VM or container on Proxmox. Postplant then
connects to it over your local network.

For a bot on your own Windows PC, you do not need this guide: Postplant can run the bot itself
(**Settings → Match bot → Run it in Postplant**, see [README.md](README.md)).

## Overview

| Item | Default | Where to set it |
| --- | --- | --- |
| API port | `8730` | `STATUS_PORT` in `.env` |
| Bot settings and secrets | `.env` | the installer writes it |
| Login token and match list | `data/` | fixed |
| Demos | the folder you choose | `DEMOS_FOLDER` in `.env` |
| User that owns `data/` and the demos | the user that runs the installer | `BOT_UID` / `BOT_GID` in `.env` |

Each demo is about 100–300 MB, and the bot never deletes demos. Plan for a few GB each week for
each active player.

## 1. Prepare the server

You need:

- Linux with **Docker Engine** and **Compose v2** (the `docker compose` command, not
  `docker-compose`). The installer can install Docker with the official script if it is missing.
- About 1 CPU core and 512 MB of free memory, plus disk space for the demos.
- Network access to the internet (Steam and Valve's demo servers). No inbound port from the
  internet.

### Proxmox notes

- **VM:** any Debian or Ubuntu VM is fine.
- **LXC container:** Docker needs `nesting=1,keyctl=1` on an unprivileged container
  (*Options → Features*, or `pct set <id> --features nesting=1,keyctl=1`).
- Give the server a fixed IP address (a static IP or a DHCP reservation), so the app can always
  find it.

### Let your user run Docker

Run the installer as a normal user, not with `sudo`. Otherwise root becomes the owner of the
files. The user must be in the `docker` group:

```sh
sudo usermod -aG docker "$USER"
# log out and log in again, then:
docker ps        # must show a list (empty is fine), not "permission denied"
```

The `docker` group gives the same power as root. Add only users that you trust.

## 2. Choose where to keep the demos

Choose this before you install, because it is difficult to move later.

- **Local disk:** set `DEMOS_FOLDER` to a folder on a disk with enough space.
- **A NAS share (NFS):** mount the share on the server, then use a **subfolder** of the mount as
  `DEMOS_FOLDER`. Example `/etc/fstab` line:

  ```
  nas.local:/export/cs2-demos /mnt/cs2-demos nfs defaults,_netdev,nofail,noatime,x-systemd.automount,x-systemd.mount-timeout=30 0 0
  ```

  ```sh
  sudo apt install -y nfs-common
  sudo mkdir -p /mnt/cs2-demos
  sudo systemctl daemon-reload && sudo systemctl restart remote-fs.target
  sudo mkdir /mnt/cs2-demos/demos       # DEMOS_FOLDER=/mnt/cs2-demos/demos
  ```

  If the NAS is off when the server starts, the bot cannot find the subfolder and does not
  start. Thus it never writes demos to the local disk by mistake. When the NAS is on again, run
  `docker compose up -d`.

  **File owner on the NAS:** the container writes as `BOT_UID:BOT_GID`. The NAS must let this
  UID write. Two easy methods:
  - On the NAS, map all requests from this server to one user (for example "Mapall" on TrueNAS,
    `all_squash,anonuid=…,anongid=…` on Linux NFS). Then put that user's UID and GID in
    `BOT_UID` / `BOT_GID`.
  - Or give the server user the same UID on the NAS.

- **An LXC container on Proxmox:** mount the share on the Proxmox host, then pass it into the
  container with a bind mount (`pct set <id> -mp0 /mnt/cs2-demos,mp=/mnt/cs2-demos`). An
  unprivileged container's root is UID 100000 on the host, so a "map all" user on the NAS is the
  simplest method.

## 3. Get the code

```sh
sudo mkdir -p /opt/cs2-match-bot && sudo chown "$USER": /opt/cs2-match-bot
git clone https://github.com/noman1000/cs2-match-bot /opt/cs2-match-bot
cd /opt/cs2-match-bot
```

For a private copy of the repository, use a read-only deploy key or a read-only access token, so
the server cannot push.

## 4. Install

```sh
bash install.sh
```

The script asks for:

1. **The Steam Web API key** (<https://steamcommunity.com/dev/apikey>). The account needs at least
   $5 spent on Steam and the Steam Guard Mobile Authenticator turned on.
2. **The demos folder.** Enter the folder from step 2.
3. **How often to check** (minutes, default 10).

It then writes `.env` (with a random `BOT_TOKEN`), builds the image, and offers to log the bot
account in and to add players. You can skip both and do them from the app later.

After the script, open the bot to your network. Edit `.env`:

```sh
nano .env
```

- Add or change `BIND_ADDRESS=0.0.0.0`. Without it, only the server itself can reach the bot.
- If the demos are on a NAS with a "map all" user, set `BOT_UID` and `BOT_GID` to that user's
  numbers.

Then:

```sh
chmod 600 .env
sudo chown -R "$(grep ^BOT_UID= .env | cut -d= -f2)":"$(grep ^BOT_GID= .env | cut -d= -f2)" data
docker compose up -d
```

### Test

On the server:

```sh
curl -s http://127.0.0.1:8730/health
```

From a Windows PC (in PowerShell, `curl` is a different command, so type `curl.exe`):

```powershell
curl.exe -s http://<server IP>:8730/health
```

The answer must be `{"ok":true,"connected":false}`. `connected` changes to `true` after the bot
account logs in.

## 5. Connect the app

In Postplant: **Settings → Match bot → Connect to a bot**.

- Address: `http://<server IP>:8730`
- Token: the `BOT_TOKEN` value from `.env` (`grep ^BOT_TOKEN= .env`)

Then log the bot account in (password and Steam Guard code) and follow players from the panel.

Run only one bot for each bot account. Two bots on the same Steam account log each other out.

## 6. Security

- **Keep it on your local network.** Do not forward port 8730 on your router and do not put it
  behind a public reverse proxy. A VPN into your home network is fine.
- **The connection is encrypted** with a key made from `BOT_TOKEN`, on the same address and port, if
  Postplant is newer than 0.10.16 and the token has at least 24 characters (the installer's has 48).
  There are no certificates. Older versions of Postplant still connect without encryption; set
  `REQUIRE_ENCRYPTION=1` in `.env` to refuse them. Leave it off if you reach the bot through an HTTPS
  proxy.
- **Change the token if others could have read it**, for example from an older, unencrypted
  connection: put a new one in `.env` (`openssl rand -hex 24`), run `docker compose up -d`, and enter
  it in Postplant.
- **The container is locked down:** read-only except for `data/` and the demos folder, no Linux
  capabilities, not root. The bot only downloads demos from Valve's replay servers.
- **Secrets:**
  - `.env` holds the Steam Web API key and `BOT_TOKEN`.
  - `data/refresh-token` is a full login to the bot account for about 200 days (the bot renews it).
    Set `LOGIN_KEY` in `.env` to encrypt it and the codes in `state.json`, which helps if `data/` is copied without `.env`.
  - `data/state.json` holds the followed players' match history authentication codes.

  Keep these files private (`chmod 600 .env`, `chmod 700 data`; run `install.sh` again to do it).
  Installers before December 2026 left `.env` readable for every user on the server. Keep the key and the token in a password
  manager too.

## 7. Backups

| What | How |
| --- | --- |
| `.env` and `data/` | Include this folder (`/opt/cs2-match-bot`) in your server or VM backup. These files are small. Without them, you must log in and add every player again. |
| Demos | Use snapshots or backups on the NAS or disk that holds them. Valve deletes demos after a few weeks, so the bot cannot download an old demo again. |

Note: if the demos are on an NFS mount inside a VM, a backup of the VM (for example Proxmox
vzdump) does **not** include them.

## 8. Monitoring

`GET /health` needs no token and returns:

```json
{"ok":true,"connected":true,"encryption":true}
```

- `ok` shows that the bot is running.
- `encryption` shows that Postplant can encrypt its connection to the bot.
- `connected` shows that the bot account is logged in to Steam. If it stays `false`, the bot
  cannot get demo links. Log it in again.

Any uptime tool that can check an HTTP body can watch it (Uptime Kuma, Prometheus blackbox
exporter, and others). Alert when the body does not contain `"connected":true` for about 15
minutes, because short reconnects are normal.

Example for the Prometheus blackbox exporter:

```yaml
# blackbox.yml, under modules:
  http_cs2bot:
    prober: http
    timeout: 5s
    http:
      valid_status_codes: [200]
      fail_if_body_not_matches_regexp:
        - '"connected":\s*true'
```

```yaml
# prometheus.yml, under scrape_configs:
  - job_name: cs2-match-bot
    metrics_path: /probe
    params:
      module: [http_cs2bot]
    static_configs:
      - targets: ['http://<server IP>:8730/health']
    relabel_configs:
      - source_labels: [__address__]
        target_label: __param_target
      - source_labels: [__param_target]
        target_label: instance
      - target_label: __address__
        replacement: 127.0.0.1:9115    # the blackbox exporter
```

Alert on `probe_success{job="cs2-match-bot"} < 1` for 15 minutes.

## 9. Everyday operations

Run these in the `match-bot` folder:

```sh
docker compose logs -f                      # what the bot does
docker compose ps                           # is it running?
docker compose run --rm match-bot login     # log the bot account in again (or use the app)
docker compose down                         # stop
docker compose up -d                        # start
```

### Update

```sh
git pull
docker compose up -d --build
docker image prune -f                       # remove the old image
```

`.env`, `data/` and the demos stay as they are.

### Disk space

The bot never deletes demos. Check the free space from time to time:

```sh
df -h "$(grep ^DEMOS_FOLDER= .env | cut -d= -f2-)"
```

## 10. Troubleshooting

| Problem | Cause and fix |
| --- | --- |
| Installer: "Docker is installed but not running, or your user can't use it" | Run `systemctl is-active docker`. If it shows `active`, your user is not in the `docker` group: see step 1. Do not run the installer with `sudo`. |
| The app cannot connect, but `curl` on the server works | `BIND_ADDRESS` is not `0.0.0.0`, or you did not run `docker compose up -d` after the change. Also look for a firewall on the server. |
| `curl` in PowerShell asks for "Uri" | Use `curl.exe`. |
| The app says the token is wrong | Copy `BOT_TOKEN` from `.env` again. Make sure that there are no spaces. |
| `connected` stays `false` | Log the bot account in again from the app. Steam Guard codes are valid only for a short time. |
| The container does not start after a reboot | The demos folder is not there (the NAS is off or not mounted). Mount it, then `docker compose up -d`. |
| "Permission denied" on the demos folder or `data/` | `BOT_UID`/`BOT_GID` do not match the owner. Do `ls -ln` on both folders, and correct `.env` or the owner. |
| The bot logs in and out again and again | Another bot (or the app's built-in bot) uses the same bot account. Run only one. |

## Moving from the CS2 2D Viewer's copy

The bot used to live in the `match-bot` folder of `TimHyatt707/cs2-2d-viewer`, as the
`cs2v-match-bot` container. To move a running bot here without logging it in again:

```sh
cd /opt/cs2-2d-viewer/match-bot && docker compose down
sudo mkdir -p /opt/cs2-match-bot && sudo chown "$USER": /opt/cs2-match-bot
git clone https://github.com/noman1000/cs2-match-bot /opt/cs2-match-bot
cp -a /opt/cs2-2d-viewer/match-bot/.env /opt/cs2-2d-viewer/match-bot/data /opt/cs2-match-bot/
cd /opt/cs2-match-bot && docker compose up -d --build
```

`.env` keeps the API key, demos folder and `BOT_TOKEN`, so Postplant stays connected; `data/` keeps
the login token, the followed players and the match list, so nothing is downloaded twice. The
container is now called `cs2-match-bot`. If something deploys the bot for you (Ansible, a script),
point it at the new repository and folder, and have it run `docker compose up -d --build` so an
update rebuilds the image.
