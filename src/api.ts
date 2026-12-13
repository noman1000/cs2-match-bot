// The bot's HTTP API, used by the CS2 2D Viewer app's "Match bot" section.
// Every route but /health needs `Authorization: Bearer <BOT_TOKEN>`. Auth codes and the Steam API
// key never appear in any answer.
//
//   GET    /health                 { ok }                                  (no token)
//   GET    /api/status             connection, players, matches
//   POST   /api/check              look for new matches now
//   POST   /api/players            { steamId, authCode, shareCode }        follow a player
//   DELETE /api/players/:steamId   stop following
//   POST   /api/backfill           { shareCode }                           fetch older matches
//   GET    /api/demos/:matchId     the saved .dem file
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { timingSafeEqual } from "node:crypto";
import type { Config } from "./config.ts";
import type { State } from "./store.ts";
import { followPlayer, InputError, startBackfill } from "./actions.ts";
import { postToInbox } from "./inbox.ts";
import { readDemoMap } from "./demo-header.ts";

export const API_VERSION = 1;

export interface BotView {
  state: () => State;
  /** Logged in to Steam. */
  connected: () => boolean;
  /** Someone is playing a game on the bot account. */
  accountInUse: () => boolean;
  lastPoll: () => number | null;
  checkNow: () => void;
}

export function statusJson(config: Config, v: BotView) {
  const st = v.state();
  return {
    version: API_VERSION,
    connected: v.connected(),
    accountInUse: v.accountInUse(),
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

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Authorization, Content-Type",
  "Access-Control-Expose-Headers": "Content-Length, Content-Disposition",
  // Lets the app's web view call a bot on this computer or the local network.
  "Access-Control-Allow-Private-Network": "true",
  "Access-Control-Max-Age": "600",
};

export function tokenMatches(header: string | undefined, token: string): boolean {
  if (!token) return false;
  const given = Buffer.from(/^Bearer\s+(.+)$/i.exec(header ?? "")?.[1]?.trim() ?? "");
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

export function startApiServer(config: Config, v: BotView, log: (m: string) => void) {
  const send = (res: http.ServerResponse, status: number, body: unknown) => {
    res.writeHead(status, { ...CORS, "Content-Type": "application/json" }).end(JSON.stringify(body));
  };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://bot");
    const route = `${req.method} ${url.pathname}`;
    try {
      if (req.method === "OPTIONS") return void res.writeHead(204, CORS).end();
      if (route === "GET /health") return send(res, 200, { ok: true, connected: v.connected() });
      if (!url.pathname.startsWith("/api/")) return send(res, 404, { error: "Not found." });
      if (!config.apiToken) return send(res, 503, { error: "BOT_TOKEN isn't set in the bot's .env, so the API is switched off." });
      if (!tokenMatches(req.headers.authorization, config.apiToken)) return send(res, 401, { error: "Wrong or missing bot token." });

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
      const demo = /^GET \/api\/demos\/(\d+)$/.exec(route);
      if (demo) return sendDemo(res, config, v.state(), demo[1]!);
      return send(res, 404, { error: "Not found." });
    } catch (e) {
      if (e instanceof InputError) return send(res, 400, { error: e.message });
      log(`API ${route}: ${(e as Error).message}`);
      return send(res, 500, { error: (e as Error).message });
    }
  });
  server.on("error", (e) => log(`API unavailable: ${e.message}`));
  server.listen(config.statusPort, "0.0.0.0", () => log(`API on port ${config.statusPort}${config.apiToken ? "" : " (off: no BOT_TOKEN)"}.`));
  return server;
}

function sendDemo(res: http.ServerResponse, config: Config, state: State, matchId: string) {
  const m = state.matches[matchId];
  if (!m || m.status !== "downloaded" || !m.file) {
    return void res.writeHead(404, { ...CORS, "Content-Type": "application/json" }).end(JSON.stringify({ error: "The bot has no demo for that match." }));
  }
  // Only ever serve files from the demos folder.
  const file = path.resolve(m.file);
  if (!file.startsWith(path.resolve(config.demosDir) + path.sep)) {
    return void res.writeHead(403, CORS).end();
  }
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return void res
      .writeHead(410, { ...CORS, "Content-Type": "application/json" })
      .end(JSON.stringify({ error: "The demo file is gone from the bot's demos folder." }));
  }
  res.writeHead(200, {
    ...CORS,
    "Content-Type": "application/octet-stream",
    "Content-Length": String(size),
    "Content-Disposition": `attachment; filename="${path.basename(file)}"`,
  });
  fs.createReadStream(file).pipe(res);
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
