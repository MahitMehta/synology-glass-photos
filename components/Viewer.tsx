"use client";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { flushSync } from "react-dom";
import type { Engine } from "@/lib/client/engine";
import type { Library } from "@/lib/client/library";
import { thumbUrl, type Thumbs } from "@/lib/client/thumbs";
import { pickSize, type Item } from "@/lib/types";
import { Glass } from "./Glass";

const dateFmt = new Intl.DateTimeFormat(undefined, { weekday: "long", day: "numeric", month: "long", year: "numeric", timeZone: "UTC" });
const timeFmt = new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
const EASE = "cubic-bezier(.22,1,.36,1)";
const calm = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Original if this browser can play it, else a version the NAS has already transcoded. */
function videoQuality(i: Item) {
  const codec = (i.vc ?? "").toLowerCase();
  const probe = document.createElement("video");
  const mp4 = /mp4|mov|m4v/.test((i.ct ?? "").toLowerCase());
  if (mp4 && /h264|avc/.test(codec)) return "raw";
  if (mp4 && /hevc|h265/.test(codec) && probe.canPlayType('video/mp4; codecs="hvc1.1.6.L120.90"')) return "raw";
  return ["orig_h264", "high", "medium", "low", "mobile"].find((q) => i.vq?.includes(q)) ?? "raw";
}

function Slide({ item, active, lib, thumbs }: { item: Item; active: boolean; lib: Library; thumbs: Thumbs }) {
  const [poster, setPoster] = useState<string>();
  const [full, setFull] = useState<string>();
  const [failed, setFailed] = useState(false);
  const [ratio, setRatio] = useState(0);

  useEffect(() => {
    let live = true;
    let url: string | undefined;
    void thumbs.blob(item).then((b) => {
      if (!b || !live) return;
      const src = (url = URL.createObjectURL(b));
      const img = new Image();
      img.src = src;
      img.decode().then(() => {
        if (!live) return;
        setRatio((r) => r || img.naturalWidth / img.naturalHeight);
        setPoster(src);
      }, () => {});
    });
    const size = pickSize(item, "xl");
    if (size && item.ck) {
      const img = new Image();
      img.src = thumbUrl(lib.space, item, size);
      // Decode before showing, so the swap never paints a half-loaded image.
      img.decode().then(
        () => {
          if (!live) return;
          setRatio(img.naturalWidth / img.naturalHeight);
          setFull(img.src);
        },
        () => live && setFailed(true),
      );
    } else setFailed(true);
    return () => {
      live = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [item, lib, thumbs]);

  const video = item.k === "video" && active;
  if (!poster && !full && !video) return failed ? <p className="nopreview">No preview available for {item.fn}</p> : null;
  // Each layer covers the one below only once it has something to show, so nothing blinks in between.
  return (
    <div className="media" style={{ "--ratio": ratio || 16 / 9 } as CSSProperties}>
      {poster && <img src={poster} alt={full ? "" : item.fn} draggable={false} />}
      {full && <img src={full} alt={item.fn} draggable={false} decoding="sync" />}
      {video && (
        <video
          controls
          autoPlay
          playsInline
          onLoadedMetadata={({ currentTarget: v }) => v.videoWidth && setRatio(v.videoWidth / v.videoHeight)}
          src={`/api/video?space=${lib.space}&id=${item.id}&unit=${item.u}&quality=${videoQuality(item)}`}
        />
      )}
    </div>
  );
}

export function Viewer({
  start,
  lib,
  thumbs,
  engine,
  onClose,
}: {
  start: number;
  lib: Library;
  thumbs: Thumbs;
  engine: Engine;
  onClose: (index: number) => void;
}) {
  const [index, setIndex] = useState(start);
  const [chrome, setChrome] = useState(true);
  const [, bump] = useState(0);
  const root = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLDivElement>(null);
  const back = useRef<HTMLDivElement>(null);
  const view = useRef({ z: 1, x: 0, y: 0 });
  const opened = useRef(false);
  const closing = useRef(false);
  const moving = useRef(false);
  const item = lib.items[index];

  const media = () => track.current?.querySelector<HTMLElement>(".slide.active .media") ?? null;

  /** Transform and clip that make the full image coincide with its grid tile. */
  const tileFrame = useCallback(
    (el: HTMLElement, i: number): Keyframe => {
      const b = el.getBoundingClientRect();
      const r = engine.rect(i);
      const side = Math.min(b.width, b.height);
      const k = r.size / side;
      const dx = r.x + r.size / 2 - (b.left + b.width / 2);
      const dy = r.y + r.size / 2 - (b.top + b.height / 2);
      return {
        transform: `translate(${dx}px,${dy}px) scale(${k})`,
        clipPath: `inset(${(b.height - side) / 2}px ${(b.width - side) / 2}px)`,
      };
    },
    [engine],
  );

  // Grow out of the tile as soon as the first image has a size.
  useLayoutEffect(() => {
    if (opened.current) return;
    const go = () => {
      const el = media();
      if (!el || opened.current) return false;
      const b = el.getBoundingClientRect();
      if (b.width < 2) return false;
      opened.current = true;
      if (!calm())
        el.animate([tileFrame(el, start), { transform: "none", clipPath: "inset(0px 0px)" }], { duration: 380, easing: EASE });
      return true;
    };
    let raf = 0;
    const tick = () => {
      if (!go()) raf = requestAnimationFrame(tick);
    };
    tick();
    back.current?.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220 });
    return () => cancelAnimationFrame(raf);
  }, [start, tileFrame]);

  const close = useCallback(async () => {
    if (closing.current) return;
    closing.current = true;
    setChrome(false);
    engine.reveal(index);
    engine.lifted = index;
    engine.dirty();
    const el = media();
    if (el && !calm()) {
      // Drag and zoom live on the track, so fold them into the starting frame.
      const from = el.getBoundingClientRect();
      if (track.current) track.current.style.transform = "";
      const to = el.getBoundingClientRect();
      const a = el.animate(
        [
          {
            transform: `translate(${from.left + from.width / 2 - to.left - to.width / 2}px,${from.top + from.height / 2 - to.top - to.height / 2}px) scale(${from.width / to.width})`,
            clipPath: "inset(0px 0px)",
          },
          tileFrame(el, index),
        ],
        { duration: 300, easing: EASE, fill: "forwards" },
      );
      back.current?.animate([{ opacity: back.current.style.opacity || 1 }, { opacity: 0 }], { duration: 240, fill: "forwards" });
      await a.finished.catch(() => {});
    }
    engine.lifted = -1;
    engine.focus = -1;
    engine.dirty();
    onClose(index);
  }, [engine, index, onClose, tileFrame]);

  const setTrack = (x: number, y = 0, z = 1) => {
    if (track.current) track.current.style.transform = x || y || z !== 1 ? `translate(${x}px,${y}px) scale(${z})` : "";
  };

  const step = useCallback(
    async (d: number, from = 0) => {
      const next = index + d;
      if (moving.current || closing.current) return;
      if (next < 0 || next >= lib.total || !lib.items[next]) d = 0;
      moving.current = true;
      view.current = { z: 1, x: 0, y: 0 };
      const w = innerWidth;
      const anim = track.current?.animate(
        [{ transform: `translate(${from}px,0)` }, { transform: `translate(${-d * w}px,0)` }],
        { duration: calm() ? 0 : from ? 260 : 200, easing: EASE, fill: "forwards" },
      );
      setTrack(0);
      await anim?.finished.catch(() => {});
      // Recentre the slides and the track together. Any frame in between would show the wrong photo.
      if (d) flushSync(() => setIndex(next));
      anim?.cancel();
      moving.current = false;
    },
    [index, lib],
  );

  // Keep metadata loaded around the current photo.
  useEffect(() => {
    lib.need(engine.layout, [[Math.max(0, index - 3), Math.min(lib.total, index + 4)]].flatMap(([a, b]) =>
      Array.from({ length: b - a }, (_, i): [number, number] => [a + i, a + i + 1]),
    ));
    const prev = lib.onItems;
    lib.onItems = () => {
      prev();
      bump((n) => n + 1);
    };
    return () => {
      lib.onItems = prev;
    };
  }, [index, lib, engine]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (e.key === "ArrowRight") void step(1);
      else if (e.key === "ArrowLeft") void step(-1);
      else if (e.key === "Escape") void close();
      else return;
      e.preventDefault();
      e.stopPropagation();
    };
    addEventListener("keydown", key, true);
    return () => removeEventListener("keydown", key, true);
  }, [step, close]);

  useEffect(() => root.current?.focus(), []);

  /* ---------- gestures ---------- */

  const g = useRef<{ x: number; y: number; ox: number; oy: number; t: number; axis: "" | "x" | "y" } | null>(null);

  function down(e: PointerEvent) {
    if ((e.target as HTMLElement).closest("video") || e.button || moving.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    g.current = { x: e.clientX, y: e.clientY, ox: view.current.x, oy: view.current.y, t: performance.now(), axis: "" };
  }
  function move(e: PointerEvent) {
    const s = g.current;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    if (view.current.z > 1) {
      view.current.x = s.ox + dx;
      view.current.y = s.oy + dy;
      s.axis = Math.hypot(dx, dy) > 4 ? "x" : s.axis;
      return setTrack(view.current.x, view.current.y, view.current.z);
    }
    if (!s.axis && Math.hypot(dx, dy) > 6) s.axis = Math.abs(dx) > Math.abs(dy) ? "x" : "y";
    if (s.axis === "x") setTrack(dx);
    if (s.axis === "y") {
      const p = Math.min(1, Math.abs(dy) / innerHeight);
      setTrack(dx, dy, 1 - p * 0.4);
      if (back.current) back.current.style.opacity = String(1 - p * 1.4);
    }
  }
  function up(e: PointerEvent) {
    const s = g.current;
    g.current = null;
    if (!s) return;
    const dx = e.clientX - s.x;
    const dy = e.clientY - s.y;
    const v = 1 / Math.max(1, performance.now() - s.t);
    if (!s.axis) {
      if (e.type === "pointerup") setChrome((c) => !c);
    } else if (view.current.z > 1) return;
    else if (s.axis === "x") void step(Math.abs(dx) > innerWidth * 0.3 || Math.abs(dx * v) > 0.45 ? -Math.sign(dx) : 0, dx);
    else if (Math.abs(dy) > 110 || Math.abs(dy * v) > 0.6) void close();
    else {
      setTrack(0);
      if (back.current) back.current.style.opacity = "";
    }
  }
  function toggleZoom(e: { clientX: number; clientY: number; target: EventTarget }) {
    if ((e.target as HTMLElement).closest("video,button")) return;
    const z = view.current.z > 1 ? 1 : 2.5;
    view.current = z === 1 ? { z, x: 0, y: 0 } : { z, x: (innerWidth / 2 - e.clientX) * (z - 1), y: (innerHeight / 2 - e.clientY) * (z - 1) };
    if (track.current) {
      track.current.style.transition = calm() ? "" : `transform .3s ${EASE}`;
      setTimeout(() => track.current && (track.current.style.transition = ""), 310);
    }
    setTrack(view.current.x, view.current.y, z);
  }

  const when = item ? item.t * 1000 : 0;
  return (
    <div className="viewer" role="dialog" aria-modal aria-label="Photo viewer" tabIndex={-1} ref={root}>
      <div className="backdrop" ref={back} />
      <div className="stage" onPointerDown={down} onPointerMove={move} onPointerUp={up} onPointerCancel={up} onDoubleClick={toggleZoom}>
        <div className="track" ref={track}>
          {/* Two each way, so quick steps land on photos that are ready. Nearest first, to load in that order. */}
          {[0, 1, -1, 2, -2].map((d) => {
            const i = index + d;
            const it = lib.items[i];
            return it ? (
              <div key={it.id} className={`slide ${d ? "" : "active"} ${it.k}`} style={{ left: `${d * 100}%` }}>
                <Slide item={it} active={!d} lib={lib} thumbs={thumbs} />
              </div>
            ) : null;
          })}
        </div>
      </div>
      <div className={`viewer-bar ${chrome ? "" : "hidden"}`} inert={!chrome}>
        <Glass className="round">
          <button aria-label="Close" onClick={() => void close()}>
            <svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg>
          </button>
        </Glass>
        {item && (
          <Glass className="caption">
            <strong>{dateFmt.format(when)}</strong>
            <span>{timeFmt.format(when)}</span>
          </Glass>
        )}
        <Glass className="nav">
          <button aria-label="Previous" disabled={index === 0} onClick={() => void step(-1)}>
            <svg viewBox="0 0 24 24"><path d="M15 5l-7 7 7 7" /></svg>
          </button>
          <button aria-label="Next" disabled={index >= lib.total - 1} onClick={() => void step(1)}>
            <svg viewBox="0 0 24 24"><path d="M9 5l7 7-7 7" /></svg>
          </button>
        </Glass>
      </div>
    </div>
  );
}
