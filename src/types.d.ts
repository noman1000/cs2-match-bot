// globaloffensive ships no types; this covers the parts the bot uses.
declare module "globaloffensive" {
  import type { EventEmitter } from "node:events";

  interface RoundStats {
    reservationid?: string | null;
    /** The demo's download link (http://replayNNN.valve.net/730/<id>.dem.bz2). */
    map?: string | null;
  }
  interface MatchInfo {
    matchid?: string | null;
    matchtime?: number | null;
    roundstatsall?: RoundStats[];
  }

  class GlobalOffensive extends EventEmitter {
    constructor(steamUser: unknown);
    haveGCSession: boolean;
    requestGame(shareCodeOrDetails: string | { matchId: string; outcomeId: string; token: string }): void;
    on(event: "connectedToGC", listener: () => void): this;
    on(event: "disconnectedFromGC", listener: (reason: number) => void): this;
    on(event: "matchList", listener: (matches: MatchInfo[]) => void): this;
    on(event: string, listener: (...args: any[]) => void): this;
  }
  export default GlobalOffensive;
  export type { MatchInfo, RoundStats };
}

declare module "unbzip2-stream" {
  import type { Transform } from "node:stream";
  export default function unbzip2(): Transform;
}

declare module "globaloffensive-sharecode" {
  const sharecode: {
    ShareCode: new (code: string) => { decode(): { matchId: string; outcomeId: string; token: string } };
  };
  export default sharecode;
}
