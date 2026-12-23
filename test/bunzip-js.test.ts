// The JavaScript bzip2 fallback, used where there's no bzip2 command (the Windows app runs the bot
// without Docker). Its own file: the choice is made once per process, and this one forces "js".
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { execFileSync } from "node:child_process";

process.env.MATCH_BOT_BUNZIP = "js"; // (not BZIP2: bzip2 itself reads that variable for its options)
const { downloadDemo } = await import("../src/download.ts");

let hasBzip2 = true;
try {
  execFileSync("bzip2", ["--help"], { stdio: "ignore" });
} catch {
  hasBzip2 = false;
}

test("unpacks .dem.bz2 downloads without a bzip2 command", { skip: !hasBzip2 && "bzip2 not installed (needed to make the test file)" }, async () => {
  const demo = Buffer.concat([Buffer.from("PBDEMS2\0"), Buffer.alloc(300_000, 3), Buffer.from("end")]);
  // Compress from a file: piping this much into bzip2 through stdin is flaky on Windows.
  const src = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-bz-src-")), "demo.dem");
  fs.writeFileSync(src, demo);
  const packed = execFileSync("bzip2", ["-c", src]);
  const server = http.createServer((req, res) => {
    if (req.url === "/ok.dem.bz2") res.end(packed);
    else res.end(Buffer.from("BZh9 but not really bzip2 data"));
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "match-bot-bunzip-"));
  try {
    const file = await downloadDemo(`${base}/ok.dem.bz2`, dir, "m", null, { allowed: () => true });
    assert.deepEqual(fs.readFileSync(file), demo);
    await assert.rejects(downloadDemo(`${base}/bad.dem.bz2`, dir, "bad", null, { allowed: () => true }), /damaged/);
    await assert.rejects(downloadDemo(`${base}/ok.dem.bz2`, dir, "big", null, { allowed: () => true, maxBytes: 100_000 }), /too large/);
    assert.deepEqual(fs.readdirSync(dir), ["m.dem"]);
  } finally {
    server.close();
  }
});
