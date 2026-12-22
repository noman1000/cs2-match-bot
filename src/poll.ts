// One pass of the bot: find each player's new matches, then try to save every demo still pending.
import { GcUnavailableError, type GameCoordinator } from "./gc.ts";
import type { Match, Player, State } from "./store.ts";
import { matchIdOf, SteamApiError } from "./steam-api.ts";
import { DemoGoneError, demoBaseName, demoTime } from "./download.ts";

/** Give up on a match after this many tries (with the retry delays below, about a day). */
export const MAX_ATTEMPTS = 8;
/**
 * Valve keeps demos for a few weeks, so a "not found" for a match younger than this means the demo
 * isn't on the replay server yet (it can take a while after the match), not that it's gone.
 */
export const RECENT_MS = 7 * 24 * 60 * 60_000;
/** New share codes taken per player per pass, so a long backlog can't hog the bot. */
const MAX_NEW_PER_PASS = 30;

export interface PollDeps {
  state: State;
  save: () => void;
  nextCode: (player: Player, knownCode: string) => Promise<string | null>;
  gc: GameCoordinator;
  download: (url: string, baseName: string, matchTime: number | null) => Promise<string>;
  /** A demo of the match that's already on disk, so it isn't downloaded again. */
  existing?: (matchId: string, demoUrl?: string) => string | null;
  log: (msg: string) => void;
  now?: () => number;
}

/** Records a match found for a player. Returns it, or the existing record if another player found it first. */
export function addMatch(state: State, shareCode: string, steamId: string, now: number): Match {
  const matchId = matchIdOf(shareCode);
  const existing = state.matches[matchId];
  if (existing) {
    if (!existing.players.includes(steamId)) existing.players.push(steamId);
    return existing;
  }
  const m: Match = { shareCode, matchId, players: [steamId], status: "pending", attempts: 0, foundAt: now };
  state.matches[matchId] = m;
  return m;
}

/** Waits a bit longer after each failed try: 2 min, 5 min, 15 min, 30 min, then hourly to 4 h. */
export function retryDelay(attempts: number): number {
  const minutes = [2, 5, 15, 30, 60, 120, 240][Math.min(attempts - 1, 6)] ?? 240;
  return minutes * 60_000;
}

export async function pollOnce(d: PollDeps): Promise<{ found: number; saved: number }> {
  const now = d.now ?? Date.now;
  let found = 0;
  let saved = 0;

  for (const p of d.state.players) {
    try {
      for (let i = 0; i < MAX_NEW_PER_PASS; i++) {
        const next = await d.nextCode(p, p.lastCode);
        if (!next) break;
        addMatch(d.state, next, p.steamId, now());
        p.lastCode = next;
        found++;
      }
      found += await backfillStep(p, d, now);
      delete p.error;
    } catch (e) {
      p.error = (e as Error).message;
      d.log(`Player ${p.steamId}: ${p.error}`);
      if (e instanceof SteamApiError && e.status === 429) break;
    }
    d.save();
  }

  // Earlier versions gave up on a recent match at its first "not found"; try those again.
  for (const m of Object.values(d.state.matches)) {
    if (m.status === "expired" && m.attempts < MAX_ATTEMPTS && isRecent(m, now())) {
      m.status = "pending";
      delete m.nextTryAt;
    }
  }

  const pending = Object.values(d.state.matches)
    .filter((m) => m.status === "pending" && (m.nextTryAt ?? 0) <= now())
    .sort((a, b) => a.foundAt - b.foundAt);
  let gcDown = false;
  for (const m of pending) {
    if (gcDown && !m.demoUrl) continue; // waits for the Game Coordinator without using up a try
    try {
      if (await processMatch(m, d, now)) saved++;
    } catch (e) {
      if (!(e instanceof GcUnavailableError)) throw e;
      gcDown = true;
      d.log(`Can't ask Valve for demo links yet: ${e.message}`);
    }
    d.save();
  }
  return { found, saved };
}

/**
 * Walks a backfill forward from an older share code, up to MAX_NEW_PER_PASS matches a pass, and
 * stops when it reaches the matches the normal check already knows. Returns how many it found.
 */
async function backfillStep(p: Player, d: PollDeps, now: () => number): Promise<number> {
  let found = 0;
  while (p.backfillFrom && found < MAX_NEW_PER_PASS) {
    let next: string | null;
    try {
      next = await d.nextCode(p, p.backfillFrom);
    } catch (e) {
      if (!(e instanceof SteamApiError && e.status === 412)) throw e;
      // Steam no longer accepts the code: drop the backfill rather than retry it forever.
      d.log(`Backfill for ${p.steamId} stopped: Steam doesn't accept ${p.backfillFrom} any more.`);
      delete p.backfillFrom;
      break;
    }
    if (!next || next === p.lastCode) {
      delete p.backfillFrom;
      d.log(`Backfill for ${p.steamId} has caught up with the newest match.`);
      break;
    }
    if (!d.state.matches[matchIdOf(next)]) found++;
    addMatch(d.state, next, p.steamId, now());
    p.backfillFrom = next;
  }
  return found;
}

async function processMatch(m: Match, d: PollDeps, now: () => number): Promise<boolean> {
  if (alreadyHere(m, d)) return false;
  m.attempts++;
  try {
    if (!m.demoUrl) {
      const info = await d.gc.requestGame(m.shareCode);
      if (info?.matchTime) m.matchTime = info.matchTime;
      if (!info?.demoUrl) {
        // Right after a match the Game Coordinator may not have the demo yet; some never get one.
        return retryOrGiveUp(m, now, "no-demo", "Valve has no demo for this match.");
      }
      m.demoUrl = info.demoUrl;
      if (alreadyHere(m, d)) return false;
    }
    m.file = await d.download(m.demoUrl, demoBaseName(m.matchId, m.matchTime ?? null), m.matchTime ?? null);
    m.status = "downloaded";
    delete m.error;
    delete m.nextTryAt;
    d.log(`Saved match ${m.matchId} to ${m.file}.`);
    return true;
  } catch (e) {
    if (e instanceof GcUnavailableError) {
      m.attempts--;
      throw e;
    }
    if (e instanceof DemoGoneError && isRecent(m, now())) {
      // Ask the Game Coordinator for the link again next time too, in case it changes.
      delete m.demoUrl;
      d.log(`Match ${m.matchId}: Valve's demo server doesn't have this demo yet; trying again later.`);
      return retryOrGiveUp(m, now, "expired", "Valve's demo server didn't have this demo.");
    }
    if (e instanceof DemoGoneError) {
      m.status = "expired";
      m.error = e.message;
      d.log(`Match ${m.matchId}: ${e.message}`);
      return false;
    }
    d.log(`Match ${m.matchId}: ${(e as Error).message}`);
    return retryOrGiveUp(m, now, "failed", (e as Error).message);
  }
}

/** Takes a demo that's already on disk as this match's download. */
function alreadyHere(m: Match, d: PollDeps): boolean {
  const file = d.existing?.(m.matchId, m.demoUrl);
  if (!file) return false;
  m.file = file;
  m.matchTime ??= demoTime(file);
  m.status = "downloaded";
  delete m.error;
  delete m.nextTryAt;
  d.log(`Match ${m.matchId} is already on disk (${file}); not downloading it again.`);
  return true;
}

function isRecent(m: Match, now: number): boolean {
  return now - (m.matchTime ?? m.foundAt) < RECENT_MS;
}

function retryOrGiveUp(m: Match, now: () => number, finalStatus: "no-demo" | "failed" | "expired", error: string): false {
  m.error = error;
  if (m.attempts >= MAX_ATTEMPTS) {
    m.status = finalStatus;
    delete m.nextTryAt;
  } else {
    m.nextTryAt = now() + retryDelay(m.attempts);
  }
  return false;
}
