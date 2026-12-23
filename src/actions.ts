// Following a player and starting a backfill, shared by the command line and the app's API.
// Both check the details with Steam first, then queue the change for the running bot (inbox.ts).
import type { Config } from "./config.ts";
import type { Player } from "./store.ts";
import { postToInbox } from "./inbox.ts";
import { LockedTokenError, openText, sealText } from "./login-token.ts";
import { isAuthCode, isShareCode, isSteamId64, nextShareCode, SteamApiError } from "./steam-api.ts";

/** A problem with what the user typed: shown to them as is (HTTP 400 in the API). */
export class InputError extends Error {}

/** A followed player's auth code, which may be stored encrypted. */
export function authCodeOf(p: Player, loginKey: string): string {
  try {
    return openText(p.authCode, loginKey);
  } catch (e) {
    if (e instanceof LockedTokenError) throw new SteamApiError(0, "This player's authentication code can't be decrypted here. Follow them again.");
    throw e;
  }
}

/** Pulls a share code out of whatever was pasted (a bare code, or a steam:// link containing one). */
export function cleanShareCode(input: string): string {
  const m = /CSGO(-[A-Za-z0-9]{5}){5}/.exec(input);
  const code = m ? m[0] : input.trim();
  if (!isShareCode(code)) throw new InputError("That doesn't look like a share code (CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx).");
  return code;
}

export async function followPlayer(config: Config, input: { steamId: string; authCode: string; shareCode: string }): Promise<string> {
  const steamId = input.steamId.trim();
  if (!isSteamId64(steamId)) throw new InputError("That isn't a SteamID64 (17 digits starting with 7656).");
  const authCode = input.authCode.trim().toUpperCase();
  if (!isAuthCode(authCode)) throw new InputError("That doesn't look like a match history authentication code (AAAA-AAAAA-AAAA).");
  const shareCode = cleanShareCode(input.shareCode);

  // Asking Steam for the next code proves the key, auth code and share code all belong together.
  try {
    await nextShareCode(config.apiKey, steamId, authCode, shareCode);
  } catch (e) {
    if (e instanceof SteamApiError) throw new InputError(`Steam didn't accept those details: ${e.message}`);
    throw e;
  }
  postToInbox(config.dataDir, { action: "add", player: { steamId, authCode: sealText(authCode, config.loginKey), lastCode: shareCode, addedAt: Date.now() } });
  return steamId;
}

/** Finds whose match the share code is (Steam only accepts a code from that player's history) and queues the backfill. */
export async function startBackfill(config: Config, players: Player[], input: string): Promise<string> {
  if (players.length === 0) throw new InputError("The bot isn't following anyone yet. Follow a player first.");
  const shareCode = cleanShareCode(input);
  let lastError: Error | null = null;
  for (const p of players) {
    try {
      await nextShareCode(config.apiKey, p.steamId, authCodeOf(p, config.loginKey), shareCode);
    } catch (e) {
      if (!(e instanceof SteamApiError && e.status === 412)) lastError = e as Error;
      continue; // 412: not this player's match
    }
    postToInbox(config.dataDir, { action: "backfill", steamId: p.steamId, shareCode });
    return p.steamId;
  }
  if (lastError) throw new Error(`Couldn't check that share code with Steam: ${lastError.message}`);
  throw new InputError("Steam doesn't recognise that share code as a match of anyone the bot follows.");
}
