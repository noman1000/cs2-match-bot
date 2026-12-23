// What the bot remembers between runs: the players it follows and every match it has found.
// One small JSON file, written atomically so a crash or `docker stop` can't leave it half-written.
import fs from "node:fs";
import path from "node:path";

export interface Player {
  steamId: string;
  /** Match history authentication code (help.steampowered.com), encrypted if there's a LOGIN_KEY. Never leaves the bot. */
  authCode: string;
  /** The newest share code seen for this player; Steam is asked for the one after it. */
  lastCode: string;
  addedAt: number;
  /** Why the last check failed, shown in `list` and /status until a check succeeds. */
  error?: string;
  /**
   * Set by `backfill`: the older share code the bot is walking forward from. Cleared once the
   * walk catches up with `lastCode`. Separate from `lastCode`, so new matches keep coming meanwhile.
   */
  backfillFrom?: string;
}

export type MatchStatus =
  | "pending" // found, demo not saved yet
  | "downloaded"
  | "no-demo" // Valve has no demo for it (never recorded, or GC never answered)
  | "expired" // Valve already deleted it
  | "failed";

export interface Match {
  shareCode: string;
  matchId: string;
  /** Followed players who were in this match. */
  players: string[];
  status: MatchStatus;
  attempts: number;
  foundAt: number;
  nextTryAt?: number;
  matchTime?: number;
  demoUrl?: string;
  file?: string;
  /** Map name from the demo header, read once the demo is saved. */
  map?: string | null;
  error?: string;
}

export interface State {
  players: Player[];
  /** Keyed by match id, so two followed friends in one match share one download. */
  matches: Record<string, Match>;
}

export class Store {
  file: string;
  state: State;

  constructor(file: string) {
    this.file = file;
    this.state = Store.read(file);
  }

  static read(file: string): State {
    try {
      const s = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<State>;
      return { players: s.players ?? [], matches: s.matches ?? {} };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") return { players: [], matches: {} };
      throw new Error(`Couldn't read ${file}: ${(e as Error).message}`);
    }
  }

  /** Picks up edits made by another process (e.g. `add-player` while the bot runs). */
  reload() {
    this.state = Store.read(this.file);
  }

  save() {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const tmp = `${this.file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 }); // it holds auth codes
    fs.renameSync(tmp, this.file);
  }
}
