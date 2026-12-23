import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startApiServer, type BotView } from "../src/api.ts";
import { loadConfig } from "../src/config.ts";
import { TLS_OPTIONS, tokenKey } from "../src/encryption.ts";
import type { Match } from "../src/store.ts";

const TOKEN = "t0ken-".repeat(8);
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-tls-"));
const demo = Buffer.alloc(3_000_000, 7);
fs.writeFileSync(path.join(dir, "a.dem"), demo);

async function start(env: Record<string, string>, logs: string[] = []) {
  const config = { ...loadConfig({ BOT_TOKEN: TOKEN, DATA_DIR: path.join(dir, "data"), DEMOS_DIR: dir, ...env }), statusPort: 0 };
  const matches = { "1": { matchId: "1", status: "downloaded", file: path.join(dir, "a.dem"), players: [] } as unknown as Match };
  const logins: string[] = [];
  const view = {
    state: () => ({ players: [], matches }), connected: () => true, accountInUse: () => false, account: () => null, tokenIssue: () => null,
    login: () => ({ step: "idle" }), lastPoll: () => null, checkNow: () => {}, startLogin: async (_a: string, p: string) => (logins.push(p), { step: "idle" }),
  } as unknown as BotView;
  const server = startApiServer(config, view, (l) => logs.push(l));
  if (!server.listening) await new Promise<void>((r) => server.once("listening", r));
  const port = (server.address() as net.AddressInfo).port;
  return { port, logins, stop: () => (server.closeAllConnections(), server.close()) };
}

function get(port: number, route: string, token = TOKEN, method = "GET", body?: string): Promise<{ status: number; body: Buffer }> {
  return new Promise((resolve, reject) => {
    const req = https.request(
      { ...TLS_OPTIONS, host: "127.0.0.1", port, path: route, method, agent: false, servername: "", checkServerIdentity: () => undefined, pskCallback: () => ({ psk: tokenKey(token), identity: "test" }) } as https.RequestOptions,
      (res) => {
        const parts: Buffer[] = [];
        res.on("data", (d) => parts.push(d)).on("end", () => resolve({ status: res.statusCode!, body: Buffer.concat(parts) }));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

test("plain and encrypted requests work on the same port, demos and logins included", async () => {
  const bot = await start({});
  try {
    const health = (await (await fetch(`http://127.0.0.1:${bot.port}/health`)).json()) as { encryption: boolean };
    assert.equal(health.encryption, true);
    assert.equal((await get(bot.port, "/api/status")).status, 200); // knowing the token is the login
    assert.deepEqual((await get(bot.port, "/api/demos/1")).body, demo);
    assert.equal((await get(bot.port, "/api/login", TOKEN, "POST", JSON.stringify({ accountName: "a", password: "pw" }))).status, 200);
    assert.deepEqual(bot.logins, ["pw"]);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/api/status`)).status, 401);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/api/status`, { headers: { Authorization: `Bearer ${TOKEN}` } })).status, 200);
    const many = await Promise.all(Array.from({ length: 30 }, (_, i) => (i % 2 ? get(bot.port, "/api/demos/1") : fetch(`http://127.0.0.1:${bot.port}/health`))));
    assert.ok(many.every((r) => r.status === 200));
  } finally {
    bot.stop();
  }
});

test("a wrong token, broken handshakes and silent callers get nowhere and break nothing", async () => {
  const logs: string[] = [];
  const bot = await start({}, logs);
  try {
    await assert.rejects(get(bot.port, "/api/status", "wrong".repeat(8)));
    for (const bytes of [[0x16], [0x16, 3, 1, 0xff, 0xff, 1, 2, 3], [0x16, 0, 0, 0, 0, 0, 0]]) {
      await new Promise<void>((r) => {
        const s = net.connect(bot.port, "127.0.0.1", () => s.end(Buffer.from(bytes)));
        s.resume().on("error", () => {}).on("close", () => r());
      });
    }
    net.connect(bot.port, "127.0.0.1").on("error", () => {}); // says nothing
    assert.equal((await get(bot.port, "/api/status")).status, 200);
    assert.equal(logs.filter((l) => /refused/.test(l)).length, 1);
  } finally {
    bot.stop();
  }
});

test("REQUIRE_ENCRYPTION turns plain requests away before looking at the token", async () => {
  const bot = await start({ REQUIRE_ENCRYPTION: "1" });
  try {
    const res = await fetch(`http://127.0.0.1:${bot.port}/api/status`, { headers: { Authorization: `Bearer ${TOKEN}` } });
    assert.equal(res.status, 426);
    assert.equal((await fetch(`http://127.0.0.1:${bot.port}/health`)).status, 200);
    assert.equal((await get(bot.port, "/api/status")).status, 200);
  } finally {
    bot.stop();
  }
});

test("a short token isn't used for encryption", async () => {
  const logs: string[] = [];
  const bot = await start({ BOT_TOKEN: "short" }, logs);
  try {
    assert.equal(((await (await fetch(`http://127.0.0.1:${bot.port}/health`)).json()) as { encryption: boolean }).encryption, false);
    await assert.rejects(get(bot.port, "/api/status", "short"));
    assert.ok(logs.some((l) => /BOT_TOKEN is too short/.test(l)));
  } finally {
    bot.stop();
  }
});
