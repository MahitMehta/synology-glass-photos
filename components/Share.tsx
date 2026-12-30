"use client";
import { useEffect, useRef, useState } from "react";
import type { Item, Space } from "@/lib/types";
import { Glass } from "./Glass";

export const originalUrl = (space: Space, i: Item) => `/api/original?space=${space}&unit=${i.u}&name=${encodeURIComponent(i.fn)}`;

/** Sharing holds the whole file in memory. Larger ones are downloaded instead. */
const MAX_SHARE = 300e6;

/** Phones and tablets get the system share sheet, with Save Image in it. Computers just download. */
const canShare = (file: File) => matchMedia("(pointer: coarse)").matches && !!navigator.canShare?.({ files: [file] });

export function Share({ item, space }: { item: Item; space: Space }) {
  const [state, setState] = useState<"" | "busy" | "ready" | "failed">("");
  const file = useRef<File>(null);
  const load = useRef<AbortController>(null);
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    setTouch(matchMedia("(pointer: coarse)").matches && !!navigator.canShare);
    return () => load.current?.abort();
  }, []);

  function download() {
    const a = document.createElement("a");
    a.href = originalUrl(space, item);
    a.download = item.fn;
    a.click();
    setState("");
  }

  async function send(f: File) {
    try {
      await navigator.share({ files: [f] });
    } catch (e) {
      // Browsers only allow sharing just after a tap. If fetching took too long, ask for another.
      if ((e as Error).name === "NotAllowedError" && !file.current) {
        file.current = f;
        return setState("ready");
      }
      if ((e as Error).name !== "AbortError") return setState("failed");
    }
    setState("");
  }

  async function press() {
    if (file.current) return send(file.current);
    const type = item.k === "video" ? "video/mp4" : "image/jpeg";
    if (!canShare(new File(["x"], item.fn, { type }))) return download();
    setState("busy");
    const ctl = (load.current = new AbortController());
    try {
      const res = await fetch(originalUrl(space, item), { signal: ctl.signal });
      if (!res.ok) throw new Error(String(res.status));
      if (Number(res.headers.get("content-length")) > MAX_SHARE) {
        ctl.abort();
        return download();
      }
      const f = new File([await res.blob()], item.fn, { type: res.headers.get("content-type") ?? type });
      if (!canShare(f)) return download();
      await send(f);
    } catch {
      if (!ctl.signal.aborted) setState("failed");
    }
  }

  return (
    <>
      <Glass className="round share">
        <button aria-label={touch ? "Share" : "Download"} aria-busy={state === "busy"} disabled={state === "busy"} onClick={() => void press()}>
          {state === "busy" ? (
            <span className="spinner" />
          ) : (
            <svg viewBox="0 0 24 24">
              <path d={touch ? "M12 15V3.5M8 7l4-4 4 4M8 10.5H6v10h12v-10h-2" : "M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14"} />
            </svg>
          )}
        </button>
      </Glass>
      <div className="note" role="status">
        {(state === "ready" || state === "failed") && (
          <Glass>{state === "ready" ? "Ready. Tap Share again." : "Couldn't get this file. Try again."}</Glass>
        )}
      </div>
    </>
  );
}
