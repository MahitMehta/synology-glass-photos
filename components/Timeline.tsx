"use client";
import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Engine, monthLabel, ZOOMS } from "@/lib/client/engine";
import { idbClear } from "@/lib/client/idb";
import { Library } from "@/lib/client/library";
import type { CacheStats } from "@/lib/client/protocol";
import { LIMITS, readLimit, saveLimit, Thumbs } from "@/lib/client/thumbs";
import { sectionAt, type Layout } from "@/lib/layout";
import type { Album } from "@/lib/types";
import { Albums } from "./Albums";
import { Glass } from "./Glass";
import { Scrubber } from "./Scrubber";
import { Viewer } from "./Viewer";

const read = (k: string, d: string) => localStorage.getItem(k) ?? d;
type Tab = "personal" | "shared" | "albums";
const TABS: [Tab, string][] = [
  ["personal", "Personal"],
  ["shared", "Shared"],
  ["albums", "Albums"],
];
const mb = (b: number) => (b >= 1e9 ? `${+(b / 1e9).toFixed(1)} GB` : `${b < 1e7 ? +(b / 1e6).toFixed(1) : Math.round(b / 1e6)} MB`);

export function Timeline({ onSignedOut }: { onSignedOut: () => void }) {
  const [tab, setTab] = useState<Tab>(() => TABS.find(([t]) => t === read("tab", ""))?.[0] ?? "personal");
  const [album, setAlbum] = useState<Album | null>(null);
  // Null while choosing an album.
  const space = tab === "albums" ? (album?.space ?? null) : tab;
  const [thumbs, setThumbs] = useState<Thumbs | null>(null);
  const [lib, setLib] = useState<Library | null>(null);
  const [layout, setLayout] = useState<Layout | null>(null);
  const [zoom, setZoom] = useState(() => Math.min(ZOOMS.length - 1, Math.max(0, Number(read("zoom", "2")) || 0)));
  const [title, setTitle] = useState("");
  const [open, setOpen] = useState<number | null>(null);
  const [menu, setMenu] = useState<CacheStats | null>(null);
  const [say, setSay] = useState("");
  const [, bump] = useState(0);
  const scroller = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const spacer = useRef<HTMLDivElement>(null);
  const engine = useRef<Engine | null>(null);
  const signedOut = useRef(onSignedOut);
  signedOut.current = onSignedOut;
  const auth = useCallback(() => signedOut.current(), []);

  useEffect(() => {
    const t = new Thumbs();
    t.onAuth = () => signedOut.current();
    setThumbs(t);
    // Ask the browser not to evict the cache under storage pressure.
    void navigator.storage?.persist?.();
    // Another tab may own the store, so pass on limits chosen in any tab.
    const sync = (e: StorageEvent) => e.key === "cacheLimit" && t.setLimit(readLimit());
    addEventListener("storage", sync);
    return () => {
      removeEventListener("storage", sync);
      t.dispose();
    };
  }, []);

  useEffect(() => {
    setOpen(null);
    setLib(null);
    setLayout(null);
    if (!thumbs || !space) return;
    const l = new Library(space);
    setLib(l);
    const e = new Engine(scroller.current!, canvas.current!, spacer.current!, l, thumbs, Number(read("zoom", "2")) || 0);
    engine.current = e;
    scroller.current!.scrollTop = 0;
    let key = "";
    setTitle("");
    const head = () => {
      const y = scroller.current!.scrollTop;
      const s = e.layout.sections[sectionAt(e.layout, y + 90)];
      // At the top the grid's own first heading is in view, so don't repeat it.
      const next = !s || y < 60 ? "" : s.key;
      if (next !== key) {
        key = next;
        setTitle(next ? monthLabel(s.y, s.m) : "");
      }
    };
    e.onLayout = () => {
      setLayout(e.layout);
      head();
    };
    e.onScroll = head;
    l.onAuth = () => signedOut.current();
    l.onTimeline = () => {
      e.relayout();
      bump((n) => n + 1);
    };
    void l.start();
    const back = () => document.visibilityState === "visible" && l.refreshIfStale(60_000);
    document.addEventListener("visibilitychange", back);
    if (localStorage.getItem("debug")) Object.assign(window, { __photos: { engine: e, lib: l, thumbs } });
    return () => {
      document.removeEventListener("visibilitychange", back);
      e.dispose();
      // The month belongs to the timeline that just closed.
      setTitle("");
      l.dispose();
    };
  }, [space, thumbs]);

  const zoomTo = useCallback((next: number, at?: { x: number; y: number }) => {
    const e = engine.current;
    if (!e) return;
    e.setZoom(next, at);
    setZoom(e.zoom);
    localStorage.setItem("zoom", String(e.zoom));
  }, []);

  // Trackpad pinch arrives as ctrl+wheel. Touch pinch is tracked by finger distance.
  useEffect(() => {
    const el = scroller.current!;
    let acc = 0;
    let base = 0;
    const wheel = (e: WheelEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      acc += e.deltaY;
      if (Math.abs(acc) < 24) return;
      zoomTo(engine.current!.zoom - Math.sign(acc), { x: e.clientX, y: e.clientY });
      acc = 0;
    };
    const dist = (t: TouchList) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
    const ts = (e: TouchEvent) => {
      if (e.touches.length === 2) base = dist(e.touches);
    };
    const tm = (e: TouchEvent) => {
      if (e.touches.length !== 2) return;
      e.preventDefault();
      const r = dist(e.touches) / base;
      if (r > 0.72 && r < 1.4) return;
      const [a, b] = [e.touches[0], e.touches[1]];
      zoomTo(engine.current!.zoom + (r > 1 ? 1 : -1), { x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });
      base = dist(e.touches);
    };
    el.addEventListener("wheel", wheel, { passive: false });
    el.addEventListener("touchstart", ts, { passive: true });
    el.addEventListener("touchmove", tm, { passive: false });
    return () => {
      el.removeEventListener("wheel", wheel);
      el.removeEventListener("touchstart", ts);
      el.removeEventListener("touchmove", tm);
    };
  }, [zoomTo]);

  function pick(t: Tab) {
    setTab(t);
    setAlbum(null);
    setMenu(null);
    localStorage.setItem("tab", t);
  }

  function show(i: number) {
    if (lib?.items[i]) setOpen(i);
  }

  function key(e: KeyboardEvent) {
    const en = engine.current;
    if (!en || !lib?.total || open !== null) return;
    const c = en.layout.cols;
    const d = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: c, ArrowUp: -c }[e.key];
    if (d !== undefined) {
      e.preventDefault();
      en.focus = en.focus < 0 ? Math.max(0, en.hit(4, 130)) : Math.max(0, Math.min(lib.total - 1, en.focus + d));
      en.reveal(en.focus);
      en.dirty();
      const it = lib.items[en.focus];
      setSay(`${it ? `${it.k}, ${new Date(it.t * 1000).toLocaleDateString(undefined, { dateStyle: "long", timeZone: "UTC" })}, ` : ""}${en.focus + 1} of ${lib.total}`);
    } else if (e.key === "Enter" && en.focus >= 0) show(en.focus);
    else if (e.key === "=" || e.key === "+") zoomTo(en.zoom + 1);
    else if (e.key === "-") zoomTo(en.zoom - 1);
  }

  async function signOut() {
    await thumbs?.clear(true);
    await idbClear();
    await fetch("/api/logout", { method: "POST" });
    onSignedOut();
  }

  const closed = useCallback(() => {
    setOpen(null);
    scroller.current?.focus({ preventScroll: true });
  }, []);

  return (
    <>
      <div
        className="scroller"
        ref={scroller}
        tabIndex={0}
        role="application"
        aria-label="Photo timeline. Use arrow keys to move and Enter to open."
        onKeyDown={key}
        onClick={(e) => {
          if (menu) return setMenu(null);
          const i = engine.current?.hit(e.clientX, e.clientY) ?? -1;
          if (i >= 0) show(i);
        }}
      >
        <canvas ref={canvas} />
        <div ref={spacer} />
      </div>
      <div className="sr" aria-live="polite">{say}</div>
      {tab === "albums" && !album && thumbs && <Albums thumbs={thumbs} onOpen={setAlbum} onAuth={auth} />}
      <div className="topfade" aria-hidden />

      <header>
        {album && tab === "albums" && (
          <Glass className="round back">
            <button aria-label="Back to albums" onClick={() => setAlbum(null)}>
              <svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg>
            </button>
          </Glass>
        )}
        <h1>{title || (tab === "albums" ? (album?.name ?? "Albums") : "Photos")}</h1>
        <Glass className="round">
          <button
            aria-label="Library and account"
            aria-expanded={!!menu}
            onClick={async () => setMenu(menu ? null : ((await thumbs?.stats()) ?? null))}
          >
            <svg viewBox="0 0 24 24"><path d="M6 12h.01M12 12h.01M18 12h.01" strokeWidth="3" /></svg>
          </button>
        </Glass>
      </header>

      {menu && (
        <Glass className="menu">
          <dl>
            <dt>Library</dt>
            <dd>{lib ? `${lib.total.toLocaleString()} items` : "Choose an album"}</dd>
            <dt>Saved thumbnails</dt>
            <dd>
              {menu.persistent ? `${menu.count.toLocaleString()}, using ${mb(menu.bytes)} of ${mb(menu.cap)}` : "Managed by another open tab"}
              {menu.persistent && <progress max={menu.cap} value={menu.bytes} aria-label="Thumbnail storage used" />}
            </dd>
          </dl>
          <label className="row">
            Storage limit
            <span className="select">
              <select
                defaultValue={readLimit()}
                onChange={async (e) => {
                  const n = Number(e.target.value);
                  saveLimit(n);
                  thumbs?.setLimit(n);
                  setMenu((await thumbs?.stats()) ?? null);
                }}
              >
                {LIMITS.map((n) => (
                  <option key={n} value={n}>{mb(n)}</option>
                ))}
              </select>
              <svg viewBox="0 0 24 24" aria-hidden><path d="M7 10l5 5 5-5" /></svg>
            </span>
          </label>
          <button
            onClick={async () => {
              await thumbs?.clear();
              setMenu(null);
            }}
          >
            Clear thumbnails
          </button>
          <button className="danger" onClick={() => void signOut()}>Sign Out</button>
        </Glass>
      )}

      {lib?.status === "error" && (
        <div className="state" role="alert">
          <h2>{tab === "shared" ? "Shared Space isn't available" : tab === "albums" ? "Can't load this album" : "Can't load your photos"}</h2>
          <p>
            {lib.error === "unreachable"
              ? "The NAS isn't responding. Check that it's on and you're on the same network."
              : tab === "shared"
                ? "It may be turned off in Synology Photos, or your account may not have access."
                : tab === "albums"
                  ? "It may have been deleted, or is no longer shared with you."
                : "Synology Photos returned an error."}
          </p>
          <button onClick={() => void lib.refresh()}>Try Again</button>
        </div>
      )}
      {lib?.status === "ready" && !lib.total && (
        <div className="state">
          <h2>No Photos</h2>
          {tab === "albums" ? (
            <p>This album is empty.</p>
          ) : (
            <>
              <p>{tab === "shared" ? "The Shared Space is empty." : "Your personal library is empty."} Photos shared with you are in Albums.</p>
              <button onClick={() => pick("albums")}>See Albums</button>
            </>
          )}
        </div>
      )}

      {layout && lib?.total ? <Scrubber engine={engine} scroller={scroller} layout={layout} /> : null}

      <Glass className="dock">
        <div className="seg" role="group" aria-label="Library">
          <i style={{ transform: `translateX(${TABS.findIndex(([t]) => t === tab) * 100}%)` }} />
          {TABS.map(([t, name]) => (
            <button key={t} aria-pressed={tab === t} onClick={() => pick(t)}>
              {name}
            </button>
          ))}
        </div>
        {space && <>
        <span className="sep" />
        <button className="icon" aria-label="Smaller photos" disabled={zoom === 0} onClick={() => zoomTo(zoom - 1)}>
          <svg viewBox="0 0 24 24"><path d="M6 12h12" /></svg>
        </button>
        <button className="icon" aria-label="Larger photos" disabled={zoom === ZOOMS.length - 1} onClick={() => zoomTo(zoom + 1)}>
          <svg viewBox="0 0 24 24"><path d="M6 12h12M12 6v12" /></svg>
        </button>
        </>}
      </Glass>

      {open !== null && lib && thumbs && engine.current && (
        <Viewer start={open} locked={!!album?.locked && tab === "albums"} lib={lib} thumbs={thumbs} engine={engine.current} onClose={closed} />
      )}
    </>
  );
}
