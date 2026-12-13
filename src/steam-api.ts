// Walks a player's match history one share code at a time through the Steam Web API. This is the
// same endpoint Leetify and similar sites use; it needs the player's match history authentication
// code, which they generate at help.steampowered.com (Games > CS2 > match history).
import sharecode from "globaloffensive-sharecode";

const SHARE_CODE = /^CSGO(-[A-Za-z0-9]{5}){5}$/;

export const isShareCode = (s: string) => SHARE_CODE.test(s.trim());
export const isSteamId64 = (s: string) => /^7656\d{13}$/.test(s.trim());
export const isAuthCode = (s: string) => /^[A-Za-z0-9]{4}-[A-Za-z0-9]{5}-[A-Za-z0-9]{4}$/.test(s.trim());

/** The match id inside a share code (a decimal string; it doesn't fit in a JS number). */
export function matchIdOf(shareCode: string): string {
  return decodeShareCode(shareCode).matchId;
}

export function decodeShareCode(shareCode: string): { matchId: string; outcomeId: string; token: string } {
  if (!isShareCode(shareCode)) throw new Error(`${shareCode} isn't a share code (CSGO-xxxxx-xxxxx-xxxxx-xxxxx-xxxxx).`);
  return new sharecode.ShareCode(shareCode.trim()).decode();
}

export class SteamApiError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/**
 * The share code of the match after `knownCode`, or null when there's no newer one yet.
 * Error messages never include the request URL: it carries the API key and the auth code.
 */
export async function nextShareCode(
  apiKey: string,
  steamId: string,
  authCode: string,
  knownCode: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | null> {
  const url = new URL("https://api.steampowered.com/ICSGOPlayers_730/GetNextMatchSharingCode/v1/");
  url.search = new URLSearchParams({ key: apiKey, steamid: steamId, steamidkey: authCode, knowncode: knownCode }).toString();
  let res: Response;
  try {
    res = await fetchImpl(url, { signal: AbortSignal.timeout(30_000) });
  } catch (e) {
    throw new SteamApiError(0, `Couldn't reach the Steam Web API (${(e as Error).name}).`);
  }
  if (res.status === 202) return null; // up to date
  if (res.status === 403)
    throw new SteamApiError(403, "Steam refused the request: check the Steam Web API key and this player's match history authentication code.");
  if (res.status === 412)
    throw new SteamApiError(412, "Steam doesn't recognise the last share code for this player. Re-add them with a recent share code.");
  if (res.status === 429) throw new SteamApiError(429, "Steam is rate limiting the bot; it will try again next time.");
  if (!res.ok) throw new SteamApiError(res.status, `The Steam Web API answered HTTP ${res.status}.`);
  const body = (await res.json().catch(() => null)) as { result?: { nextcode?: string } } | null;
  const code = body?.result?.nextcode;
  if (!code || code === "n/a") return null;
  if (!isShareCode(code)) throw new SteamApiError(res.status, "The Steam Web API sent back something that isn't a share code.");
  return code;
}
