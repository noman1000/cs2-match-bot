// Things that must keep failing safely: bad requests, bad downloads, unreadable secrets.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { startApiServer, type BotView } from "../src/api.ts";
import { authCodeOf } from "../src/actions.ts";
import { loadConfig, stateFile } from "../src/config.ts";
import { downloadDemo, isReplayUrl } from "../src/download.ts";
import { sealText } from "../src/login-token.ts";
import { Store, type Match, type Player } from "../src/store.ts";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-hard-"));
const listen = async (s: http.Server) => {
  if (!s.listening) await new Promise<void>((r) => s.once("listening", r));
  return (s.address() as net.AddressInfo).port;
};

/** Sends raw bytes and returns what comes back. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    let got = "";
    const s = net.connect(port, "127.0.0.1", () => s.write(text));
    s.on("data", (d) => (got += d));
    s.on("error", () => resolve(got));
    s.on("close", () => resolve(got));
  });
}

test("odd requests, a vanished demo and callers that hang up don't take the bot down", async () => {
  const dir = tmp();
  const config = { ...loadConfig({ BOT_TOKEN: "short", DATA_DIR: path.join(dir, "data"), DEMOS_DIR: dir }), statusPort: 0 };
  const file = path.join(dir, "big.dem");
  fs.writeFileSync(file, Buffer.alloc(20_000_000));
  // A folder has a size but can't be read as a file, like one that breaks while it's sent.
  fs.mkdirSync(path.join(dir, "folder.dem"));
  const m = (id: string, f: string) => ({ matchId: id, status: "downloaded", file: f, players: [] }) as unknown as Match;
  const logs: string[] = [];
  const view = { state: () => ({ players: [], matches: { "1": m("1", file), "2": m("2", path.join(dir, "folder.dem")) } }), connected: () => true } as unknown as BotView;
  const server = startApiServer(config, view, (l) => logs.push(l));
  const port = await listen(server);
  const auth = "Authorization: Bearer short\r\n";
  try {
    for (const target of ["//", "http://[", "/%", "/api/%00", "///x"]) await raw(port, `GET ${target} HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n`);
    assert.match(await raw(port, "GET // HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n"), /^HTTP\/1\.1 400/);
    await raw(port, `GET /api/demos/2 HTTP/1.1\r\nHost: x\r\n${auth}Connection: close\r\n\r\n`);
    await new Promise<void>((resolve) => {
      const s = net.connect(port, "127.0.0.1", () => s.write(`GET /api/demos/1 HTTP/1.1\r\nHost: x\r\n${auth}\r\n`));
      s.once("data", () => (s.destroy(), resolve()));
    });
    const health = await fetch(`http://127.0.0.1:${port}/health`, { headers: { Origin: "https://evil.example" } });
    assert.equal(health.status, 200);
    assert.equal(health.headers.get("access-control-allow-origin"), null);
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`http://127.0.0.1:${port}/api/status`, { headers: { Authorization: "Bearer wr0ng" } })).status, 401);
    assert.equal(logs.filter((l) => /refused/.test(l)).length, 1);
    assert.ok(!logs.join().includes("wr0ng"));
    assert.ok(logs.some((l) => /short enough to guess/.test(l)));
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("only replay servers are allowed as demo links", () => {
  for (const ok of ["http://replay124.valve.net/730/1_2.dem.bz2", "https://replay1.valve.net/730/1_2.dem.bz2", "http://replay401.wmsj.cn/730/1_2.dem.bz2"]) assert.ok(isReplayUrl(ok), ok);
  for (const bad of ["http://127.0.0.1/730/x.dem", "http://replay1.valve.net.evil.com/x", "http://replay1.valve.net@10.0.0.1/x", "http://replay1.valve.net:8730/x", "file:///etc/passwd", "http://evilreplay1.valve.net/x", ""]) assert.ok(!isReplayUrl(bad), bad);
});

test("a download can't be redirected elsewhere, fill the disk or be something else", async () => {
  const demo = Buffer.concat([Buffer.from("PBDEMS2\0"), Buffer.alloc(100_000)]);
  let inside = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/ok.dem") res.end(demo);
    else if (req.url === "/moved.dem") res.writeHead(302, { location: "/ok.dem" }).end();
    else if (req.url === "/away.dem") res.writeHead(302, { location: `http://localhost:${port}/secret` }).end();
    else if (req.url === "/loop.dem") res.writeHead(302, { location: "/loop.dem" }).end();
    else if (req.url === "/page.dem") res.end("<html>not a demo</html>");
    else (inside++, res.end(demo));
  });
  server.listen(0, "127.0.0.1");
  const port = await listen(server);
  const dir = tmp();
  const get = (name: string, maxBytes?: number) => downloadDemo(`http://127.0.0.1:${port}/${name}.dem`, dir, name, null, { allowed: (u) => u.startsWith(`http://127.0.0.1:${port}/`), maxBytes });
  try {
    assert.deepEqual(fs.readFileSync(await get("ok")), demo);
    assert.deepEqual(fs.readFileSync(await get("moved")), demo);
    await assert.rejects(get("away"), /isn't a replay server/);
    assert.equal(inside, 0);
    await assert.rejects(get("loop"), /redirecting/);
    await assert.rejects(get("page"), /isn't a CS2 demo/);
    await assert.rejects(get("ok", 50_000), /too large/);
    await assert.rejects(downloadDemo(`http://127.0.0.1:${port}/ok.dem`, dir, "x", null), /isn't a replay server/);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["moved.dem", "ok.dem"]);
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("auth codes are stored encrypted with a LOGIN_KEY, and a wrong key says what to do", () => {
  const config = { ...loadConfig({ DATA_DIR: tmp(), LOGIN_KEY: "key" }) };
  const store = new Store(stateFile(config));
  const p: Player = { steamId: "76561198000000001", authCode: sealText("ABCD-EFGHI-JKLM", "key"), lastCode: "x", addedAt: 0 };
  store.state.players.push(p);
  store.save();
  assert.ok(!fs.readFileSync(stateFile(config), "utf8").includes("ABCD-EFGHI"));
  assert.equal(authCodeOf(Store.read(stateFile(config)).players[0]!, "key"), "ABCD-EFGHI-JKLM");
  assert.equal(sealText(p.authCode, "key"), p.authCode);
  assert.throws(() => authCodeOf(p, "other"), /Follow them again/);
  assert.equal(authCodeOf({ ...p, authCode: "ABCD-EFGHI-JKLM" }, ""), "ABCD-EFGHI-JKLM");
  if (process.platform !== "win32") assert.equal(fs.statSync(stateFile(config)).mode & 0o777, 0o600);
});

test("the API is only on this computer unless told otherwise", () => {
  assert.equal(loadConfig({}).listenHost, "127.0.0.1");
  assert.equal(loadConfig({ LISTEN_HOST: "0.0.0.0" }).listenHost, "0.0.0.0");
});
