// `add-player` and `remove-player` run as separate processes (docker compose run/exec) while the bot
// may be running. Instead of both writing state.json, they drop a request in data/inbox and the bot
// applies it, so the two never overwrite each other.
import fs from "node:fs";
import path from "node:path";
import type { Player, State } from "./store.ts";
import { addMatch } from "./poll.ts";

export type InboxItem =
  | { action: "add"; player: Player }
  | { action: "remove"; steamId: string }
  | { action: "backfill"; steamId: string; shareCode: string };

export const inboxDir = (dataDir: string) => path.join(dataDir, "inbox");

/** Keeps requests posted in the same millisecond in the order they were posted (names sort by it). */
let posted = 0;

export function postToInbox(dataDir: string, item: InboxItem) {
  const dir = inboxDir(dataDir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const seq = String(posted++ % 1e6).padStart(6, "0");
  const name = `${Date.now()}-${seq}-${Math.random().toString(36).slice(2, 8)}.json`;
  fs.writeFileSync(path.join(dir, `${name}.tmp`), JSON.stringify(item), { mode: 0o600 });
  fs.renameSync(path.join(dir, `${name}.tmp`), path.join(dir, name));
}

export function readInbox(dataDir: string): { file: string; item: InboxItem }[] {
  const dir = inboxDir(dataDir);
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith(".json")).sort();
  } catch {
    return [];
  }
  const out: { file: string; item: InboxItem }[] = [];
  for (const n of names) {
    const file = path.join(dir, n);
    try {
      out.push({ file, item: JSON.parse(fs.readFileSync(file, "utf8")) as InboxItem });
    } catch {
      fs.rmSync(file, { force: true });
    }
  }
  return out;
}

/** Applies queued requests to the state and deletes them. Returns what changed, for the log. */
export function applyInbox(dataDir: string, state: State, now: number): string[] {
  const done: string[] = [];
  for (const { file, item } of readInbox(dataDir)) {
    applyItem(state, item, now);
    done.push(
      item.action === "add"
        ? `Now following ${item.player.steamId}.`
        : item.action === "remove"
          ? `Stopped following ${item.steamId}.`
          : `Backfilling ${item.steamId} from ${item.shareCode}.`,
    );
    fs.rmSync(file, { force: true });
  }
  return done;
}

export function applyItem(state: State, item: InboxItem, now: number) {
  if (item.action === "remove") {
    state.players = state.players.filter((p) => p.steamId !== item.steamId);
    return;
  }
  if (item.action === "backfill") {
    const p = state.players.find((x) => x.steamId === item.steamId);
    if (!p) return;
    p.backfillFrom = item.shareCode;
    addMatch(state, item.shareCode, p.steamId, now);
    return;
  }
  const p = item.player;
  const i = state.players.findIndex((x) => x.steamId === p.steamId);
  if (i >= 0) state.players[i] = p;
  else state.players.push(p);
  // The share code they gave is a match too: save its demo as well.
  addMatch(state, p.lastCode, p.steamId, now);
}
