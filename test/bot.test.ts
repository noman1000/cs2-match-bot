import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { decodeShareCode, isAuthCode, isShareCode, nextShareCode, SteamApiError } from "../src/steam-api.ts";
import { addMatch, MAX_ATTEMPTS, pollOnce, RECENT_MS, type PollDeps } from "../src/poll.ts";
import { gameInfoFrom, GcUnavailableError, tokenProblem, type GameCoordinator } from "../src/gc.ts";
import { cs2DemoName, demoBaseName, demoTime, downloadDemo, DemoGoneError, findDemo } from "../src/download.ts";
import { applyInbox, postToInbox } from "../src/inbox.ts";
import { Store, type Player, type State } from "../src/store.ts";
import { startApiServer, statusJson, tokenMatches, type BotView } from "../src/api.ts";
import { cleanShareCode, InputError } from "../src/actions.ts";
import { mapFromHeader } from "../src/demo-header.ts";
import type { Config } from "../src/config.ts";

// A share code with known contents (from the sharecode libraries' own docs).
const CODE = "CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK";
const CODE_ID = "3230642215713767580";
// Two more valid codes for multi-match tests, encoded from made-up ids.
const CODE2 = "CSGO-nCiaV-fzaaR-LFYqc-Ezp2y-CuvGA";
const CODE3 = "CSGO-MrAH4-JVHvh-FhBXY-cEuYa-RTWLA";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-bot-"));
const player = (over: Partial<Player> = {}): Player => ({
  steamId: "76561198000000001",
  authCode: "ABCD-EFGHI-JKLM",
  lastCode: CODE,
  addedAt: 0,
  ...over,
});
const jsonResponse = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

test("decodes share codes and checks formats", () => {
  assert.deepEqual(decodeShareCode(CODE), { matchId: CODE_ID, outcomeId: "3230647599455273103", token: "55788" });
  assert.ok(isShareCode(CODE));
  assert.ok(!isShareCode("CSGO-abc"));
  assert.ok(isAuthCode("ABCD-EFGHI-JKLM"));
  assert.ok(!isAuthCode("ABCDEFGHIJKLM"));
  assert.throws(() => decodeShareCode("nope"));
  assert.notEqual(decodeShareCode(CODE2).matchId, decodeShareCode(CODE3).matchId);
});

test("nextShareCode maps Steam's answers and keeps secrets out of errors", async () => {
  let seen = "";
  const ok = (async (u: URL) => {
    seen = String(u);
    return jsonResponse(200, { result: { nextcode: CODE2 } });
  }) as unknown as typeof fetch;
  assert.equal(await nextShareCode("KEY123", "7656", "AUTH", CODE, ok), CODE2);
  assert.match(seen, /ICSGOPlayers_730\/GetNextMatchSharingCode\/v1\/\?key=KEY123&steamid=7656&steamidkey=AUTH&knowncode=CSGO/);

  const upToDate = (async () => jsonResponse(202, { result: { nextcode: "n/a" } })) as unknown as typeof fetch;
  assert.equal(await nextShareCode("K", "S", "A", CODE, upToDate), null);

  for (const status of [403, 412, 429, 500]) {
    const f = (async () => jsonResponse(status, {})) as unknown as typeof fetch;
    await assert.rejects(nextShareCode("SECRETKEY", "S", "SECRETAUTH", CODE, f), (e: Error) => {
      assert.ok(e instanceof SteamApiError);
      assert.equal(e.status, status);
      assert.ok(!e.message.includes("SECRET"));
      return true;
    });
  }
  const down = (async () => {
    throw new TypeError("fetch failed https://api.steampowered.com/?key=SECRETKEY");
  }) as unknown as typeof fetch;
  await assert.rejects(nextShareCode("SECRETKEY", "S", "A", CODE, down), (e: Error) => !e.message.includes("SECRET"));
});

test("picks the demo link and time out of a Game Coordinator match list", () => {
  const info = gameInfoFrom(
    [{ matchid: CODE_ID, matchtime: 1765574400, roundstatsall: [{ map: null }, { map: "http://replay183.valve.net/730/x.dem.bz2" }, { map: null }] }],
    CODE_ID,
  );
  assert.deepEqual(info, { matchId: CODE_ID, matchTime: 1765574400000, demoUrl: "http://replay183.valve.net/730/x.dem.bz2" });
  assert.equal(gameInfoFrom([], CODE_ID), null);
  assert.equal(gameInfoFrom([{ matchid: CODE_ID, roundstatsall: [] }], CODE_ID)?.demoUrl, null);
});

test("names demos by match time and id", () => {
  assert.equal(demoBaseName("42", Date.UTC(2026, 11, 12, 21, 30)), "2026-12-12_2130_42");
  assert.equal(demoBaseName("42", null), "match_42");
});

test("a pass follows new share codes and saves their demos", async () => {
  const state: State = { players: [player()], matches: {} };
  addMatch(state, CODE, "76561198000000001", 0);
  const chain: Record<string, string | null> = { [CODE]: CODE2, [CODE2]: CODE3, [CODE3]: null };
  const asked: string[] = [];
  const gc: GameCoordinator = {
    requestGame: async (code) => {
      asked.push(code);
      return { matchId: decodeShareCode(code).matchId, matchTime: 1_000_000, demoUrl: `http://replay1.valve.net/730/${code}.dem.bz2` };
    },
  };
  const downloads: string[] = [];
  let saves = 0;
  const deps: PollDeps = {
    state,
    save: () => saves++,
    nextCode: async (_p, known) => chain[known] ?? null,
    gc,
    download: async (url, name) => {
      downloads.push(url);
      return `/demos/${name}.dem`;
    },
    log: () => {},
    now: () => 5,
  };
  const r = await pollOnce(deps);
  assert.deepEqual(r, { found: 2, saved: 3 });
  assert.equal(state.players[0]!.lastCode, CODE3);
  assert.deepEqual(asked, [CODE, CODE2, CODE3]);
  assert.equal(downloads.length, 3);
  assert.ok(Object.values(state.matches).every((m) => m.status === "downloaded" && m.file?.endsWith(".dem")));
  assert.ok(saves > 0);

  // Nothing new: nothing happens.
  assert.deepEqual(await pollOnce(deps), { found: 0, saved: 0 });
});

test("a match with no demo yet is retried later, then given up on", async () => {
  const state: State = { players: [], matches: {} };
  addMatch(state, CODE, "p", 0);
  let t = 0;
  const deps: PollDeps = {
    state,
    save: () => {},
    nextCode: async () => null,
    gc: { requestGame: async () => ({ matchId: CODE_ID, matchTime: null, demoUrl: null }) },
    download: async () => assert.fail("nothing to download"),
    log: () => {},
    now: () => t,
  };
  await pollOnce(deps);
  const m = state.matches[CODE_ID]!;
  assert.equal(m.status, "pending");
  assert.equal(m.attempts, 1);
  assert.ok(m.nextTryAt! > t);

  await pollOnce(deps); // too early: not retried
  assert.equal(m.attempts, 1);

  for (let i = 0; i < MAX_ATTEMPTS + 2; i++) {
    t = (m.nextTryAt ?? t) + 1;
    await pollOnce(deps);
  }
  assert.equal(m.status, "no-demo");
  assert.equal(m.attempts, MAX_ATTEMPTS);
});

test("expired demos of old matches stop at once; a player's Steam error is recorded and cleared", async () => {
  const state: State = { players: [player()], matches: {} };
  addMatch(state, CODE, "p", 0);
  state.matches[CODE_ID]!.foundAt = -RECENT_MS;
  let fail = true;
  const deps: PollDeps = {
    state,
    save: () => {},
    nextCode: async () => {
      if (fail) throw new SteamApiError(403, "Steam refused the request");
      return null;
    },
    gc: { requestGame: async () => ({ matchId: CODE_ID, matchTime: null, demoUrl: "http://replay1.valve.net/730/x.dem.bz2" }) },
    download: async () => {
      throw new DemoGoneError("gone");
    },
    log: () => {},
    now: () => 0,
  };
  await pollOnce(deps);
  assert.equal(state.matches[CODE_ID]!.status, "expired");
  assert.match(state.players[0]!.error!, /refused/);
  fail = false;
  await pollOnce(deps);
  assert.equal(state.players[0]!.error, undefined);
});

test("two followed players in one match share one record", () => {
  const state: State = { players: [], matches: {} };
  addMatch(state, CODE, "a", 0);
  addMatch(state, CODE, "b", 1);
  addMatch(state, CODE, "a", 2);
  assert.deepEqual(Object.keys(state.matches), [CODE_ID]);
  assert.deepEqual(state.matches[CODE_ID]!.players, ["a", "b"]);
});

test("the inbox adds and removes players without touching state.json directly", () => {
  const dir = tmp();
  const store = new Store(path.join(dir, "state.json"));
  postToInbox(dir, { action: "add", player: player() });
  postToInbox(dir, { action: "add", player: player({ steamId: "76561198000000002", lastCode: CODE2 }) });
  postToInbox(dir, { action: "remove", steamId: "76561198000000001" });
  const lines = applyInbox(dir, store.state, 0);
  assert.equal(lines.length, 3);
  assert.deepEqual(store.state.players.map((p) => p.steamId), ["76561198000000002"]);
  // Each added player's own share code is queued as a match.
  assert.equal(Object.keys(store.state.matches).length, 2);
  assert.deepEqual(applyInbox(dir, store.state, 0), []);
  store.save();
  assert.deepEqual(Store.read(path.join(dir, "state.json")).players.length, 1);
});

function fakeView(state: State): BotView {
  return {
    state: () => state,
    connected: () => true,
    accountInUse: () => false,
    lastPoll: () => null,
    checkNow: () => {},
    account: () => null,
    tokenIssue: () => null,
    login: () => ({ step: "idle" }),
    startLogin: async () => ({ step: "idle" }),
    submitCode: async () => ({ step: "idle" }),
    cancelLogin: () => {},
  };
}

/** A demo header like CS2 writes: "PBDEMS2\0", 8 bytes, then a CDemoFileHeader frame with map_name. */
function demoHeader(map: string): Buffer {
  const msg = Buffer.concat([Buffer.from([0x0a, 7]), Buffer.from("PBDEMS2"), Buffer.from([0x2a, map.length]), Buffer.from(map)]);
  return Buffer.concat([Buffer.from("PBDEMS2\0"), Buffer.alloc(8), Buffer.from([1, 0, msg.length]), msg]);
}

test("reads the map name from a demo header", () => {
  assert.equal(mapFromHeader(demoHeader("de_mirage")), "de_mirage");
  assert.equal(mapFromHeader(Buffer.from("nope")), null);
});

test("pulls share codes out of pasted text", () => {
  assert.equal(cleanShareCode(`  ${CODE} `), CODE);
  assert.equal(cleanShareCode(`steam://rungame/730/76561202255233023/+csgo_download_match%20${CODE}`), CODE);
  assert.throws(() => cleanShareCode("CSGO-nope"), InputError);
});

test("checks the bot token", () => {
  assert.ok(tokenMatches("Bearer s3cret", "s3cret"));
  assert.ok(!tokenMatches("Bearer s3cre", "s3cret"));
  assert.ok(!tokenMatches(undefined, "s3cret"));
  assert.ok(!tokenMatches("Bearer ", ""));
});

test("the API needs the token, serves demos from the demos folder only, and never shows auth codes", async () => {
  const root = tmp();
  const config: Config = {
    apiKey: "K",
    dataDir: path.join(root, "data"),
    demosDir: path.join(root, "demos"),
    otherDemoDirs: [],
    pollMinutes: 10,
    statusPort: 0,
    apiToken: "tok-123",
    loginKey: "",
    requireEncryption: false,
    listenHost: "127.0.0.1",
    exitWithStdin: false,
  };
  fs.mkdirSync(config.demosDir, { recursive: true });
  const demoFile = path.join(config.demosDir, "a.dem");
  fs.writeFileSync(demoFile, Buffer.concat([demoHeader("de_nuke"), Buffer.alloc(1000)]));

  const state: State = { players: [player({ authCode: "SECR-ETAUT-HCOD" })], matches: {} };
  const m = addMatch(state, CODE, "76561198000000001", 0);
  m.status = "downloaded";
  m.file = demoFile;
  const outside = addMatch(state, CODE2, "76561198000000001", 0);
  outside.status = "downloaded";
  outside.file = path.join(root, "elsewhere.dem");
  fs.writeFileSync(outside.file, "x");

  let checks = 0;
  const logins: string[] = [];
  const view: BotView = {
    ...fakeView(state),
    lastPoll: () => 5,
    checkNow: () => checks++,
    startLogin: async (name) => (logins.push(name), { step: "code", emailDomain: "example.com", wrong: false }),
    submitCode: async () => ({ step: "idle" }),
  };
  const server = startApiServer(config, view, () => {});
  await new Promise<void>((r) => server.once("listening", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const auth = { Authorization: "Bearer tok-123" };
  try {
    assert.equal((await fetch(`${base}/health`)).status, 200);
    assert.equal((await fetch(`${base}/api/status`)).status, 401);
    assert.equal((await fetch(`${base}/api/status`, { headers: { Authorization: "Bearer wrong" } })).status, 401);

    // Web pages can't use the API: a browser's permission check gets no permission.
    const pre = await fetch(`${base}/api/status`, { method: "OPTIONS" });
    assert.equal(pre.status, 401);
    assert.equal(pre.headers.get("access-control-allow-origin"), null);

    const res = await fetch(`${base}/api/status`, { headers: auth });
    const text = await res.text();
    assert.equal(res.status, 200);
    assert.ok(!text.includes("SECR"));
    const st = JSON.parse(text);
    const row = st.matches.find((x: { matchId: string }) => x.matchId === CODE_ID);
    assert.equal(row.map, "de_nuke");
    assert.equal(row.size, fs.statSync(demoFile).size);

    const dl = await fetch(`${base}/api/demos/${CODE_ID}`, { headers: auth });
    assert.equal(dl.status, 200);
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), fs.readFileSync(demoFile));
    assert.equal((await fetch(`${base}/api/demos/${decodeShareCode(CODE2).matchId}`, { headers: auth })).status, 403);
    assert.equal((await fetch(`${base}/api/demos/123`, { headers: auth })).status, 404);

    const bad = await fetch(`${base}/api/backfill`, { method: "POST", headers: auth, body: JSON.stringify({ shareCode: "nope" }) });
    assert.equal(bad.status, 400);
    assert.match((await bad.json()).error, /share code/);

    const noPw = await fetch(`${base}/api/login`, { method: "POST", headers: auth, body: JSON.stringify({ accountName: "bot" }) });
    assert.equal(noPw.status, 400);
    const login = await fetch(`${base}/api/login`, { method: "POST", headers: auth, body: JSON.stringify({ accountName: "bot", password: "pw" }) });
    assert.deepEqual((await login.json()).login, { step: "code", emailDomain: "example.com", wrong: false });
    assert.deepEqual(logins, ["bot"]);
    assert.equal((await fetch(`${base}/api/login/code`, { method: "POST", headers: auth, body: JSON.stringify({ code: "12" }) })).status, 400);
    const code = await fetch(`${base}/api/login/code`, { method: "POST", headers: auth, body: JSON.stringify({ code: "ab3cd" }) });
    assert.equal((await code.json()).login.step, "idle");

    assert.equal((await fetch(`${base}/api/check`, { method: "POST", headers: auth })).status, 202);
    assert.equal((await fetch(`${base}/api/players/76561198000000001`, { method: "DELETE", headers: auth })).status, 200);
    assert.equal(checks, 3); // check, login finished, remove
    assert.equal(fs.readdirSync(path.join(config.dataDir, "inbox")).length, 1); // removal queued for the bot
  } finally {
    server.close();
  }
});

test("statusJson works without a saved file", () => {
  const state: State = { players: [], matches: {} };
  addMatch(state, CODE, "p", 0);
  const cfg = { pollMinutes: 10 } as Config;
  const st = statusJson(cfg, { ...fakeView(state), connected: () => false, accountInUse: () => true });
  assert.equal(st.accountInUse, true);
  assert.equal(st.matches[0]!.size, null);
});

let hasBzip2 = true;
try {
  execFileSync("bzip2", ["--help"], { stdio: "ignore" });
} catch {
  hasBzip2 = false;
}

test("downloads and unpacks a .dem.bz2 to a dated .dem", { skip: !hasBzip2 && "bzip2 not installed" }, async () => {
  const demo = Buffer.concat([Buffer.from("PBDEMS2\0"), Buffer.alloc(200_000, 7)]);
  const packed = execFileSync("bzip2", ["-c"], { input: demo });
  const server = http.createServer((req, res) => {
    if (req.url === "/730/ok.dem.bz2") res.end(packed);
    else if (req.url === "/730/bad.dem.bz2") res.end(Buffer.from("not bzip2 at all"));
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}/730`;
  const dir = tmp();
  const local = { allowed: () => true };
  try {
    const when = Date.UTC(2026, 11, 12, 21, 30);
    const file = await downloadDemo(`${base}/ok.dem.bz2`, dir, "m1", when, local);
    assert.deepEqual(fs.readFileSync(file), demo);
    assert.equal(Math.round(fs.statSync(file).mtimeMs / 1000), when / 1000);
    await assert.rejects(downloadDemo(`${base}/gone.dem.bz2`, dir, "m2", null, local), DemoGoneError);
    await assert.rejects(downloadDemo(`${base}/bad.dem.bz2`, dir, "m3", null, local), /damaged/);
    await assert.rejects(downloadDemo(`${base}/ok.dem.bz2`, dir, "m4", null, { ...local, maxBytes: 100_000 }), /too large/);
    // Nothing half-written is left behind.
    assert.deepEqual(fs.readdirSync(dir), ["m1.dem"]);
  } finally {
    server.close();
  }
});

test("checks the saved login token before handing it to steam-user", () => {
  const jwt = (payload: object) => `x.${Buffer.from(JSON.stringify(payload)).toString("base64url")}.y`;
  assert.equal(tokenProblem(jwt({ exp: 2_000_000_000 }), 1_000_000_000_000), null);
  assert.match(tokenProblem(jwt({ exp: 1 }), 1_000_000_000_000)!, /expired/);
  assert.match(tokenProblem("not-a-real-token")!, /damaged/);
  assert.match(tokenProblem("")!, /empty/);
});

test("while the Game Coordinator is down, matches wait without using up tries", async () => {
  const state: State = { players: [], matches: {} };
  addMatch(state, CODE, "p", 0);
  addMatch(state, CODE2, "p", 1);
  const withLink = addMatch(state, CODE3, "p", 2);
  withLink.demoUrl = "http://replay1.valve.net/730/c.dem.bz2";
  let gcCalls = 0;
  const saved: string[] = [];
  await pollOnce({
    state,
    save: () => {},
    nextCode: async () => null,
    gc: {
      requestGame: async () => {
        gcCalls++;
        throw new GcUnavailableError("not logged in");
      },
    },
    download: async (url) => {
      saved.push(url);
      return "/demos/c.dem";
    },
    log: () => {},
    now: () => 10,
  });
  assert.equal(gcCalls, 1); // asked once, then skipped the other match needing a link
  assert.deepEqual(saved, [withLink.demoUrl]); // a match that already had its link still downloaded
  const waiting = Object.values(state.matches).filter((m) => m.status === "pending");
  assert.equal(waiting.length, 2);
  assert.ok(waiting.every((m) => m.attempts === 0 && m.nextTryAt === undefined));
});

test("backfill walks forward from an older code without moving lastCode, then stops", async () => {
  // History: OLD -> CODE2 -> CODE (newest, already known as lastCode).
  const OLD = CODE3;
  const state: State = { players: [player({ lastCode: CODE })], matches: {} };
  addMatch(state, CODE, "76561198000000001", 0);
  const dir = tmp();
  postToInbox(dir, { action: "backfill", steamId: "76561198000000001", shareCode: OLD });
  postToInbox(dir, { action: "backfill", steamId: "76561198000099999", shareCode: OLD }); // unknown player: ignored
  assert.equal(applyInbox(dir, state, 1).length, 2);
  const p = state.players[0]!;
  assert.equal(p.backfillFrom, OLD);
  assert.ok(state.matches[decodeShareCode(OLD).matchId]); // the backfill code itself is queued

  const chain: Record<string, string | null> = { [OLD]: CODE2, [CODE2]: CODE, [CODE]: null };
  const r = await pollOnce({
    state,
    save: () => {},
    nextCode: async (_p, known) => chain[known] ?? null,
    gc: { requestGame: async (code) => ({ matchId: decodeShareCode(code).matchId, matchTime: 1, demoUrl: `http://r/${code}.dem.bz2` }) },
    download: async (_u, name) => `/demos/${name}.dem`,
    log: () => {},
    now: () => 2,
  });
  assert.equal(r.found, 1); // CODE2 is new; CODE was already known
  assert.equal(r.saved, 3);
  assert.equal(p.lastCode, CODE);
  assert.equal(p.backfillFrom, undefined);
  assert.equal(Object.keys(state.matches).length, 3);
});

test("a backfill Steam stops accepting is dropped instead of retried forever", async () => {
  const state: State = { players: [player({ lastCode: CODE, backfillFrom: CODE2 })], matches: {} };
  await pollOnce({
    state,
    save: () => {},
    nextCode: async (_p, known) => {
      if (known === CODE2) throw new SteamApiError(412, "no");
      return null;
    },
    gc: { requestGame: async () => null },
    download: async () => assert.fail(),
    log: () => {},
    now: () => 0,
  });
  assert.equal(state.players[0]!.backfillFrom, undefined);
  assert.equal(state.players[0]!.error, undefined);
});

test("a recent match whose demo isn't on Valve's server yet is retried, and old give-ups are revived", async () => {
  const state: State = { players: [], matches: {} };
  addMatch(state, CODE, "p", 0);
  let t = 0;
  let gcAsks = 0;
  let gone = true;
  const deps: PollDeps = {
    state,
    save: () => {},
    nextCode: async () => null,
    gc: {
      requestGame: async () => {
        gcAsks++;
        return { matchId: CODE_ID, matchTime: 0, demoUrl: "http://replay1.valve.net/730/x.dem.bz2" };
      },
    },
    download: async () => {
      if (gone) throw new DemoGoneError("gone");
      return "x.dem";
    },
    log: () => {},
    now: () => t,
  };
  await pollOnce(deps);
  const m = state.matches[CODE_ID]!;
  assert.equal(m.status, "pending");
  assert.equal(m.demoUrl, undefined);
  assert.ok(m.nextTryAt! > 0);

  // As an earlier version left it: given up after one try.
  m.status = "expired";
  delete m.nextTryAt;
  gone = false;
  t = 60_000;
  await pollOnce(deps);
  assert.equal(m.status, "downloaded");
  assert.equal(gcAsks, 2);

  // Still not there after every try: expired, and not revived again.
  const m2 = { ...m, status: "pending" as const, attempts: MAX_ATTEMPTS - 1, demoUrl: undefined, file: undefined };
  state.matches[CODE_ID] = m2;
  gone = true;
  await pollOnce(deps);
  assert.equal(state.matches[CODE_ID]!.status, "expired");
  await pollOnce(deps);
  assert.equal(state.matches[CODE_ID]!.status, "expired");
});

test("finds a match's demo on disk: the bot's own, or CS2's download once the link is known", () => {
  const demos = tmp();
  const replays = tmp();
  const url = "http://replay129.valve.net/730/003859125112997413012_1201094248.dem.bz2";
  assert.equal(cs2DemoName(url), "match730_003859125112997413012_1201094248_129.dem");
  assert.equal(cs2DemoName("https://example.com/x.dem"), null);
  const dirs = [demos, path.join(demos, "missing"), replays];
  // Unfinished, empty and other matches' files don't count.
  fs.writeFileSync(path.join(demos, `2026-12-12_2130_${CODE_ID}.dem.part`), "x");
  fs.writeFileSync(path.join(demos, `match_${CODE_ID}.dem`), "");
  fs.writeFileSync(path.join(demos, `2026-12-12_2130_9${CODE_ID}.dem`), "x");
  assert.equal(findDemo(dirs, CODE_ID, url), null);
  const cs2 = path.join(replays, cs2DemoName(url)!);
  fs.writeFileSync(cs2, "x");
  assert.equal(findDemo(dirs, CODE_ID), null);
  assert.equal(findDemo(dirs, CODE_ID, url), cs2);
  const own = path.join(demos, `2026-12-12_2130_${CODE_ID}.dem`);
  fs.writeFileSync(own, "x");
  assert.equal(findDemo(dirs, CODE_ID), own);
  assert.equal(demoTime(own), Date.UTC(2026, 11, 12, 21, 30));
});

test("a bot set up anew doesn't download demos it already has", async () => {
  const state: State = { players: [player()], matches: {} };
  addMatch(state, CODE, "76561198000000001", 0);
  addMatch(state, CODE2, "76561198000000001", 1);
  const downloads: string[] = [];
  const asked: string[] = [];
  const deps: PollDeps = {
    state,
    save: () => {},
    nextCode: async () => null,
    gc: { requestGame: async (code) => (asked.push(code), { matchId: decodeShareCode(code).matchId, matchTime: 5, demoUrl: "http://replay1.valve.net/730/1_2.dem.bz2" }) },
    download: async (url) => (downloads.push(url), "/demos/new.dem"),
    // The first is the bot's own file, the second one CS2 downloaded (known by its link).
    existing: (id, url) => (id === CODE_ID ? `/demos/2026-12-12_2130_${CODE_ID}.dem` : url ? "/replays/match730_1_2_1.dem" : null),
    log: () => {},
    now: () => 10,
  };
  assert.deepEqual(await pollOnce(deps), { found: 0, saved: 0 });
  assert.deepEqual(downloads, []);
  assert.deepEqual(asked, [CODE2]);
  assert.ok(Object.values(state.matches).every((m) => m.status === "downloaded"));
  assert.equal(state.matches[CODE_ID]!.matchTime, Date.UTC(2026, 11, 12, 21, 30));
});
