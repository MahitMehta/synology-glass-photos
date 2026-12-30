"use client";
import { useEffect, useMemo, useRef, useState, type PointerEvent, type RefObject } from "react";
import { monthLabel, type Engine } from "@/lib/client/engine";
import { sectionAt, type Layout } from "@/lib/layout";
import { Glass } from "./Glass";

/** Year rail. Positions are exact because the whole layout is known up front. */
export function Scrubber({
  engine,
  scroller,
  layout,
}: {
  engine: RefObject<Engine | null>;
  scroller: RefObject<HTMLDivElement | null>;
  layout: Layout;
}) {
  const rail = useRef<HTMLDivElement>(null);
  const thumb = useRef<HTMLDivElement>(null);
  const [label, setLabel] = useState<string | null>(null);

  const years = useMemo(() => {
    const out: { y: number; at: number }[] = [];
    let last = 0;
    let lastAt = -1;
    for (const s of layout.sections) {
      const at = s.top / layout.height;
      if (s.y !== last && at - lastAt > 0.035) {
        out.push({ y: s.y, at });
        lastAt = at;
      }
      last = s.y;
    }
    return out;
  }, [layout]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) return;
    const sync = () => {
      const max = el.scrollHeight - el.clientHeight;
      if (thumb.current) thumb.current.style.top = `${max > 0 ? (el.scrollTop / max) * 100 : 0}%`;
    };
    sync();
    el.addEventListener("scroll", sync, { passive: true });
    return () => el.removeEventListener("scroll", sync);
  }, [scroller, layout]);

  function drag(e: PointerEvent) {
    const el = scroller.current;
    const box = rail.current?.getBoundingClientRect();
    if (!el || !box || !layout.sections.length) return;
    const p = Math.max(0, Math.min(1, (e.clientY - box.top) / box.height));
    const y = p * (el.scrollHeight - el.clientHeight);
    el.scrollTop = y;
    const s = layout.sections[sectionAt(layout, y + 120)];
    setLabel(monthLabel(s.y, s.m));
    engine.current?.dirty();
  }

  return (
    <div
      className={`scrubber ${label ? "active" : ""}`}
      ref={rail}
      aria-hidden
      onPointerDown={(e) => {
        e.preventDefault();
        e.currentTarget.setPointerCapture(e.pointerId);
        drag(e);
      }}
      onPointerMove={(e) => e.currentTarget.hasPointerCapture(e.pointerId) && drag(e)}
      onPointerUp={() => setLabel(null)}
      onPointerCancel={() => setLabel(null)}
    >
      {years.map((t) => (
        <span key={t.y} className="year" style={{ top: `${t.at * 100}%` }}>
          {t.y}
        </span>
      ))}
      <div className="scrub-thumb" ref={thumb}>
        {label && <Glass className="bubble">{label}</Glass>}
      </div>
    </div>
  );
}
