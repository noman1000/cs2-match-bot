// CS2 match bot. Commands:
//   run            follow every player and download new demos (the container's default)
//   login          log the bot account in once (asks for password and Steam Guard) and save a token
//   add-player     follow a player: SteamID64, match history auth code, one recent share code
//   remove-player  stop following a player
//   backfill       also download older matches, walking forward from an older share code
//   list           show followed players and recent matches
import fs from "node:fs";
import readline from "node:readline/promises";
import SteamUser from "steam-user";
import { loadConfig, stateFile, tokenFile, type Config } from "./config.ts";
import { Store } from "./store.ts";
import { nextShareCode } from "./steam-api.ts";
import { SteamBot } from "./gc.ts";
import { sealText, writeToken } from "./login-token.ts";
import { downloadDemo, findDemo } from "./download.ts";
import { pollOnce } from "./poll.ts";
import { applyInbox, postToInbox, readInbox } from "./inbox.ts";
import { startApiServer } from "./api.ts";
import { authCodeOf, followPlayer, startBackfill } from "./actions.ts";

const log = (msg: string) => console.log(`${new Date().toISOString()} ${msg}`);

async function main() {
  const [cmd = "run", ...args] = process.argv.slice(2);
  const config = loadConfig();
  fs.mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
  switch (cmd) {
    case "run":
      return run(config);
    case "login":
      return login(config);
    case "add-player":
      return addPlayer(config, args);
    case "remove-player":
      return removePlayer(config, args);
    case "backfill":
      return backfill(config, args);
    case "list":
      return list(config);
    default:
      console.error(`Unknown command "${cmd}". Use run, login, add-player, remove-player, backfill or list.`);
      process.exitCode = 2;
  }
}

async function run(config: Config) {
  if (!config.apiKey) throw new Error("STEAM_API_KEY isn't set. Put it in match-bot/.env (see .env.example).");
  fs.mkdirSync(config.demosDir, { recursive: true });
  const store = new Store(stateFile(config));
  const bot = new SteamBot(tokenFile(config), log, config.loginKey);
  let lastPoll: number | null = null;

  for (const line of applyInbox(config.dataDir, store.state, Date.now())) log(line);
  // Players followed before there was a LOGIN_KEY.
  for (const p of store.state.players) p.authCode = sealText(p.authCode, config.loginKey);
  store.save();
  try {
    bot.start();
  } catch (e) {
    // Stay up: the status page says so, share codes are still followed, and a fresh `login` is picked up.
    log((e as Error).message);
  }
  let running = false;
  const pass = async () => {
    if (running) return;
    running = true;
    try {
      for (const line of applyInbox(config.dataDir, store.state, Date.now())) log(line);
      if (store.state.players.length === 0) {
        log("Not following anyone yet. Follow a player from the app's Match bot panel, or with the add-player command.");
        return;
      }
      const r = await pollOnce({
        state: store.state,
        save: () => store.save(),
        nextCode: async (p, known) => nextShareCode(config.apiKey, p.steamId, authCodeOf(p, config.loginKey), known),
        gc: bot,
        download: (url, name, t) => downloadDemo(url, config.demosDir, name, t),
        existing: (matchId, url) => findDemo([config.demosDir, ...config.otherDemoDirs], matchId, url),
        log,
      });
      lastPoll = Date.now();
      if (r.found || r.saved) log(`Found ${r.found} new match${r.found === 1 ? "" : "es"}, saved ${r.saved} demo${r.saved === 1 ? "" : "s"}.`);
    } catch (e) {
      log(`Pass failed: ${(e as Error).message}`);
    } finally {
      running = false;
    }
  };

  const server = startApiServer(
    config,
    {
      state: () => store.state,
      connected: () => bot.connected,
      accountInUse: () => bot.accountInUse,
      lastPoll: () => lastPoll,
      checkNow: () => void pass(),
      account: () => bot.account,
      tokenIssue: () => (bot.loggedIn || bot.loggingOn ? null : bot.tokenIssue),
      login: () => bot.login,
      startLogin: (name, password) => bot.startPasswordLogin(name, password),
      submitCode: (code) => bot.submitGuardCode(code),
      cancelLogin: () => bot.cancelLogin(),
    },
    log,
  );

  // First pass once the Game Coordinator is up (or after a minute, so share codes still get found).
  bot.waitForLogin(60_000).then(pass);
  // After a reconnect or a fresh login, fetch the links that were waiting instead of waiting for the next pass.
  bot.client.on("loggedOn", () => {
    if (lastPoll !== null) pass();
  });
  // Same when a game on the account closes (playing_blocked going false).
  bot.client.on("playingState", (blocked: boolean) => {
    if (!blocked && lastPoll !== null) pass();
  });
  const every = setInterval(pass, config.pollMinutes * 60_000);
  // Players added and fresh logins are picked up within seconds rather than at the next pass.
  const inboxCheck = setInterval(() => {
    bot.retryIfNewToken();
    if (readInbox(config.dataDir).length) pass();
  }, 10_000);
  log(`Checking for new matches every ${config.pollMinutes} minutes. Demos go to ${config.demosDir}.`);

  let stopping = false;
  const shutdown = () => {
    if (stopping) return;
    stopping = true;
    log("Shutting down.");
    clearInterval(every);
    clearInterval(inboxCheck);
    server.close();
    bot.stop();
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
  if (config.exitWithStdin) {
    // The desktop app keeps our stdin open while it runs; when it closes (or the app dies), stop.
    process.stdin.on("end", shutdown);
    process.stdin.on("close", shutdown);
    process.stdin.resume();
  }
}

async function login(config: Config) {
  console.log("Log in with the account the bot should use (an alt is best). The password is only sent to Steam and is not saved;");
  console.log("the bot keeps a login token in data/refresh-token instead.\n");
  const accountName = await ask("Bot account name: ");
  const password = await askHidden("Password: ");
  if (!accountName || !password) throw new Error("Account name and password are both needed.");

  const client = new SteamUser({ renewRefreshTokens: true, dataDirectory: null });
  const token = new Promise<string>((resolve) => client.once("refreshToken", resolve));
  const loggedOn = new Promise<void>((resolve, reject) => {
    client.once("loggedOn", () => resolve());
    client.once("error", (e: Error) => reject(new Error(`Steam login failed: ${e.message}`)));
  });
  // With no steamGuard listener, steam-user asks for the Steam Guard code on this terminal itself
  // (or waits for you to approve the login in the Steam mobile app).
  client.logOn({ accountName, password, machineName: "cs2-match-bot" });
  await loggedOn;
  writeToken(tokenFile(config), await token, config.loginKey);
  console.log(`\nLogged in as ${client.steamID?.getSteamID64()}. Saved the login token.`);

  // CS2 is free, but the account still needs the license before the Game Coordinator will answer.
  await new Promise<void>((resolve) =>
    client.requestFreeLicense([730], (err) => {
      if (err) console.log(`Couldn't add the free CS2 license automatically (${err.message}). Add CS2 to the bot's library on Steam.`);
      else console.log("The bot account has CS2.");
      resolve();
    }),
  );
  client.logOff();
  setTimeout(() => process.exit(0), 500);
}

async function addPlayer(config: Config, args: string[]) {
  if (!config.apiKey) throw new Error("STEAM_API_KEY isn't set. Put it in match-bot/.env first.");
  console.log("To follow a player the bot needs three things from them:");
  console.log("  1. Their SteamID64 (17 digits starting with 7656; steamid.io finds it from a profile link).");
  console.log("  2. Their match history authentication code: https://help.steampowered.com/en/wizard/HelpWithGameIssue/?appid=730&issueid=128");
  console.log("     (Counter-Strike 2 > match history; looks like AAAA-AAAAA-AAAA).");
  console.log("  3. The share code of one of their recent matches. The authentication code page above lists the latest one");
  console.log("     (looks like CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx).\n");

  const steamId = await followPlayer(config, {
    steamId: args[0] ?? (await ask("SteamID64: ")),
    authCode: args[1] ?? (await ask("Match history authentication code: ")),
    shareCode: args[2] ?? (await ask("A recent share code: ")),
  });
  console.log(`\nSteam accepted the details. The bot will follow ${steamId} and download this match and every later one.`);
}

async function removePlayer(config: Config, args: string[]) {
  const steamId = (args[0] ?? (await ask("SteamID64 to stop following: "))).trim();
  postToInbox(config.dataDir, { action: "remove", steamId });
  console.log(`The bot will stop following ${steamId}. Demos already saved stay where they are.`);
}

async function backfill(config: Config, args: string[]) {
  if (!config.apiKey) throw new Error("STEAM_API_KEY isn't set. Put it in match-bot/.env first.");
  const players = Store.read(stateFile(config)).players;
  if (players.length === 0) throw new Error("The bot isn't following anyone yet. Add a player with add-player first.");
  console.log("Give the share code of an older match. The bot downloads it and every match after it");
  console.log("(Valve deletes demos after a few weeks, so older ones are skipped as expired).\n");

  const steamId = await startBackfill(config, players, args[0] ?? (await ask("Share code to backfill from: ")));
  console.log(`Steam accepted it (a match of ${steamId}). The bot will download that match and every one after it.`);
  console.log("Follow along with: docker compose logs -f");
}

function list(config: Config) {
  const st = Store.read(stateFile(config));
  const queued = readInbox(config.dataDir);
  console.log(`Following ${st.players.length} player${st.players.length === 1 ? "" : "s"}:`);
  for (const p of st.players) {
    const extra = [p.backfillFrom && `backfilling from ${p.backfillFrom}`, p.error && `problem: ${p.error}`].filter(Boolean).join("; ");
    console.log(`  ${p.steamId}  last ${p.lastCode}${extra ? `  (${extra})` : ""}`);
  }
  if (queued.length) console.log(`  (+${queued.length} change${queued.length === 1 ? "" : "s"} waiting for the bot to pick up)`);
  const ms = Object.values(st.matches).sort((a, b) => (b.matchTime ?? b.foundAt) - (a.matchTime ?? a.foundAt));
  console.log(`\n${ms.length} match${ms.length === 1 ? "" : "es"} found${ms.length > 20 ? " (newest 20)" : ""}:`);
  for (const m of ms.slice(0, 20)) {
    const when = m.matchTime ? new Date(m.matchTime).toISOString().slice(0, 16).replace("T", " ") : "time unknown    ";
    console.log(`  ${when}  ${m.status.padEnd(10)} ${m.file ?? m.error ?? ""}`);
  }
}

async function ask(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    return (await rl.question(q)).trim();
  } finally {
    rl.close();
  }
}

/** Reads a line without echoing it. Falls back to a plain read when stdin isn't a terminal. */
function askHidden(q: string): Promise<string> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return ask(q);
  return new Promise((resolve) => {
    process.stdout.write(q);
    let s = "";
    const onData = (chunk: string) => {
      for (const c of chunk) {
        if (c === "\r" || c === "\n") {
          stdin.off("data", onData);
          stdin.setRawMode(false);
          stdin.pause();
          process.stdout.write("\n");
          resolve(s);
          return;
        }
        if (c === "\u0003") process.exit(130); // Ctrl+C
        if (c === "\u007f" || c === "\b") s = s.slice(0, -1);
        else s += c;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
  });
}

main().catch((e) => {
  console.error((e as Error).message);
  process.exit(1);
});
