import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { LockedTokenError, readToken, writeToken } from "../src/login-token.ts";
import { SteamBot } from "../src/gc.ts";

const temp = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-token-")), "refresh-token");
const TOKEN = `a.${Buffer.from(JSON.stringify({ exp: 4_000_000_000 })).toString("base64url")}.c`;

test("without a key the token is a plain file, as before", () => {
  const file = temp();
  writeToken(file, TOKEN, "");
  assert.equal(fs.readFileSync(file, "utf8"), TOKEN);
  assert.equal(readToken(file, ""), TOKEN);
});

test("with a key the token is encrypted, and a plain one is converted when read", () => {
  const file = temp();
  writeToken(file, TOKEN, "");
  assert.equal(readToken(file, "key"), TOKEN);
  const stored = fs.readFileSync(file, "utf8");
  assert.match(stored, /^enc1:/);
  assert.ok(!stored.includes(TOKEN));
  assert.equal(readToken(file, "key"), TOKEN);
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ["refresh-token"]);
});

test("a wrong or missing key, or a changed file, is refused and the file is kept", () => {
  const file = temp();
  writeToken(file, TOKEN, "key");
  const stored = fs.readFileSync(file, "utf8");
  assert.throws(() => readToken(file, "other"), LockedTokenError);
  assert.throws(() => readToken(file, ""), LockedTokenError);
  assert.equal(fs.readFileSync(file, "utf8"), stored);
  fs.writeFileSync(file, "enc1:AAAA");
  assert.throws(() => readToken(file, "key"), LockedTokenError);
});

test("the bot logs on with an encrypted token, and says so when it can't be read", () => {
  const file = temp();
  writeToken(file, TOKEN, "");
  const start = (key: string) => {
    const logs: string[] = [];
    const bot = new SteamBot(file, (l) => logs.push(l), key);
    let used: unknown = null;
    bot.client.logOn = ((o: { refreshToken: string }) => (used = o.refreshToken)) as never;
    let error = "";
    try {
      bot.start();
    } catch (e) {
      error = (e as Error).message;
    }
    // Converting the file isn't a new login to pick up.
    bot.loggingOn = false;
    if (!error) bot.retryIfNewToken();
    const issue = bot.tokenIssue;
    bot.stop();
    return { used, error, issue, logs };
  };
  assert.deepEqual(start("key"), { used: TOKEN, error: "", issue: null, logs: [] });
  assert.match(fs.readFileSync(file, "utf8"), /^enc1:/);
  const locked = start("other");
  assert.equal(locked.used, null);
  assert.match(locked.issue!, /can't be decrypted/);
  assert.match(locked.error, /Log in again/);
});
