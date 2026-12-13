// Reads the map name from the CDemoFileHeader that opens every CS2 demo (same logic as the
// desktop app's demos.rs), so the app can show the map without downloading the demo.
import fs from "node:fs";

export function readDemoMap(file: string): string | null {
  let fd: number | null = null;
  try {
    fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(4096);
    const n = fs.readSync(fd, buf, 0, buf.length, 0);
    return mapFromHeader(buf.subarray(0, n));
  } catch {
    return null;
  } finally {
    if (fd !== null) fs.closeSync(fd);
  }
}

export function mapFromHeader(b: Uint8Array): string | null {
  // "PBDEMS2\0", two u32 offsets, then the first frame: cmd, tick, size (varints) and the message.
  if (b.length < 16 || Buffer.from(b.subarray(0, 8)).toString("latin1") !== "PBDEMS2\0") return null;
  const pos = { i: 16 };
  const cmd = varint(b, pos);
  if (cmd === null || cmd & 64) return null; // compressed header: never seen in practice
  if (varint(b, pos) === null) return null; // tick
  const size = varint(b, pos);
  if (size === null) return null;
  const msg = b.subarray(pos.i, Math.min(pos.i + size, b.length));
  const j = { i: 0 };
  while (j.i < msg.length) {
    const tag = varint(msg, j);
    if (tag === null) return null;
    switch (tag & 7) {
      case 0:
        if (varint(msg, j) === null) return null;
        break;
      case 1:
        j.i += 8;
        break;
      case 5:
        j.i += 4;
        break;
      case 2: {
        const len = varint(msg, j);
        if (len === null || j.i + len > msg.length) return null;
        if (tag >> 3 === 5) {
          const s = Buffer.from(msg.subarray(j.i, j.i + len)).toString("utf8");
          return s || null;
        }
        j.i += len;
        break;
      }
      default:
        return null;
    }
  }
  return null;
}

function varint(b: Uint8Array, pos: { i: number }): number | null {
  let v = 0;
  for (let shift = 0; shift < 35; shift += 7) {
    const byte = b[pos.i++];
    if (byte === undefined) return null;
    v += (byte & 0x7f) * 2 ** shift;
    if (!(byte & 0x80)) return v;
  }
  return null;
}
