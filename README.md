# CS2 match bot

Downloads your CS2 matchmaking demos (Premier and competitive) as soon as Valve has them,
into a folder the CS2 2D Viewer watches. You run it yourself, in Docker, with a Steam bot account.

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
- **A Steam Web API key** from <https://steamcommunity.com/dev/apikey>. Any account that has spent
  at least $5 on Steam can make one; your main account's key is fine (it only reads match history).
- **The bot account's** name and password, and its Steam Guard code once (or approve it in the Steam app).
- **For each player to follow** (you, and friends if they agree):
  - their SteamID64 (17 digits, `7656…`; [steamid.io](https://steamid.io) finds it from a profile link)
  - their **match history authentication code**, from
    [Steam Support → CS2 → match history](https://help.steampowered.com/en/wizard/HelpWithGameIssue/?appid=730&issueid=128)
    (looks like `AAAA-AAAAA-AAAA`)
  - the **share code** of one recent match: in CS2, Watch → Your Matches, pick a match, copy the
    share link (looks like `CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx`)

## Install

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
kept, in `data/refresh-token`), adds players, and starts the bot. It's safe to run again.

Then, in the CS2 2D Viewer app, click **Add folder** and choose the demos folder.

## Everyday use

Run these in this folder:

```sh
docker compose logs -f                                # what the bot is doing
docker compose run --rm match-bot add-player          # follow another player
docker compose run --rm match-bot remove-player       # stop following one
docker compose run --rm match-bot backfill            # also fetch older matches (asks for one share code)
docker compose exec match-bot node src/main.ts list   # players and recent matches
docker compose run --rm match-bot login               # log in again (new token is picked up live)
docker compose down                                   # stop the bot
docker compose up -d --build                          # start it again / after updating
```

The status page at <http://127.0.0.1:8730/status> (this computer only) shows the same as `list`, as
JSON; `/health` answers 200 while the bot is connected to CS2.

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
To fetch older ones, run `backfill` and paste the share code of an older match. Steam checks which
followed player it belongs to; the bot then downloads that match and every one after it, skipping
those it already has, while new matches keep arriving as usual. Valve deletes demos after a few
weeks, so anything older is marked expired. Sites like Leetify and csstats.gg show share codes on
their match pages.

Settings are in `.env` (see `.env.example`): `STEAM_API_KEY`, `DEMOS_FOLDER`, `POLL_MINUTES`,
`STATUS_PORT`. `data/` holds the login token and the auth codes: keep it private.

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
| `src/poll.ts` | One pass: find new matches, fetch links, download, retry rules |
| `src/download.ts` | Streams a demo through bzip2 into `<name>.dem.part`, then renames it |
| `src/inbox.ts` | `add-player` / `remove-player` requests, applied by the running bot |
| `src/status.ts` | The localhost status page |
| `src/main.ts` | Commands: `run`, `login`, `add-player`, `remove-player`, `backfill`, `list` |
