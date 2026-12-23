#!/usr/bin/env bash
# Sets up the CS2 match bot on Linux or macOS: checks Docker, writes .env, logs the bot account in,
# adds your player, and starts the bot. Safe to run again: it keeps what is already set up.
#
#   bash install.sh
set -euo pipefail
cd "$(dirname "$0")"

ask() { # ask "question" [default]
  local answer
  if [ -n "${2:-}" ]; then read -r -p "$1 [$2]: " answer; else read -r -p "$1: " answer; fi
  answer="$(echo "$answer" | xargs)"
  echo "${answer:-${2:-}}"
}

echo
echo "== CS2 match bot setup =="
echo
echo "The match bot runs in Docker, so Docker must be installed and running whenever you want new"
echo "matches downloaded. This script checks for it and can install it on Linux."
echo

# 1. Docker
if ! command -v docker >/dev/null 2>&1; then
  echo "Docker is not installed."
  if [ "$(uname -s)" = "Linux" ] && [ "$(ask 'Install Docker now with the official script from get.docker.com? (y/n)' y)" = "y" ]; then
    curl -fsSL https://get.docker.com | sudo sh
    sudo usermod -aG docker "$USER" || true
    echo "Docker is installed. Log out and back in (so your user can run docker), then run this script again."
  else
    echo "Install Docker (https://docs.docker.com/get-docker/) and run this script again."
  fi
  exit 1
fi
if ! docker info >/dev/null 2>&1; then
  echo "Docker is installed but not running, or your user can't use it. Start Docker (or add yourself to the docker group) and run this script again."
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "This needs Docker Compose v2 (the 'docker compose' command). Update Docker and run this script again."
  exit 1
fi

# 2. Settings. Only this user may read .env and data/: they hold the API key, bot token and Steam login.
old_umask="$(umask)"
umask 077
if [ -f .env ]; then
  echo "Keeping the existing settings in .env (delete it to start over)."
else
  echo "The bot needs a Steam Web API key: https://steamcommunity.com/dev/apikey"
  echo "(The account needs at least \$5 spent on Steam and the Steam Guard Mobile Authenticator on; your main account is fine.)"
  key="$(ask 'Steam Web API key')"
  if ! [[ "$key" =~ ^[0-9A-Fa-f]{32}$ ]]; then echo "That does not look like a Steam Web API key (32 hex characters)."; exit 1; fi
  folder="$(ask 'Folder to save demos in' "$HOME/CS2 Match Demos")"
  minutes="$(ask 'Check for new matches every how many minutes' 10)"
  cat > .env <<EOF
STEAM_API_KEY=$key
DEMOS_FOLDER=$folder
POLL_MINUTES=$minutes
STATUS_PORT=8730
BOT_UID=$(id -u)
BOT_GID=$(id -g)
EOF
  echo "Saved settings to .env."
fi
# The app connects to the bot with this token. Older setups have none yet: add one.
if ! grep -q '^BOT_TOKEN=.' .env; then
  token="$(head -c 24 /dev/urandom | od -An -tx1 | tr -d ' \n')"
  grep -v '^BOT_TOKEN=' .env > .env.tmp || true
  echo "BOT_TOKEN=$token" >> .env.tmp
  mv .env.tmp .env
  echo "Made a bot token for Postplant."
fi
demos_folder="$(grep '^DEMOS_FOLDER=' .env | cut -d= -f2- || true)"
demos_folder="${demos_folder:-./demos}"
mkdir -p data
chmod 600 .env
chmod 700 data 2>/dev/null || echo "Couldn't make data/ private; check who owns it."
umask "$old_umask"
mkdir -p "$demos_folder"

# 3. Build
echo
echo "Building the bot (the first time takes a minute)..."
docker compose build

# 4. Log the bot account in once
if [ -f data/refresh-token ]; then
  echo "The bot account is already logged in."
else
  echo
  echo "Now log in with the account the bot should use. An alt is best; your main works too"
  echo "(see README: the bot steps aside while you play, but its saved login token is a full login)."
  docker compose run --rm match-bot login
fi

# 5. Players
while [ "$(ask $'\nAdd a player to follow? (y/n)' y)" = "y" ]; do
  docker compose run --rm match-bot add-player || true
done

# 6. Start
docker compose up -d
port="$(grep '^STATUS_PORT=' .env | cut -d= -f2- || true)"
bind="$(grep '^BIND_ADDRESS=' .env | cut -d= -f2- || true)" # not in every .env
host=127.0.0.1
if [ "$bind" = "0.0.0.0" ]; then host="$(hostname -I 2>/dev/null | awk '{print $1}')"; host="${host:-this-server}"; fi
echo
echo "The bot is running, and starts again whenever Docker starts."
echo "New demos are saved to: $(cd "$demos_folder" && pwd)"
echo
echo "To connect Postplant, open Settings -> Match bot -> Connect to a bot and enter:"
echo "  Address: http://$host:${port:-8730}"
echo "  Token:   $(grep '^BOT_TOKEN=' .env | cut -d= -f2-)"
echo
echo "Log: docker compose logs -f    Stop: docker compose down"
