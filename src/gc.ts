// The bot account's Steam session and its line to CS2's Game Coordinator. Only the Game
// Coordinator can turn a share code into a demo download link, and it only talks to a logged-in
// Steam account that is "playing" CS2, which is why this needs a bot account at all.
import fs from "node:fs";
import SteamUser from "steam-user";
import GlobalOffensive from "globaloffensive";
import type { MatchInfo } from "globaloffensive";
import { decodeShareCode } from "./steam-api.ts";
import { LockedTokenError, readToken, writeToken } from "./login-token.ts";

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
/**
 * steam-user reconnects by itself after most disconnects, but if it gives up or a connection
 * attempt hangs, nothing tells us. After this long without a login, start over with a new client.
 */
export const OFFLINE_RESET_MS = 15 * 60_000;
const WATCHDOG_MS = 60_000;

type Log = (msg: string) => void;

/** Where a password login started from the app stands. */
export type LoginState =
  | { step: "idle" }
  | { step: "working" }
  /** Steam wants a Steam Guard code: from email (emailDomain set) or from the Steam mobile app. */
  | { step: "code"; emailDomain: string | null; wrong: boolean }
  | { step: "error"; message: string };

export class SteamBot implements GameCoordinator {
  client: SteamUser;
  gc: GlobalOffensive;
  tokenFile: string;
  /** Encrypts the saved login token; empty: it's saved as plain text. */
  private loginKey: string;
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
  /** Why the bot can't log in with its saved token (none, damaged, rejected), or null. */
  tokenIssue: string | null = null;
  /** The password login started from the app, if any. */
  login: LoginState = { step: "idle" };
  private manualLogin = false;
  private guardCallback: ((code: string) => void) | null = null;
  private loginWaiters: (() => void)[] = [];
  /** Gives up on a login left waiting for a Steam Guard code. */
  private codeTimer: NodeJS.Timeout | null = null;
  /** Since when the bot has been trying to log in (or been logged out); null while logged in. */
  offlineSince: number | null = null;
  private watchdog: NodeJS.Timeout;

  constructor(tokenFile: string, log: Log, loginKey = "") {
    this.tokenFile = tokenFile;
    this.loginKey = loginKey;
    this.log = log;
    [this.client, this.gc] = this.newClient();
    this.watchdog = setInterval(() => this.checkConnection(), WATCHDOG_MS);
    this.watchdog.unref();
  }

  /** A Steam client and Game Coordinator handler, wired to this bot. */
  private newClient(): [SteamUser, GlobalOffensive] {
    // No data directory: steam-user would keep a Steam Guard token there as plain text.
    const client = new SteamUser({ renewRefreshTokens: true, autoRelogin: true, dataDirectory: null });
    const gc = new GlobalOffensive(client);
    // Events from a client we've replaced (see checkConnection) are ignored.
    this.wire(client, gc, () => client === this.client);
    return [client, gc];
  }

  private wire(client: SteamUser, gc: GlobalOffensive, live: () => boolean) {
    client.on("loggedOn", () => {
      if (!live()) return;
      this.loggedIn = true;
      this.loggingOn = false;
      this.offlineSince = null;
      this.tokenIssue = null;
      this.log(`Logged in to Steam as ${this.client.steamID?.getSteamID64()}.`);
      if (this.manualLogin) {
        this.manualLogin = false;
        this.login = { step: "idle" };
        // CS2 is free, but the account needs the license before the Game Coordinator answers.
        this.client.requestFreeLicense([CS2], (err) => {
          if (err) this.log(`Couldn't add the free CS2 license (${err.message}); add CS2 to the bot's library on Steam.`);
        });
        this.wakeLogin();
      }
      // Stays invisible, and only "plays" CS2 for the seconds it takes to fetch demo links (see
      // requestGame). That way it also works on an account someone plays on, even your main.
      this.client.setPersona(SteamUser.EPersonaState.Offline);
    });
    client.on("playingState", (blocked: boolean) => {
      if (!live()) return;
      if (blocked) this.log("Someone is playing a game on this account; the bot fetches demo links once they stop.");
    });
    client.on("refreshToken", (token: string) => {
      if (!live()) return;
      writeToken(this.tokenFile, token, this.loginKey);
      this.tokenMtime = fs.statSync(this.tokenFile).mtimeMs;
      this.log("Saved a Steam login token.");
    });
    // With a listener here steam-user never prompts on stdin; the app supplies the code instead.
    client.on("steamGuard", (domain: string | null, callback: (code: string) => void, lastCodeWrong: boolean) => {
      if (!live()) return;
      this.guardCallback = callback;
      this.login = { step: "code", emailDomain: domain ?? null, wrong: Boolean(lastCodeWrong) };
      if (this.codeTimer) clearTimeout(this.codeTimer);
      this.codeTimer = setTimeout(() => {
        if (this.login.step === "code") {
          this.log("Nobody entered the Steam Guard code; going back to the saved login.");
          this.cancelLogin();
        }
      }, 10 * 60_000);
      this.wakeLogin();
    });
    client.on("disconnected", (_eresult: number, msg?: string) => {
      if (!live()) return;
      this.loggedIn = false;
      this.offlineSince ??= Date.now();
      this.log(`Disconnected from Steam (${msg ?? "no reason given"}); steam-user reconnects on its own.`);
    });
    client.on("error", (err: Error & { eresult?: number }) => {
      if (!live()) return;
      this.loggedIn = false;
      this.loggingOn = false;
      this.offlineSince ??= Date.now();
      if (this.manualLogin) {
        this.manualLogin = false;
        this.guardCallback = null;
        this.login = { step: "error", message: loginErrorText(err) };
        this.log(`Login failed: ${this.login.message}`);
        this.wakeLogin();
        this.resumeSavedLogin();
        return;
      }
      if (err.eresult === SteamUser.EResult.LoggedInElsewhere) {
        this.log("The bot account was logged in somewhere else, so Steam logged the bot out. Trying again in 5 minutes (it never kicks a player).");
      } else if (err.eresult === SteamUser.EResult.InvalidPassword || err.eresult === SteamUser.EResult.AccessDenied) {
        this.tokenIssue = "Steam rejected the saved login.";
        this.log("Steam rejected the saved login token. Log in again from the app or with the login command; the bot picks it up on its own.");
        return;
      } else {
        this.log(`Steam error: ${err.message}. Trying again in 5 minutes.`);
      }
      this.scheduleRelogin();
    });
    gc.on("connectedToGC", () => live() && this.log("Connected to the CS2 Game Coordinator."));
    gc.on("disconnectedFromGC", () => live() && this.log("Lost the CS2 Game Coordinator; it reconnects on its own."));
  }

  /** Logs on with the saved token. Throws, with what to do, when there's no usable token. */
  start() {
    let token: string;
    try {
      this.tokenMtime = fs.statSync(this.tokenFile).mtimeMs;
      token = readToken(this.tokenFile, this.loginKey);
      this.tokenMtime = fs.statSync(this.tokenFile).mtimeMs; // reading may have encrypted it
    } catch (e) {
      if (e instanceof LockedTokenError) {
        this.tokenIssue = "The saved login can't be decrypted here.";
        throw new Error(`${this.tokenIssue} Log in again from the app's Match bot panel, or with the login command.`);
      }
      this.tokenIssue = "The bot account isn't logged in yet.";
      throw new Error("The bot isn't logged in yet. Log in from the app's Match bot panel, or with the login command.");
    }
    // steam-user throws outside any callback on a malformed token, which would crash the bot.
    const problem = tokenProblem(token);
    if (problem) {
      this.tokenIssue = problem;
      throw new Error(`${problem} Log in again from the app's Match bot panel, or with the login command.`);
    }
    this.loggingOn = true;
    this.offlineSince ??= Date.now();
    this.client.logOn({ refreshToken: token, machineName: "cs2-match-bot" });
  }

  /**
   * The watchdog (every minute): if the bot has been unable to log in for OFFLINE_RESET_MS while
   * it should be logged in, throw the Steam client away and log in again with the saved token.
   * Not while a login from the app is in progress, or when the saved token needs the user.
   */
  checkConnection(now = Date.now()) {
    if (this.loggedIn || this.offlineSince === null || now - this.offlineSince < OFFLINE_RESET_MS) return;
    if (this.manualLogin || this.login.step === "code" || this.login.step === "working") return;
    if (this.tokenIssue) return; // waiting for the user to log in again; nothing to retry
    const minutes = Math.round((now - this.offlineSince) / 60_000);
    this.log(`Still not logged in to Steam after ${minutes} minutes; starting over with the saved login.`);
    this.offlineSince = now; // try again in another OFFLINE_RESET_MS if this doesn't work either
    this.resetClient();
    try {
      this.start();
    } catch (e) {
      this.log((e as Error).message);
    }
  }

  /** Replaces the Steam client with a fresh one; the old one is logged off and ignored. */
  private resetClient() {
    const old = this.client;
    if (this.reloginTimer) {
      clearTimeout(this.reloginTimer);
      this.reloginTimer = null;
    }
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = null;
    }
    this.loggedIn = false;
    this.loggingOn = false;
    [this.client, this.gc] = this.newClient();
    try {
      old.logOff();
    } catch {
      /* it may be half-connected; it's ignored from now on either way */
    }
    old.removeAllListeners();
    old.on("error", () => {}); // a late error from the old client must not crash the bot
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
    clearInterval(this.watchdog);
    if (this.reloginTimer) clearTimeout(this.reloginTimer);
    this.client.logOff();
  }

  /**
   * Starts a password login (from the app). Resolves when Steam answers: logged in, wants a
   * Steam Guard code, or refused. The password only goes to Steam; the bot keeps the login token.
   */
  async startPasswordLogin(accountName: string, password: string): Promise<LoginState> {
    if (this.login.step === "working") return this.login;
    if (this.reloginTimer) {
      clearTimeout(this.reloginTimer);
      this.reloginTimer = null;
    }
    if (this.loggedIn || this.loggingOn || this.client.steamID) {
      const gone = new Promise<void>((resolve) => {
        const t = setTimeout(resolve, 10_000);
        this.client.once("disconnected", () => (clearTimeout(t), resolve()));
      });
      this.client.logOff();
      await gone;
      this.loggedIn = false;
      this.loggingOn = false;
    }
    this.manualLogin = true;
    this.guardCallback = null;
    this.login = { step: "working" };
    this.loggingOn = true;
    try {
      this.client.logOn({ accountName, password, machineName: "cs2-match-bot" });
    } catch (e) {
      this.manualLogin = false;
      this.loggingOn = false;
      this.login = { step: "error", message: (e as Error).message };
      return this.login;
    }
    await this.nextLoginChange(45_000);
    return this.login;
  }

  /** Sends the Steam Guard code Steam asked for. */
  async submitGuardCode(code: string): Promise<LoginState> {
    const cb = this.guardCallback;
    if (!cb || this.login.step !== "code") throw new Error("Steam isn't waiting for a code. Start the login again.");
    this.guardCallback = null;
    this.login = { step: "working" };
    cb(code);
    await this.nextLoginChange(45_000);
    return this.login;
  }

  /** Abandons a password login (e.g. at the Steam Guard code step) and goes back to the saved login. */
  cancelLogin() {
    if (this.codeTimer) clearTimeout(this.codeTimer);
    this.codeTimer = null;
    const wasManual = this.manualLogin;
    this.manualLogin = false;
    this.guardCallback = null;
    this.login = { step: "idle" };
    this.wakeLogin();
    if (wasManual) {
      this.loggingOn = false;
      if (this.client.steamID) this.client.logOff();
      this.resumeSavedLogin();
    }
  }

  /** After a password login fails or is cancelled, log back in with the saved token, if there is one. */
  private resumeSavedLogin() {
    setTimeout(() => {
      if (this.loggedIn || this.loggingOn || this.manualLogin) return;
      try {
        this.start();
      } catch {
        /* no usable saved login: tokenIssue says so, and the app offers to log in */
      }
    }, 1000);
  }

  private nextLoginChange(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      this.loginWaiters.push(() => (clearTimeout(t), resolve()));
    });
  }

  private wakeLogin() {
    for (const w of this.loginWaiters.splice(0)) w();
  }

  /** The bot account's SteamID64 while logged in. */
  get account(): string | null {
    return this.loggedIn ? (this.client.steamID?.getSteamID64() ?? null) : null;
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

/** Plain words for a failed password login. */
export function loginErrorText(err: Error & { eresult?: number }): string {
  switch (err.eresult) {
    case SteamUser.EResult.InvalidPassword:
      return "Wrong account name or password.";
    case SteamUser.EResult.RateLimitExceeded:
    case SteamUser.EResult.AccountLoginDeniedThrottle:
      return "Steam is limiting login attempts from here. Wait a while (up to an hour) and try again.";
    case SteamUser.EResult.InvalidLoginAuthCode:
    case SteamUser.EResult.TwoFactorCodeMismatch:
      return "Steam didn't accept that code.";
    default:
      return `Steam refused the login (${err.message}).`;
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
