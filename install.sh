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

# 2. Settings
if [ -f .env ]; then
  echo "Keeping the existing settings in .env (delete it to start over)."
else
  echo "The bot needs a Steam Web API key: https://steamcommunity.com/dev/apikey"
  echo "(Any Steam account that has spent at least \$5 can make one; your main account is fine.)"
  key="$(ask 'Steam Web API key')"
  if ! [[ "$key" =~ ^[0-9A-Fa-f]{32}$ ]]; then echo "That does not look like a Steam Web API key (32 hex characters)."; exit 1; fi
  folder="$(ask 'Folder to save demos in' "$HOME/CS2 Match Demos")"
  minutes="$(ask 'Check for new matches every how many minutes' 10)"
  umask 077
  cat > .env <<EOF
STEAM_API_KEY=$key
DEMOS_FOLDER=$folder
POLL_MINUTES=$minutes
STATUS_PORT=8730
BOT_UID=$(id -u)
BOT_GID=$(id -g)
EOF
  umask 022
  echo "Saved settings to .env."
fi
demos_folder="$(grep '^DEMOS_FOLDER=' .env | cut -d= -f2-)"
demos_folder="${demos_folder:-./demos}"
mkdir -p data "$demos_folder"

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
echo
echo "The bot is running and starts again with Docker."
echo "New demos are saved to: $(cd "$demos_folder" && pwd)"
echo "In the CS2 2D Viewer app, click \"Add folder\" and choose that folder; matches then show up on their own."
echo "Status: http://127.0.0.1:8730/status    Log: docker compose logs -f    Stop: docker compose down"
