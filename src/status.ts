// A small read-only status page on localhost (docker-compose only publishes it on 127.0.0.1).
// GET /status returns JSON: whether the bot is connected, who it follows and what it has found.
// Auth codes are never included.
import http from "node:http";
import type { State } from "./store.ts";

export interface StatusSource {
  state: () => State;
  connected: () => boolean;
  lastPoll: () => number | null;
  demosDir: string;
}

export function statusJson(s: StatusSource) {
  const st = s.state();
  return {
    connected: s.connected(),
    lastPoll: s.lastPoll(),
    demosDir: s.demosDir,
    players: st.players.map((p) => ({ steamId: p.steamId, lastCode: p.lastCode, backfillFrom: p.backfillFrom ?? null, error: p.error ?? null })),
    matches: Object.values(st.matches)
      .sort((a, b) => (b.matchTime ?? b.foundAt) - (a.matchTime ?? a.foundAt))
      .map((m) => ({
        matchId: m.matchId,
        shareCode: m.shareCode,
        status: m.status,
        matchTime: m.matchTime ?? null,
        file: m.file ?? null,
        error: m.error ?? null,
        players: m.players,
      })),
  };
}

export function startStatusServer(port: number, s: StatusSource, log: (m: string) => void) {
  const server = http.createServer((req, res) => {
    const headers = { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" };
    if (req.method === "GET" && (req.url === "/status" || req.url === "/")) {
      res.writeHead(200, headers).end(JSON.stringify(statusJson(s), null, 2));
    } else if (req.method === "GET" && req.url === "/health") {
      res.writeHead(s.connected() ? 200 : 503, headers).end(JSON.stringify({ connected: s.connected() }));
    } else {
      res.writeHead(404, headers).end(JSON.stringify({ error: "Try GET /status" }));
    }
  });
  server.on("error", (e) => log(`Status page unavailable: ${e.message}`));
  server.listen(port, "0.0.0.0", () => log(`Status page on port ${port} (/status).`));
  return server;
}
