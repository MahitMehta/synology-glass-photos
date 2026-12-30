import { pickSize, type Item, type Space } from "@/lib/types";
import { thumbUrl } from "./thumbs";

export const originalUrl = (space: Space, i: Item) => `/api/original?space=${space}&unit=${i.u}&name=${encodeURIComponent(i.fn)}`;

/** Original if this browser can play it, else a version the NAS has already transcoded. */
function videoQuality(i: Item) {
  const codec = (i.vc ?? "").toLowerCase();
  const probe = document.createElement("video");
  const mp4 = /mp4|mov|m4v/.test((i.ct ?? "").toLowerCase());
  if (mp4 && /h264|avc/.test(codec)) return "raw";
  if (mp4 && /hevc|h265/.test(codec) && probe.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"')) return "raw";
  return ["orig_h264", "high", "medium", "low", "mobile"].find((q) => i.vq?.includes(q)) ?? "raw";
}

export const videoUrl = (space: Space, i: Item) => `/api/video?space=${space}&id=${i.id}&unit=${i.u}&quality=${videoQuality(i)}`;

export interface Source {
  url: string;
  name: string;
}

/** The version on screen: the NAS's large preview of a photo, or the video as it's playing. */
export function viewed(space: Space, i: Item): Source | null {
  const base = i.fn.replace(/\.[^.]+$/, "");
  if (i.k === "video") return { url: videoUrl(space, i), name: videoQuality(i) === "raw" ? i.fn : `${base}.mp4` };
  const size = i.ck ? pickSize(i, "xl") : null;
  return size && { url: thumbUrl(space, i, size), name: `${base}.jpg` };
}
