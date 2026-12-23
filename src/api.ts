// The bot's HTTP API, used by Postplant's match bot settings.
// Every route but /health needs BOT_TOKEN: as the key of an encrypted connection (encryption.ts), or, for
// older versions of Postplant and HTTPS proxies, as `Authorization: Bearer <BOT_TOKEN>`. Auth codes and the Steam API
// key never appear in any answer.
//
//   GET    /health                 { ok, connected, encryption }           (no token)
//   GET    /api/status             connection, players, matches
//   POST   /api/check              look for new matches now
//   POST   /api/players            { steamId, authCode, shareCode }        follow a player
//   DELETE /api/players/:steamId   stop following
//   POST   /api/backfill           { shareCode }                           fetch older matches
//   GET    /api/demos/:matchId     the saved .dem file
//   POST   /api/login              { accountName, password }               log the bot account in
//   POST   /api/login/code         { code }                                Steam Guard code for that login
//   POST   /api/login/cancel                                               give up; back to the saved login
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import { pipeline } from "node:stream/promises";
import type { TLSSocket } from "node:tls";
import type { Config } from "./config.ts";
import type { State } from "./store.ts";
import { followPlayer, InputError, startBackfill } from "./actions.ts";
import { acceptEncrypted, MIN_TOKEN } from "./encryption.ts";
import { postToInbox } from "./inbox.ts";
import { readDemoMap } from "./demo-header.ts";
import type { LoginState } from "./gc.ts";

export const API_VERSION = 2;

export interface BotView {
  state: () => State;
  /** Logged in to Steam. */
  connected: () => boolean;
  /** Someone is playing a game on the bot account. */
  accountInUse: () => boolean;
  lastPoll: () => number | null;
  checkNow: () => void;
  /** The bot account's SteamID64 while logged in. */
  account: () => string | null;
  /** Why the saved login can't be used (so the app should offer to log in), or null. */
  tokenIssue: () => string | null;
  login: () => LoginState;
  startLogin: (accountName: string, password: string) => Promise<LoginState>;
  submitCode: (code: string) => Promise<LoginState>;
  cancelLogin: () => void;
}

export function statusJson(config: Config, v: BotView) {
  const st = v.state();
  return {
    version: API_VERSION,
    connected: v.connected(),
    accountInUse: v.accountInUse(),
    account: v.account(),
    tokenIssue: v.tokenIssue(),
    login: v.login(),
    lastPoll: v.lastPoll(),
    pollMinutes: config.pollMinutes,
    players: st.players.map((p) => ({
      steamId: p.steamId,
      lastCode: p.lastCode,
      backfilling: Boolean(p.backfillFrom),
      error: p.error ?? null,
    })),
    matches: Object.values(st.matches)
      .sort((a, b) => (b.matchTime ?? b.foundAt) - (a.matchTime ?? a.foundAt))
      .map((m) => {
        if (m.status === "downloaded" && m.file && m.map === undefined) m.map = readDemoMap(m.file); // remembered from now on
        return {
          matchId: m.matchId,
          shareCode: m.shareCode,
          status: m.status,
          matchTime: m.matchTime ?? null,
          map: m.map ?? null,
          name: m.status === "downloaded" && m.file ? path.basename(m.file) : null,
          size: m.status === "downloaded" && m.file ? fileSize(m.file) : null,
          error: m.error ?? null,
          players: m.players,
        };
      }),
  };
}

function fileSize(file: string): number | null {
  try {
    return fs.statSync(file).size;
  } catch {
    return null;
  }
}

// No CORS headers: Postplant calls the bot from its own service, and web pages have no business here.
const HEADERS = { "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" };
const JSON_HEADERS = { ...HEADERS, "Content-Type": "application/json" };

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token) return false;
  const given = Buffer.from(/^Bearer\s+(.+)$/i.exec(header ?? "")?.[1]?.trim() ?? "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function startApiServer(config: Config, v: BotView, log: (m: string) => void) {
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, JSON_HEADERS).end(JSON.stringify(body));
  };

  // Wrong tokens show in the log, but at most once a minute.
  let refused = 0;
  let refusedLogged = 0;
  const noteRefused = (from: string | undefined) => {
    refused++;
    if (Date.now() - refusedLogged < 60_000) return;
    log(`API: refused ${refused} request${refused === 1 ? "" : "s"} with a wrong or missing token, the last from ${from ?? "?"}.`);
    refused = 0;
    refusedLogged = Date.now();
  };

  const encryption = config.apiToken.length >= MIN_TOKEN;
  const server = http.createServer(async (req, res) => {
    let route = "";
    try {
      const url = URL.parse(req.url ?? "/", "http://bot");
      if (!url) return send(res, 400, { error: "Bad address." });
      route = `${req.method} ${url.pathname}`;
      if (route === "GET /health") return send(res, 200, { ok: true, connected: v.connected(), encryption });
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found." });
      if (!config.apiToken) return send(res, 503, { error: "BOT_TOKEN isn't set in the bot's .env, so the API is switched off." });
      const encrypted = encryption && (req.socket as TLSSocket).encrypted === true; // so the caller knows the token
      if (!encrypted && config.requireEncryption) return send(res, 426, { error: "This bot only takes encrypted connections. Update Postplant." });
      if (!encrypted && !tokenMatches(req.headers.authorization, config.apiToken)) {
        noteRefused(req.socket.remoteAddress);
        return send(res, 401, { error: "Wrong or missing bot token." });
      }

      if (route === "GET /api/status") return send(res, 200, statusJson(config, v));
      if (route === "POST /api/check") {
        v.checkNow();
        return send(res, 202, { ok: true });
      }
      if (route === "POST /api/players") {
        const b = await readJson(req);
        const steamId = await followPlayer(config, { steamId: str(b.steamId), authCode: str(b.authCode), shareCode: str(b.shareCode) });
        v.checkNow();
        return send(res, 200, { ok: true, steamId });
      }
      const del = /^DELETE \/api\/players\/(\d{17})$/.exec(route);
      if (del) {
        postToInbox(config.dataDir, { action: "remove", steamId: del[1]! });
        v.checkNow();
        return send(res, 200, { ok: true });
      }
      if (route === "POST /api/backfill") {
        const b = await readJson(req);
        const steamId = await startBackfill(config, v.state().players, str(b.shareCode));
        v.checkNow();
        return send(res, 200, { ok: true, steamId });
      }
      if (route === "POST /api/login") {
        const b = await readJson(req);
        const accountName = str(b.accountName).trim();
        const password = str(b.password);
        if (!accountName || !password) throw new InputError("Enter the bot account's name and password.");
        const login = await v.startLogin(accountName, password);
        if (login.step === "idle") v.checkNow();
        return send(res, 200, { login, account: v.account() });
      }
      if (route === "POST /api/login/code") {
        const b = await readJson(req);
        const code = str(b.code).trim().toUpperCase();
        if (!/^[A-Z0-9]{5}$/.test(code)) throw new InputError("Steam Guard codes are 5 letters or digits.");
        let login: LoginState;
        try {
          login = await v.submitCode(code);
        } catch (e) {
          throw new InputError((e as Error).message);
        }
        if (login.step === "idle") v.checkNow();
        return send(res, 200, { login, account: v.account() });
      }
      if (route === "POST /api/login/cancel") {
        v.cancelLogin();
        return send(res, 200, { login: v.login() });
      }
      const demo = /^GET \/api\/demos\/(\d+)$/.exec(route);
      if (demo) return await sendDemo(res, config, v.state(), demo[1]!);
      return send(res, 404, { error: "Not found." });
    } catch (e) {
      if (e instanceof InputError) return send(res, 400, { error: e.message });
      log(`API ${route}: ${(e as Error).message}`);
      if (res.headersSent) return void res.destroy();
      return send(res, 500, { error: (e as Error).message });
    }
  });
  // Slow or idle connections can't pile up. (A request has to arrive in this time; answers may take longer.)
  server.headersTimeout = 15_000;
  server.requestTimeout = 30_000;
  server.maxConnections = 100;
  if (encryption) acceptEncrypted(server, config.apiToken, noteRefused);
  else if (config.apiToken) log(`BOT_TOKEN is too short to encrypt the connection with, and short enough to guess: use at least ${MIN_TOKEN} random characters.`);
  server.on("error", (e) => log(`API unavailable: ${e.message}`));
  server.listen(config.statusPort, config.listenHost, () => log(`API on port ${config.statusPort}${config.apiToken ? "" : " (off: no BOT_TOKEN)"}.`));
  return server;
}

async function sendDemo(res: http.ServerResponse, config: Config, state: State, matchId: string): Promise<void> {
  const m = state.matches[matchId];
  if (!m || m.status !== "downloaded" || !m.file) {
    return void res.writeHead(404, JSON_HEADERS).end(JSON.stringify({ error: "The bot has no demo for that match." }));
  }
  // Only ever serve files from the demos folder.
  const file = path.resolve(m.file);
  if (!file.startsWith(path.resolve(config.demosDir) + path.sep)) {
    return void res.writeHead(403, HEADERS).end();
  }
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return void res
      .writeHead(410, JSON_HEADERS)
      .end(JSON.stringify({ error: "The demo file is gone from the bot's demos folder." }));
  }
  res.writeHead(200, {
    ...HEADERS,
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": `attachment; filename="${path.basename(file)}"`,
  });
  try {
    // One that can't be read after all, or a caller that hangs up, ends this answer and nothing else.
    await pipeline(fs.createReadStream(file, { end: Math.max(0, size - 1) }), res);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ERR_STREAM_PREMATURE_CLOSE") throw e;
  }
}

const str = (v: unknown) => (typeof v === "string" ? v : "");

function readJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c: string) => {
      body += c;
      if (body.length > 10_000) {
        reject(new InputError("Request too large."));
        req.destroy();
      }
    });
    req.on("end", () => {
      try {
        const v = JSON.parse(body || "{}");
        resolve(v && typeof v === "object" ? v : {});
      } catch {
        reject(new InputError("The request wasn't valid JSON."));
      }
    });
    req.on("error", reject);
  });
}
