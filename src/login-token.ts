// The Steam login token on disk. With LOGIN_KEY set it's encrypted (AES-256-GCM), so a copy of
// data/ alone is no login. Postplant sets it for the bot it runs and keeps the key encrypted by
// Windows; in Docker it's optional, and without it the token is a plain file as before.
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import fs from "node:fs";

const PREFIX = "enc1:";
const IV = 12;
const TAG = 16;

/** The saved token is encrypted and LOGIN_KEY is missing or isn't the one it was saved with. */
export class LockedTokenError extends Error {}

const aesKey = (key: string) => createHash("sha256").update(key).digest();

function encrypt(token: string, key: string): string {
  const iv = randomBytes(IV);
  const c = createCipheriv("aes-256-gcm", aesKey(key), iv);
  const body = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return PREFIX + Buffer.concat([iv, c.getAuthTag(), body]).toString("base64");
}

function decrypt(stored: string, key: string): string {
  const data = Buffer.from(stored.slice(PREFIX.length), "base64");
  try {
    const d = createDecipheriv("aes-256-gcm", aesKey(key), data.subarray(0, IV), { authTagLength: TAG });
    d.setAuthTag(data.subarray(IV, IV + TAG));
    return Buffer.concat([d.update(data.subarray(IV + TAG)), d.final()]).toString("utf8");
  } catch {
    throw new LockedTokenError();
  }
}

/** Saves the token, encrypted if there's a key. */
export function writeToken(file: string, token: string, key: string): void {
  if (!key) return fs.writeFileSync(file, token, { mode: 0o600 });
  // Through a second file, so a crash halfway doesn't lose the login.
  fs.writeFileSync(`${file}.tmp`, encrypt(token, key), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/** The saved token. One saved as plain text is encrypted now that there's a key. Throws when there's no file. */
export function readToken(file: string, key: string): string {
  const stored = fs.readFileSync(file, "utf8").trim();
  if (stored.startsWith(PREFIX)) {
    if (!key) throw new LockedTokenError();
    return decrypt(stored, key);
  }
  if (key && stored) writeToken(file, stored, key);
  return stored;
}
