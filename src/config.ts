// Settings come from the environment (docker-compose passes match-bot/.env through).
import path from "node:path";

export interface Config {
  /** Steam Web API key, for following each player's share codes. */
  apiKey: string;
  /** Where the bot keeps its login token and what it has seen. */
  dataDir: string;
  /** Where finished demos go. The desktop app watches this folder. */
  demosDir: string;
  /** Other folders that may already have a match's demo (e.g. CS2's replays folder); never written to. */
  otherDemoDirs: string[];
  pollMinutes: number;
  statusPort: number;
  /** Password the app sends to use the API. Without it the API is off. */
  apiToken: string;
  /** Encrypts the saved Steam login token and auth codes (see login-token.ts). Empty: saved as plain text. */
  loginKey: string;
  /** Refuse API requests that aren't encrypted (older versions of Postplant, HTTPS proxies). */
  requireEncryption: boolean;
  /** Address the API listens on: only this computer, except in Docker (0.0.0.0 there; the port mapping limits it). */
  listenHost: string;
  /** Run by the desktop app: quit when the app closes our stdin (or dies). */
  exitWithStdin: boolean;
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
    otherDemoDirs: (env.OTHER_DEMO_DIRS ?? "").split(path.delimiter).filter((d) => d.trim()).map((d) => path.resolve(d.trim())),
    pollMinutes: num("POLL_MINUTES", 10, 2),
    statusPort: num("STATUS_PORT", 8730, 1),
    apiToken: (env.BOT_TOKEN ?? "").trim(),
    loginKey: (env.LOGIN_KEY ?? "").trim(),
    requireEncryption: /^(1|true|yes|on)$/i.test((env.REQUIRE_ENCRYPTION ?? "").trim()),
    listenHost: (env.LISTEN_HOST ?? "").trim() || "127.0.0.1",
    exitWithStdin: env.EXIT_WITH_STDIN === "1",
  };
}

export const tokenFile = (c: Config) => path.join(c.dataDir, "refresh-token");
export const stateFile = (c: Config) => path.join(c.dataDir, "state.json");
