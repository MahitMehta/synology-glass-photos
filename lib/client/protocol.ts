import type { Space, ThumbSize } from "../types";

/** One wanted thumbnail. `k` identifies the picture, `size` the variant, `px` the decoded edge. */
export interface Want {
  k: string;
  u: number;
  ck: string;
  size: ThumbSize;
  px: number;
  /** Caller has no micro preview yet. */
  micro: boolean;
  /** Only make sure it's on disk; don't decode. */
  store: boolean;
}

export type ToWorker =
  | { t: "want"; space: Space; list: Want[]; cacheOnly: boolean }
  | { t: "blob"; id: number; u: number; ck: string }
  /** An album cover: fetched if needed, then kept until `covers` no longer lists it. */
  | { t: "cover"; id: number; space: Space; u: number; ck: string }
  | { t: "covers"; list: { u: number; ck: string }[] }
  | { t: "limit"; bytes: number }
  | { t: "stats"; id: number }
  /** `all` also drops album covers, for signing out. */
  | { t: "clear"; id: number; all: boolean };

export type FromWorker =
  | { t: "micro"; list: [string, ArrayBuffer][] }
  | { t: "bmp"; k: string; px: number; bmp: ImageBitmap; src: "disk" | "net" }
  | { t: "fail"; k: string }
  | { t: "auth" }
  | { t: "reply"; id: number; value: unknown };

export interface CacheStats {
  persistent: boolean;
  count: number;
  bytes: number;
  /** The limit in force: the chosen one, or less if the browser allows less. */
  cap: number;
  diskHits: number;
  netHits: number;
}
