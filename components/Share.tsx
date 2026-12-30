"use client";
import { useEffect, useRef, useState } from "react";
import { originalUrl, viewed, type Source } from "@/lib/client/media";
import type { Item, Space } from "@/lib/types";
import { Glass } from "./Glass";

/** Sharing holds the whole file in memory. Larger ones are downloaded instead. */
const MAX_SHARE = 300e6;

/** What the NAS answers when an album's owner hasn't allowed downloads. */
const NO_PERMISSION = 804;

const NOTES = {
  ready: "Ready. Tap Share again.",
  viewed: "Original not allowed. Using this version.",
  failed: "Couldn't get this file. Try again.",
};

/** Phones and tablets get the system share sheet, with Save Image in it. Computers just download. */
const canShare = (file: File) => matchMedia("(pointer: coarse)").matches && !!navigator.canShare?.({ files: [file] });

export function Share({ item, space, locked }: { item: Item; space: Space; locked: boolean }) {
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<keyof typeof NOTES>();
  const file = useRef<File>(null);
  const load = useRef<AbortController>(null);
  const [touch, setTouch] = useState(false);
  useEffect(() => {
    setTouch(matchMedia("(pointer: coarse)").matches && !!navigator.canShare);
    return () => load.current?.abort();
  }, []);

  useEffect(() => {
    if (!note || note === "ready") return;
    const t = setTimeout(() => setNote(undefined), 4000);
    return () => clearTimeout(t);
  }, [note]);

  /** Opens the original, or what's on screen if the album's owner doesn't allow that. */
  async function open(signal: AbortSignal): Promise<Source & { res: Response }> {
    if (!locked) {
      const original = { url: originalUrl(space, item), name: item.fn };
      const res = await fetch(original.url, { signal });
      if (res.ok) return { ...original, res };
      if ((await res.json()).code !== NO_PERMISSION) throw new Error(String(res.status));
    }
    const source = viewed(space, item);
    const res = source && (await fetch(source.url, { signal }));
    if (!res?.ok) throw new Error(String(res?.status));
    setNote("viewed");
    return { ...source!, res };
  }

  async function send(f: File) {
    try {
      await navigator.share({ files: [f] });
      if (file.current) setNote(undefined);
    } catch (e) {
      const { name } = e as Error;
      // Browsers only allow sharing just after a tap. If fetching took too long, ask for another.
      if (name === "NotAllowedError" && !file.current) {
        file.current = f;
        setNote("ready");
      } else if (name !== "AbortError") setNote("failed");
    }
  }

  async function press() {
    if (file.current) return send(file.current);
    const ctl = (load.current = new AbortController());
    setBusy(true);
    setNote(undefined);
    try {
      const { res, url, name } = await open(ctl.signal);
      const type = /\.mov$/i.test(name) ? "video/quicktime" : (res.headers.get("content-type") ?? "");
      if (!canShare(new File(["x"], name, { type })) || Number(res.headers.get("content-length")) > MAX_SHARE) {
        // The browser's own download asks again. This first try catches errors, which it would show badly.
        ctl.abort();
        const a = document.createElement("a");
        a.href = url;
        a.download = name;
        a.click();
      } else await send(new File([await res.blob()], name, { type }));
    } catch {
      if (!ctl.signal.aborted) setNote("failed");
    }
    setBusy(false);
  }

  return (
    <>
      <Glass className="round share">
        <button aria-label={touch ? "Share" : "Download"} aria-busy={busy} disabled={busy} onClick={() => void press()}>
          {busy ? (
            <span className="spinner" />
          ) : (
            <svg viewBox="0 0 24 24">
              <path d={touch ? "M12 15V3.5M8 7l4-4 4 4M8 10.5H6v10h12v-10h-2" : "M12 4v11M7.5 11l4.5 4.5 4.5-4.5M5 20h14"} />
            </svg>
          )}
        </button>
      </Glass>
      <div className="note" role="status">{note && <Glass>{NOTES[note]}</Glass>}</div>
    </>
  );
}
