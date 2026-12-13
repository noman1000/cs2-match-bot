// The bot account's Steam session and its line to CS2's Game Coordinator. Only the Game
// Coordinator can turn a share code into a demo download link, and it only talks to a logged-in
// Steam account that is "playing" CS2, which is why this needs a bot account at all.
import fs from "node:fs";
import SteamUser from "steam-user";
import GlobalOffensive from "globaloffensive";
import type { MatchInfo } from "globaloffensive";
import { decodeShareCode } from "./steam-api.ts";

export interface GameInfo {
  matchId: string;
  /** When the match was played, in ms since the epoch. */
  matchTime: number | null;
  demoUrl: string | null;
}

export interface GameCoordinator {
  /** The match behind a share code, or null if the Game Coordinator doesn't know it. */
  requestGame(shareCode: string): Promise<GameInfo | null>;
}

/** The bot isn't connected to the Game Coordinator (not logged in, or Steam is down). */
export class GcUnavailableError extends Error {}

const CS2 = 730;
const GC_TIMEOUT_MS = 30_000;
/** Stop "playing" CS2 this long after the last request, so the account is free again. */
const IDLE_MS = 60_000;
const RELOGIN_MS = 5 * 60_000;

type Log = (msg: string) => void;

export class SteamBot implements GameCoordinator {
  client: SteamUser;
  gc: GlobalOffensive;
  tokenFile: string;
  log: Log;
  loggedIn = false;
  /** Requests go one at a time: Game Coordinator answers don't say which request they answer. */
  queue: Promise<unknown> = Promise.resolve();
  reloginTimer: NodeJS.Timeout | null = null;
  /** True from logOn until Steam answers, so a second logOn is never started on top. */
  loggingOn = false;
  /** The token file's mtime at the last logon attempt, to notice a fresh `login`. */
  tokenMtime = 0;
  /** Requests queued or running; the bot only "plays" CS2 while this is above zero (plus IDLE_MS). */
  busy = 0;
  idleTimer: NodeJS.Timeout | null = null;

  constructor(tokenFile: string, log: Log) {
    this.tokenFile = tokenFile;
    this.log = log;
    this.client = new SteamUser({ renewRefreshTokens: true, autoRelogin: true });
    this.gc = new GlobalOffensive(this.client);

    this.client.on("loggedOn", () => {
      this.loggedIn = true;
      this.loggingOn = false;
      this.log(`Logged in to Steam as ${this.client.steamID?.getSteamID64()}.`);
      // Stays invisible, and only "plays" CS2 for the seconds it takes to fetch demo links (see
      // requestGame). That way it also works on an account someone plays on, even your main.
      this.client.setPersona(SteamUser.EPersonaState.Offline);
    });
    this.client.on("playingState", (blocked: boolean) => {
      if (blocked) this.log("Someone is playing a game on this account; the bot fetches demo links once they stop.");
    });
    this.client.on("refreshToken", (token: string) => {
      fs.writeFileSync(this.tokenFile, token, { mode: 0o600 });
      this.log("Saved a renewed Steam login token.");
    });
    this.client.on("disconnected", (_eresult: number, msg?: string) => {
      this.loggedIn = false;
      this.log(`Disconnected from Steam (${msg ?? "no reason given"}); steam-user reconnects on its own.`);
    });
    this.client.on("error", (err: Error & { eresult?: number }) => {
      this.loggedIn = false;
      this.loggingOn = false;
      if (err.eresult === SteamUser.EResult.LoggedInElsewhere) {
        this.log("The bot account was logged in somewhere else, so Steam logged the bot out. Trying again in 5 minutes (it never kicks a player).");
      } else if (err.eresult === SteamUser.EResult.InvalidPassword || err.eresult === SteamUser.EResult.AccessDenied) {
        this.log("Steam rejected the saved login token. Run the login step again (see README); the bot picks up the new token on its own.");
        return;
      } else {
        this.log(`Steam error: ${err.message}. Trying again in 5 minutes.`);
      }
      this.scheduleRelogin();
    });
    this.gc.on("connectedToGC", () => this.log("Connected to the CS2 Game Coordinator."));
    this.gc.on("disconnectedFromGC", () => this.log("Lost the CS2 Game Coordinator; it reconnects on its own."));
  }

  /** Logs on with the saved token. Throws, with what to do, when there's no usable token. */
  start() {
    let token: string;
    try {
      this.tokenMtime = fs.statSync(this.tokenFile).mtimeMs;
      token = fs.readFileSync(this.tokenFile, "utf8").trim();
    } catch {
      throw new Error("The bot isn't logged in yet. Run the login step (see README).");
    }
    // steam-user throws outside any callback on a malformed token, which would crash the bot.
    const problem = tokenProblem(token);
    if (problem) throw new Error(`${problem} Run the login step again (see README).`);
    this.loggingOn = true;
    this.client.logOn({ refreshToken: token, machineName: "cs2v-match-bot" });
  }

  /** Logs on again if the bot is logged out and `login` has saved a new token since the last try. */
  retryIfNewToken() {
    if (this.loggedIn || this.loggingOn) return;
    let mtime = 0;
    try {
      mtime = fs.statSync(this.tokenFile).mtimeMs;
    } catch {
      return;
    }
    if (mtime === this.tokenMtime) return;
    this.log("Found a new login token.");
    try {
      this.start();
    } catch (e) {
      this.log((e as Error).message);
    }
  }

  stop() {
    if (this.reloginTimer) clearTimeout(this.reloginTimer);
    this.client.logOff();
  }

  /** Logged in to Steam. (The Game Coordinator is only connected while fetching links.) */
  get connected() {
    return this.loggedIn;
  }

  /** True while someone plays a game on this account from a real Steam client. */
  get accountInUse() {
    return Boolean((this.client as unknown as { playingState?: { blocked?: boolean } }).playingState?.blocked);
  }

  /** Resolves once logged in to Steam, or after `ms`, or at once if no logon is under way. */
  waitForLogin(ms: number): Promise<void> {
    if (this.loggedIn || !this.loggingOn) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        this.client.removeListener("loggedOn", done);
        resolve();
      }, ms);
      this.client.once("loggedOn", done);
    });
  }

  scheduleRelogin() {
    if (this.reloginTimer) return;
    this.reloginTimer = setTimeout(() => {
      this.reloginTimer = null;
      try {
        this.start();
      } catch (e) {
        this.log((e as Error).message);
      }
    }, RELOGIN_MS);
  }

  /** Waits until the Game Coordinator session is up, or rejects after `ms`. */
  waitForGC(ms = 60_000): Promise<void> {
    if (this.gc.haveGCSession) return Promise.resolve();
    if (!this.loggedIn && !this.loggingOn) return Promise.reject(new GcUnavailableError("The bot isn't logged in to Steam."));
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(t);
        resolve();
      };
      const t = setTimeout(() => {
        this.gc.removeListener("connectedToGC", done);
        reject(new GcUnavailableError("Not connected to the CS2 Game Coordinator yet."));
      }, ms);
      this.gc.once("connectedToGC", done);
    });
  }

  requestGame(shareCode: string): Promise<GameInfo | null> {
    this.busy++;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    const run = () => this.requestGameNow(shareCode);
    const p = this.queue.then(run, run).finally(() => {
      if (--this.busy === 0) this.idleTimer = setTimeout(() => this.stopPlaying(), IDLE_MS);
    });
    this.queue = p.catch(() => {});
    return p;
  }

  /** Stops "playing" CS2, which also closes the Game Coordinator session. */
  stopPlaying() {
    this.idleTimer = null;
    if (this.busy === 0 && this.loggedIn && this.gc.haveGCSession) this.client.gamesPlayed([]);
  }

  async requestGameNow(shareCode: string): Promise<GameInfo | null> {
    if (!this.loggedIn) throw new GcUnavailableError("The bot isn't logged in to Steam.");
    if (!this.gc.haveGCSession) {
      // Never forced: if a game is running on this account, wait for it to close instead of kicking it.
      if (this.accountInUse) throw new GcUnavailableError("Someone is playing a game on this account; trying again later.");
      this.client.gamesPlayed([CS2]);
    }
    await this.waitForGC(30_000);
    const details = decodeShareCode(shareCode);
    const matches = await new Promise<MatchInfo[]>((resolve, reject) => {
      const onList = (m: MatchInfo[]) => {
        clearTimeout(t);
        resolve(m);
      };
      const t = setTimeout(() => {
        this.gc.removeListener("matchList", onList);
        reject(new Error("The CS2 Game Coordinator didn't answer."));
      }, GC_TIMEOUT_MS);
      this.gc.once("matchList", onList);
      this.gc.requestGame(details);
    });
    return gameInfoFrom(matches, details.matchId);
  }
}

/** Why a saved Steam refresh token can't be used, or null if it looks fine. */
export function tokenProblem(token: string, now = Date.now()): string | null {
  if (!token) return "The saved login token is empty.";
  const parts = token.split(".");
  let payload: { exp?: number } | null = null;
  try {
    payload = parts.length === 3 ? JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8")) : null;
  } catch {
    payload = null;
  }
  if (!payload || typeof payload !== "object") return "The saved login token is damaged.";
  if (typeof payload.exp === "number" && payload.exp * 1000 < now) return "The saved login token has expired.";
  return null;
}

/** Picks the requested match out of a Game Coordinator match list. */
export function gameInfoFrom(matches: MatchInfo[], matchId: string): GameInfo | null {
  const m = matches.find((x) => String(x.matchid) === matchId) ?? (matches.length === 1 ? matches[0] : undefined);
  if (!m) return null;
  // Each round's stats repeat the demo link; the last one is the final state of the match.
  const demoUrl = [...(m.roundstatsall ?? [])].reverse().find((r) => r.map)?.map ?? null;
  return { matchId, matchTime: m.matchtime ? m.matchtime * 1000 : null, demoUrl };
}
