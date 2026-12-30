/**
 * Where photos come from: the personal library, the Shared Space, one of the user's own
 * albums (`album:<id>`), or an album someone shared with them (`share:<passphrase>`).
 */
export type Space = "personal" | "shared" | `album:${number}` | `share:${string}`;

export const isAlbum = (s: Space) => s.startsWith("album:") || s.startsWith("share:");

export interface Album {
  space: Space;
  name: string;
  count: number;
  owner?: string;
  /** Belongs to the signed-in user, rather than shared with them. */
  mine: boolean;
  /** Its owner allows looking, but not downloading. */
  locked?: boolean;
  cover?: { u: number; ck: string };
}
export type ThumbSize = "sm" | "m" | "xl";

export interface Day {
  y: number;
  m: number;
  d: number;
  n: number;
}

/** Compact photo record. Short keys: tens of thousands of these get stored and cloned. */
export interface Item {
  id: number;
  /** Taken time. Synology stores local wall-clock time as if it were UTC, in seconds. */
  t: number;
  k: "photo" | "video" | "live";
  /** Thumbnail unit id and version. `ck` changes whenever the thumbnail does. */
  u: number;
  ck: string;
  /** Sizes the NAS has generated. */
  sz: ThumbSize[];
  fn: string;
  /** Video only: duration in ms, codec, container, transcoded qualities. */
  dur?: number;
  vc?: string;
  ct?: string;
  vq?: string[];
}

/** Best generated size at or near the wanted one, as Synology's own client does. */
export function pickSize(item: Item, want: ThumbSize): ThumbSize | null {
  const order: Record<ThumbSize, ThumbSize[]> = {
    sm: ["sm", "m", "xl"],
    m: ["m", "sm", "xl"],
    xl: ["xl", "m", "sm"],
  };
  return order[want].find((s) => item.sz.includes(s)) ?? null;
}
