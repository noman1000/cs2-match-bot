// Settings come from the environment (docker-compose passes match-bot/.env through).
import path from "node:path";

export interface Config {
  /** Steam Web API key, for following each player's share codes. */
  apiKey: string;
  /** Where the bot keeps its login token and what it has seen. */
  dataDir: string;
  /** Where finished demos go. The desktop app watches this folder. */
  demosDir: string;
  pollMinutes: number;
  statusPort: number;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const num = (name: string, fallback: number, min: number) => {
    const v = Number(env[name] ?? "");
    return Number.isFinite(v) && v >= min ? v : fallback;
  };
  return {
    apiKey: (env.STEAM_API_KEY ?? "").trim(),
    dataDir: path.resolve(env.DATA_DIR ?? "data"),
    demosDir: path.resolve(env.DEMOS_DIR ?? "demos"),
    pollMinutes: num("POLL_MINUTES", 10, 2),
    statusPort: num("STATUS_PORT", 8730, 1),
  };
}

export const tokenFile = (c: Config) => path.join(c.dataDir, "refresh-token");
export const stateFile = (c: Config) => path.join(c.dataDir, "state.json");
