// The reconnect watchdog: when steam-user stops retrying (or a connection attempt hangs), the bot
// starts over with a new Steam client and its saved login. No network: logOn is stubbed.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { OFFLINE_RESET_MS, SteamBot } from "../src/gc.ts";

function makeBot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-watchdog-"));
  const logs: string[] = [];
  const bot = new SteamBot(path.join(dir, "refresh-token"), (l) => logs.push(l));
  let starts = 0;
  bot.start = () => {
    starts++;
    bot.loggingOn = true;
  };
  return { bot, logs, starts: () => starts };
}

test("watchdog starts over after a long time logged out, then waits again", () => {
  const { bot, logs, starts } = makeBot();
  const t0 = 1_000_000;
  bot.offlineSince = t0;
  const firstClient = bot.client;

  bot.checkConnection(t0 + OFFLINE_RESET_MS - 1); // not long enough yet
  assert.equal(starts(), 0);

  bot.checkConnection(t0 + OFFLINE_RESET_MS);
  assert.equal(starts(), 1);
  assert.notEqual(bot.client, firstClient, "a new Steam client");
  assert.match(logs.at(-1)!, /starting over with the saved login/);

  // Events from the old client no longer count.
  firstClient.emit("loggedOn", {});
  assert.equal(bot.loggedIn, false);
  firstClient.emit("error", new Error("late error from the old client")); // must not throw

  // Still not logged in: it tries again only after another full wait.
  bot.checkConnection(t0 + OFFLINE_RESET_MS + 60_000);
  assert.equal(starts(), 1);
  bot.checkConnection(t0 + 2 * OFFLINE_RESET_MS);
  assert.equal(starts(), 2);

  // The new client logging in clears the clock.
  bot.client.emit("loggedOn", {});
  assert.equal(bot.loggedIn, true);
  assert.equal(bot.offlineSince, null);
  bot.checkConnection(t0 + 10 * OFFLINE_RESET_MS);
  assert.equal(starts(), 2);
  bot.stop();
});

test("a disconnect starts the clock; the watchdog leaves rejected logins and app logins alone", () => {
  const { bot, starts } = makeBot();
  bot.client.emit("loggedOn", {});
  bot.client.emit("disconnected", 0, "Logged off");
  assert.equal(bot.loggedIn, false);
  assert.ok(bot.offlineSince !== null);
  const since = bot.offlineSince!;

  bot.tokenIssue = "Steam rejected the saved login.";
  bot.checkConnection(since + OFFLINE_RESET_MS * 2);
  assert.equal(starts(), 0, "needs the user, not a retry");

  bot.tokenIssue = null;
  bot.login = { step: "code", emailDomain: null, wrong: false };
  bot.checkConnection(since + OFFLINE_RESET_MS * 2);
  assert.equal(starts(), 0, "someone is typing a Steam Guard code");

  bot.login = { step: "idle" };
  bot.checkConnection(since + OFFLINE_RESET_MS * 2);
  assert.equal(starts(), 1);
  bot.stop();
});
