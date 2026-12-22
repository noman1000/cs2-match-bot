// Downloads a demo from Valve's replay servers and unpacks it to a plain .dem. Plain .dem files let
// the desktop app read the map name from the header and open them without unpacking.
// The file is written as <name>.dem.part and renamed when complete, so the app never lists a
// half-written demo.
import fs from "node:fs";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import unbzip2 from "unbzip2-stream";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export class DemoGoneError extends Error {}

export async function downloadDemo(
  url: string,
  destDir: string,
  baseName: string,
  mtimeMs: number | null,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(15 * 60_000) });
  if (res.status === 404 || res.status === 410) throw new DemoGoneError("Valve has already deleted this demo (they keep them for a few weeks).");
  if (!res.ok || !res.body) throw new Error(`The replay server answered HTTP ${res.status}.`);

  fs.mkdirSync(destDir, { recursive: true });
  const final = path.join(destDir, `${baseName}.dem`);
  const part = `${final}.part`;
  const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream);
  try {
    if (/\.bz2($|\?)/i.test(url)) await bunzip(body, part);
    else await pipeline(body, fs.createWriteStream(part));
    fs.renameSync(part, final);
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  if (mtimeMs) {
    // Dated to when the match was played, so the app sorts bot demos by match time.
    const t = new Date(mtimeMs);
    fs.utimesSync(final, t, t);
  }
  return final;
}

/** Whether the system has a bzip2 command (the Docker image does; Windows doesn't). Checked once. */
let systemBzip2: boolean | null = null;
function hasSystemBzip2(): boolean {
  if (systemBzip2 === null) {
    if (process.env.MATCH_BOT_BUNZIP === "js") systemBzip2 = false;
    else {
      const r = spawnSync("bzip2", ["--help"], { stdio: "ignore", windowsHide: true });
      systemBzip2 = !r.error;
    }
  }
  return systemBzip2;
}

/** Unpacks a streamed .bz2 into a file without holding it in memory: system bzip2 (fast) or a JS fallback. */
async function bunzip(input: Readable, outFile: string) {
  if (hasSystemBzip2()) return bunzipSystem(input, outFile);
  try {
    await pipeline(input, unbzip2(), fs.createWriteStream(outFile));
  } catch (e) {
    throw new Error(`The demo download was damaged (${(e as Error).message}).`);
  }
}

/** Streams through the system bzip2, the fastest way. */
async function bunzipSystem(input: Readable, outFile: string) {
  const child = spawn("bzip2", ["-dc"], { stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (d) => (stderr += d));
  const exited = new Promise<number>((resolve, reject) => {
    child.on("error", (e) => reject(new Error(`Couldn't run bzip2 (${e.message}).`)));
    child.on("close", (code) => resolve(code ?? 1));
  });
  await Promise.all([pipeline(input, child.stdin), pipeline(child.stdout, fs.createWriteStream(outFile))]);
  const code = await exited;
  if (code !== 0) throw new Error(`The demo download was damaged (bzip2: ${stderr.trim() || `exit ${code}`}).`);
}

/** The name CS2 gives a demo it downloads itself: match730_<the link's file name>_<replay server>.dem. */
export function cs2DemoName(url: string): string | null {
  const m = /^https?:\/\/replay(\d+)\.[^/]+\/730\/(\d+_\d+)\.dem/i.exec(url);
  return m ? `match730_${m[2]}_${m[1]}.dem` : null;
}

/**
 * A demo of this match that's already on disk: one the bot saved (also before its match list was
 * lost or started over), or, once the link is known, one CS2 downloaded. Finished files only, since
 * downloads carry .part until they're complete.
 */
export function findDemo(dirs: string[], matchId: string, demoUrl?: string): string | null {
  const own = new RegExp(`^(\\d{4}-\\d{2}-\\d{2}_\\d{4}|match)_${matchId}\\.dem$`, "i");
  const cs2 = demoUrl ? cs2DemoName(demoUrl)?.toLowerCase() : undefined;
  for (const dir of dirs) {
    let names: string[];
    try {
      names = fs.readdirSync(dir);
    } catch {
      continue; // no such folder
    }
    for (const name of names) {
      if (!own.test(name) && name.toLowerCase() !== cs2) continue;
      const file = path.join(dir, name);
      try {
        const st = fs.statSync(file);
        if (st.isFile() && st.size > 0) return file;
      } catch {
        // gone in the meantime
      }
    }
  }
  return null;
}

/** When a demo's match was played: from the bot's file name, else the file's date. */
export function demoTime(file: string): number {
  const m = /^(\d{4}-\d{2}-\d{2})_(\d{2})(\d{2})_\d+\.dem$/i.exec(path.basename(file));
  return m ? Date.parse(`${m[1]}T${m[2]}:${m[3]}:00Z`) : fs.statSync(file).mtimeMs;
}

/** File name for a match: when it was played, then the match id, e.g. 2026-12-12_2130_3230642215713767580. */
export function demoBaseName(matchId: string, matchTime: number | null): string {
  if (!matchTime) return `match_${matchId}`;
  const iso = new Date(matchTime).toISOString(); // 2026-12-12T21:30:00.000Z
  return `${iso.slice(0, 10)}_${iso.slice(11, 13)}${iso.slice(14, 16)}_${matchId}`;
}
