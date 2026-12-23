// Encrypts the API with the one thing Postplant and the bot already share: BOT_TOKEN. It's TLS with a
// key made from the token (a pre-shared key) instead of certificates, so there is nothing to set up,
// the token itself is never sent, and each side proves to the other that it knows it. Every connection
// also has keys of its own (ECDHE), so recorded traffic stays unreadable even if the token leaks later.
// Plain and encrypted connections use the same port: the first byte tells them apart.
import type http from "node:http";
import type net from "node:net";
import tls from "node:tls";
import { hkdfSync } from "node:crypto";

/** A shorter token could be guessed from recorded traffic. The installers make 48 characters. */
export const MIN_TOKEN = 24;

/** Both sides need exactly these. (Node offers pre-shared keys of your own for TLS 1.2 only.) */
export const TLS_OPTIONS = { minVersion: "TLSv1.2", maxVersion: "TLSv1.2", ciphers: "ECDHE-PSK-CHACHA20-POLY1305" } as const;

/** The connection key both sides make from the token. */
export function tokenKey(token: string): Buffer {
  return Buffer.from(hkdfSync("sha256", token, "", "cs2-match-bot tls v1", 32));
}

const TLS_HANDSHAKE = 0x16;
const FIRST_BYTE_MS = 15_000;

/** Lets an HTTP server take encrypted connections too, on the port it already has. */
export function acceptEncrypted(server: http.Server, token: string, refused: (from: string | undefined) => void) {
  const key = tokenKey(token);
  const serveHttp = server.listeners("connection") as ((s: net.Socket) => void)[];
  const http = (s: net.Socket) => serveHttp.forEach((serve) => serve.call(server, s));
  const secure = tls.createServer({ ...TLS_OPTIONS, handshakeTimeout: FIRST_BYTE_MS, pskCallback: () => key }, http);
  secure.on("tlsClientError", (_e, s) => {
    refused(s.remoteAddress);
    s.destroy();
  });

  server.removeAllListeners("connection");
  server.on("connection", (socket: net.Socket) => {
    const giveUp = () => socket.destroy();
    socket.on("error", giveUp);
    socket.setTimeout(FIRST_BYTE_MS, giveUp);
    socket.once("data", (first: Buffer) => {
      socket.setTimeout(0);
      socket.off("timeout", giveUp);
      socket.pause();
      socket.unshift(first);
      if (first[0] === TLS_HANDSHAKE) secure.emit("connection", socket);
      else http(socket);
      process.nextTick(() => socket.resume());
    });
  });
}
