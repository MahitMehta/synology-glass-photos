"use client";
import { useEffect, useId, useRef, useState, type ComponentPropsWithoutRef } from "react";

/** Only Chromium applies SVG filters to backdrops. Others keep the frosted CSS fallback. */
const canRefract = () =>
  !!(navigator as { userAgentData?: { brands: { brand: string }[] } }).userAgentData?.brands.some(
    (b) => b.brand === "Chromium",
  ) && !matchMedia("(prefers-reduced-transparency: reduce)").matches;

/**
 * Displacement map for a rounded slab of glass: neutral in the middle, bending inward along
 * the rim. Red holds the x offset and green the y offset, both centred on 128.
 */
function lensMap(w: number, h: number, radius: number) {
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const img = ctx.createImageData(w, h);
  const r = Math.min(radius, w / 2, h / 2);
  const rim = Math.min(20, h / 2);
  for (let y = 0; y < h; y++)
    for (let x = 0; x < w; x++) {
      const qx = Math.abs(x + 0.5 - w / 2) - (w / 2 - r);
      const qy = Math.abs(y + 0.5 - h / 2) - (h / 2 - r);
      const ox = Math.max(qx, 0);
      const oy = Math.max(qy, 0);
      const len = Math.hypot(ox, oy);
      const depth = r - len - Math.min(Math.max(qx, qy), 0);
      let nx = 0;
      let ny = 0;
      if (len > 0) [nx, ny] = [ox / len, oy / len];
      else if (qx > qy) nx = 1;
      else ny = 1;
      const bend = Math.max(0, 1 - depth / rim) ** 2.2;
      const i = (y * w + x) * 4;
      img.data[i] = 128 - Math.sign(x + 0.5 - w / 2) * nx * bend * 127;
      img.data[i + 1] = 128 - Math.sign(y + 0.5 - h / 2) * ny * bend * 127;
      img.data[i + 2] = 128;
      img.data[i + 3] = 255;
    }
  ctx.putImageData(img, 0, 0);
  return c.toDataURL();
}

export function Glass({ className = "", children, style, ...rest }: ComponentPropsWithoutRef<"div">) {
  const ref = useRef<HTMLDivElement>(null);
  const id = `glass${useId().replace(/[^\w]/g, "")}`;
  const [map, setMap] = useState<{ url: string; w: number; h: number } | null>(null);

  useEffect(() => {
    const el = ref.current;
    if (!el || !canRefract()) return;
    let t: ReturnType<typeof setTimeout>;
    const measure = () => {
      const w = el.offsetWidth;
      const h = el.offsetHeight;
      if (w && h) setMap({ url: lensMap(w, h, parseFloat(getComputedStyle(el).borderTopLeftRadius) || 0), w, h });
    };
    const ro = new ResizeObserver(() => {
      clearTimeout(t);
      t = setTimeout(measure, 60);
    });
    ro.observe(el);
    return () => {
      clearTimeout(t);
      ro.disconnect();
    };
  }, []);

  return (
    <div
      ref={ref}
      className={`glass ${className}`}
      style={map ? { ...style, backdropFilter: `url(#${id})` } : style}
      {...rest}
    >
      {map && (
        <svg width="0" height="0" aria-hidden style={{ position: "absolute" }}>
          <filter id={id} x="0" y="0" width={map.w} height={map.h} filterUnits="userSpaceOnUse" colorInterpolationFilters="sRGB">
            <feGaussianBlur in="SourceGraphic" stdDeviation="5" result="b" />
            <feImage href={map.url} x="0" y="0" width={map.w} height={map.h} result="m" />
            <feDisplacementMap in="b" in2="m" scale="44" xChannelSelector="R" yChannelSelector="G" result="d" />
            <feColorMatrix in="d" type="saturate" values="1.7" />
          </filter>
        </svg>
      )}
      {children}
    </div>
  );
}
