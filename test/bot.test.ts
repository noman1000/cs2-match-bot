import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";
import { decodeShareCode, isAuthCode, isShareCode, nextShareCode, SteamApiError } from "../src/steam-api.ts";
import { addMatch, MAX_ATTEMPTS, pollOnce, type PollDeps } from "../src/poll.ts";
import { gameInfoFrom, GcUnavailableError, tokenProblem, type GameCoordinator } from "../src/gc.ts";
import { demoBaseName, downloadDemo, DemoGoneError } from "../src/download.ts";
import { applyInbox, postToInbox } from "../src/inbox.ts";
import { Store, type Player, type State } from "../src/store.ts";
import { statusJson } from "../src/status.ts";

// A share code with known contents (from the sharecode libraries' own docs).
const CODE = "CSGO-GADqf-jjyJ8-cSP2r-smZRo-TO2xK";
const CODE_ID = "3230642215713767580";
// Two more valid codes for multi-match tests, encoded from made-up ids.
const CODE2 = "CSGO-nCiaV-fzaaR-LFYqc-Ezp2y-CuvGA";
const CODE3 = "CSGO-MrAH4-JVHvh-FhBXY-cEuYa-RTWLA";

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "cs2v-bot-"));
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

test("expired demos stop at once; a player's Steam error is recorded and cleared", async () => {
  const state: State = { players: [player()], matches: {} };
  addMatch(state, CODE, "p", 0);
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

test("the status page leaves out auth codes", () => {
  const state: State = { players: [player({ authCode: "SECR-ETAUT-HCOD" })], matches: {} };
  addMatch(state, CODE, "76561198000000001", 0);
  const json = JSON.stringify(statusJson({ state: () => state, connected: () => true, lastPoll: () => null, demosDir: "/demos" }));
  assert.ok(!json.includes("SECR"));
  assert.ok(json.includes(CODE_ID));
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
  try {
    const when = Date.UTC(2026, 11, 12, 21, 30);
    const file = await downloadDemo(`${base}/ok.dem.bz2`, dir, "m1", when);
    assert.deepEqual(fs.readFileSync(file), demo);
    assert.equal(Math.round(fs.statSync(file).mtimeMs / 1000), when / 1000);
    await assert.rejects(downloadDemo(`${base}/gone.dem.bz2`, dir, "m2", null), DemoGoneError);
    await assert.rejects(downloadDemo(`${base}/bad.dem.bz2`, dir, "m3", null), /damaged/);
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
