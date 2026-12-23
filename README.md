# CS2 match bot

Downloads your CS2 matchmaking demos (Premier and competitive) as soon as Valve has them, with a
Steam bot account you run yourself. [Postplant](https://github.com/TimHyatt707/Postplant) can run
this bot inside the app, or connect to one running in Docker on a server or PC.

## Why it needs a bot account

Finding new matches only needs the Steam Web API. But only CS2's Game Coordinator can turn a
match into a demo download link, and it only talks to a Steam account that is logged in and
"playing" CS2. Leetify and similar sites run bot accounts for exactly this. A browser can't do it.

The bot stays invisible (offline) and only "plays" CS2 for the few seconds it takes to fetch a
demo link (about a minute each time it finds new matches). If a game is running on the account, the bot
never kicks it: it waits until the game closes. So it can run on:

- **An alt or a new account** (recommended). CS2 is free, and the login step adds it to the library.
- **Your main account.** It works, with two catches:
  - If you launch a game in exactly the minute the bot is fetching links, Steam asks whether to
    disconnect the "other computer". Choosing yes is fine: the bot backs off and tries again later.
  - `data/refresh-token` is a full login to the account for about 200 days. On a main with skins,
    anyone who copies that file could log in as you (trades still need your mobile authenticator).
    Keep the bot on a computer only you use, and run `login` on another account if in doubt.

## What you need

- **Docker**: Docker Desktop on Windows/macOS, Docker Engine with Compose v2 on Linux.
  The installer offers to install it.
- **A Steam Web API key** from <https://steamcommunity.com/dev/apikey>. The account
  needs at least $5 spent on Steam **and** the Steam Guard Mobile Authenticator turned on (in the
  Steam mobile app). Your main account's key is fine (it only reads match history).
- **The bot account's** name and password, and a Steam Guard code once (from its email, or from
  the Steam mobile app's authenticator if it has one).
- **For each player to follow** (you, and friends if they agree):
  - their SteamID64 (17 digits, `7656…`; [steamid.io](https://steamid.io) finds it from a profile link)
  - their **match history authentication code**, from
    [Steam Support → CS2 → match history](https://help.steampowered.com/en/wizard/HelpWithGameIssue/?appid=730&issueid=128)
    (looks like `AAAA-AAAAA-AAAA`)
  - the **share code** of one recent match: in CS2, Watch → Your Matches, pick a match, copy the
    share link (looks like `CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx`)

## Install

### Inside Postplant (Windows, no Docker)

Postplant carries this bot and Node's runtime and can run the bot itself: open **Settings → Match
bot → Run it in Postplant**, enter the Steam Web API key, then log the bot account in and follow
players there. It runs while Postplant is open (including in the tray) and listens on 127.0.0.1
only. Demos go to Postplant's own folder and are picked up by its watcher.

Without the `bzip2` command (Windows), demos are unpacked in JavaScript: about twice as slow
(~20 s for a 200 MB demo), same result.

### In Docker (always on; servers and PCs)

Use the install script below. Postplant then connects to it with **Settings → Match bot → Connect
to a bot**.

Run only one bot per bot account: two bots logged in to the same Steam account keep logging each
other out.

### With the install script (Windows, Linux, macOS; servers)

Windows (PowerShell, in this folder):

```powershell
powershell -ExecutionPolicy Bypass -File install.ps1
```

Linux or macOS:

```sh
bash install.sh
```

The script checks Docker, asks for the API key and where to save demos, builds the image, logs the
bot account in (password and Steam Guard are asked inside the container; only a login token is
kept, in `data/refresh-token`), adds players, and starts the bot. It's safe to run again. You can
also skip its login and player steps and do both from the app afterwards.

At the end it prints the bot's **address and token**. In Postplant, open **Settings → Match bot →
Connect to a bot** and enter them: Postplant then downloads new demos from the bot, and can log the
bot account in, follow players and fetch older matches. (Or add the demos folder as a demo folder
in Postplant; new demos show up there too.)

## Everyday use

Run these in this folder:

```sh
docker compose logs -f                                # what the bot is doing
docker compose run --rm match-bot add-player          # follow another player
docker compose run --rm match-bot remove-player       # stop following one
docker compose run --rm match-bot backfill            # also fetch older matches (asks for one share code)
docker compose exec match-bot node src/main.ts list   # players and recent matches
docker compose run --rm match-bot login               # log in again (or from the app; picked up live)
docker compose down                                   # stop the bot
docker compose up -d --build                          # start it again / after updating
```

Everything here can also be done from Postplant's **Match bot** settings.

### Running it on a server

Full step-by-step guide (storage, NAS shares, backups, monitoring, updates, moving from the 2D
viewer's copy): [INSTALL-DOCKER.md](INSTALL-DOCKER.md).

Run the installer on the server (Linux: `install.sh`), then set `BIND_ADDRESS=0.0.0.0` in `.env` and
run `docker compose up -d`, so other computers on your network can reach the bot. In the app, use
the server's address, e.g. `http://192.168.1.20:8730`, and the token from `.env`. Every request needs
the token, and Postplant encrypts the connection with it; don't forward the port to the internet. More in
[Security](INSTALL-DOCKER.md#6-security).

### Updating

On Windows, Linux or macOS, in this folder:

```sh
git pull
docker compose up -d --build
```

Settings, login, players and demos stay. Postplant needs no change.

### API

The app talks to the bot over HTTP on `STATUS_PORT` (default 8730). Every route but `/health`
needs `Authorization: Bearer <BOT_TOKEN>`; see `src/api.ts` for the list. Auth codes and the
Steam API key never appear in any answer.

## How it works

Every `POLL_MINUTES` (default 10) the bot:

1. asks the Steam Web API (`GetNextMatchSharingCode`) for each player's share codes newer than the
   last one it knows;
2. asks the Game Coordinator for each new match's details, which include the demo link
   (`http://replayNNN.valve.net/730/….dem.bz2`);
3. downloads and unpacks it to `<date>_<time>_<match id>.dem` in the demos folder, dated to when
   the match was played.

A match whose demo isn't ready yet is retried with growing gaps for about a day. Valve deletes demos
after a few weeks, so a match found later than that is marked expired. Two followed friends in the
same match share one download. Demos are about 100–300 MB each and are never deleted by the bot.

### Older matches

The bot only walks forward from the share code it was given, so it starts with your latest match.
A demo that's already in the demos folder isn't downloaded again, even if the bot was set up anew;
`OTHER_DEMO_DIRS` can name more folders to check, such as CS2's own `replays` (Postplant sets it).
To fetch older ones, run `backfill` and paste the share code of an older match. Steam checks which
followed player it belongs to; the bot then downloads that match and every one after it, skipping
those it already has, while new matches keep arriving as usual. Valve deletes demos after a few
weeks, so anything older is marked expired. Sites like Leetify and csstats.gg show share codes on
their match pages.

Settings are in `.env` (see `.env.example`): `STEAM_API_KEY`, `DEMOS_FOLDER`, `POLL_MINUTES`,
`STATUS_PORT`, `BOT_TOKEN`, `BIND_ADDRESS`, `LOGIN_KEY`. `data/` holds the login token and the auth codes:
keep it private. With `LOGIN_KEY` set, both are encrypted with it. Postplant sets one for the bot
it runs itself.

## Development

Plain Node 22.18+ running TypeScript directly (no build step):

```sh
npm install
npm test           # unit tests (the download test needs bzip2 on PATH)
npm run typecheck
DATA_DIR=./data DEMOS_DIR=./demos STEAM_API_KEY=… node src/main.ts run
```

| File | What it does |
| --- | --- |
| `src/steam-api.ts` | Share code checks and decoding; `GetNextMatchSharingCode` |
| `src/gc.ts` | Bot account session and Game Coordinator requests (steam-user, globaloffensive) |
| `src/login-token.ts` | Saves and reads the Steam login token, encrypted when there's a `LOGIN_KEY` |
| `src/poll.ts` | One pass: find new matches, fetch links, download, retry rules |
| `src/download.ts` | Streams a demo through bzip2 into `<name>.dem.part`, then renames it |
| `src/inbox.ts` | `add-player` / `remove-player` requests, applied by the running bot |
| `src/api.ts` | The HTTP API the app uses (token-checked) |
| `src/actions.ts` | Following a player and starting a backfill, shared by commands and API |
| `src/demo-header.ts` | Reads the map name from a saved demo |
| `src/main.ts` | Commands: `run`, `login`, `add-player`, `remove-player`, `backfill`, `list` |

## License

MIT, see [LICENSE](LICENSE).
