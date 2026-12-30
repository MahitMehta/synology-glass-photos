/**
 * Stand-in for DSM + Synology Photos with a large synthetic library, for development and
 * performance testing without touching a real NAS. Sign in with demo / demo.
 * POST /__control {expire|down|add} simulates a dead session, an outage, or new photos.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import sharp from "sharp";

const PORT = Number(process.env.MOCK_PORT ?? 5055);
const LATENCY = Number(process.env.MOCK_LATENCY ?? 15);
let seed = 7;
const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

const items = [];
for (let day = Date.UTC(2026, 11, 28) / 1000, id = 60000; day > Date.UTC(2009, 5, 1) / 1000; day -= 86400) {
  if (rnd() < 0.45) continue;
  const n = rnd() < 0.06 ? 60 + Math.floor(rnd() * 160) : 1 + Math.floor(rnd() * 12);
  for (let i = 0; i < n; i++) items.push({ id: id--, t: day + 72000 - i * 200, video: rnd() < 0.05 });
}
const teams = items.filter((_, i) => i % 40 === 0);
const albums = [
  { id: 1, name: "Summer in Lisbon", passphrase: "mockshare", items: items.filter((_, i) => i % 15 === 0), owner: "sam" },
  { id: 2, name: "Empty album", passphrase: "mockempty", items: [], owner: "sam" },
  { id: 3, name: "Favorites", items: items.filter((_, i) => i % 200 === 0) },
];
const rawAlbum = (a) => ({
  id: a.id, name: a.name, item_count: a.items.length, passphrase: a.passphrase ?? "",
  additional: {
    thumbnail: a.items[0] ? { unit_id: a.items[0].id, cache_key: `${a.items[0].id}_1700000000` } : {},
    sharing_info: a.owner ? { owner: { id: 9, name: a.owner } } : {},
    // Shared albums are view-only here.
    ...(a.owner ? { access_permission: { view: true, download: false, upload: false, manage: false } } : {}),
  },
});
const thumbs = new Map();
const VARIANTS = 90;
const DIMS = { sm: 240, m: 320, xl: 1280, original: 3000 };

async function thumb(id, size) {
  const v = id % VARIANTS;
  const key = `${v}${size}`;
  if (!thumbs.has(key)) {
    const [w, h] = v % 3 === 0 ? [900, 1200] : [1200, 900];
    const hue = (v * 47) % 360;
    const sun = 200 + ((v * 131) % 700);
    const hills = [0, 1, 2].map((k) => {
      const y = h * (0.5 + k * 0.16);
      return `<path d="M0 ${y} Q ${w * 0.25} ${y - 190 + ((v * 37) % 150)} ${w * 0.5} ${y} T ${w} ${y - 40} V ${h} H 0Z" fill="hsl(${hue + 150 + k * 14} 38% ${46 - k * 13}%)"/>`;
    });
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><defs><linearGradient id="s" x2="0" y2="1"><stop stop-color="hsl(${hue} 72% 58%)"/><stop offset=".7" stop-color="hsl(${hue + 42} 88% 80%)"/></linearGradient></defs><rect width="100%" height="100%" fill="url(#s)"/><circle cx="${sun}" cy="${h * 0.3}" r="80" fill="#fff8e0"/>${hills.join("")}</svg>`;
    thumbs.set(key, sharp(Buffer.from(svg)).resize({ width: w > h ? undefined : DIMS[size], height: w > h ? DIMS[size] : undefined }).jpeg({ quality: 82 }).toBuffer());
  }
  return thumbs.get(key);
}

const clip = `${tmpdir()}/mock-nas-clip.mp4`;
if (!existsSync(clip))
  try {
    execFileSync("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=s=640x360:d=4", "-pix_fmt", "yuv420p", "-movflags", "+faststart", clip]);
  } catch {}

let sid = "mock-sid";
let down = false;
// A small NAS: past CAPACITY requests at once, everything gets slower, fast.
const CAPACITY = Number(process.env.MOCK_CAPACITY ?? 6);
let stalled = false;
let active = 0;
const load = { peak: 0, dropped: 0, connections: 0, slowest: 0 };
const hits = {};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://x");
  let body = "";
  for await (const c of req) body += c;
  if (url.pathname === "/__control") {
    const c = JSON.parse(body || "{}");
    if (c.expire) sid = `mock-sid-${Date.now()}`;
    if ("down" in c) down = c.down;
    if ("stall" in c) stalled = c.stall;
    if (c.add) for (let i = 0; i < c.add; i++) items.unshift({ id: items[0].id + 1, t: Date.UTC(2026, 11, 29, 9, i) / 1000, video: false });
    const report = JSON.stringify({ load, hits, items: items.length });
    if (c.reset) {
      for (const k in hits) delete hits[k];
      for (const k in load) load[k] = 0;
    }
    return res.end(report);
  }
  if (down) return req.socket.destroy();
  const p = Object.fromEntries([...url.searchParams, ...new URLSearchParams(body)]);
  const json = (o) => (res.setHeader("content-type", "application/json"), res.end(JSON.stringify(o)));
  const ok = (data) => json({ success: true, data });
  const name = `${p.api}.${p.method}`;
  hits[name] = (hits[name] ?? 0) + 1;
  load.peak = Math.max(load.peak, ++active);
  res.on("close", () => {
    active--;
    if (!res.writableFinished) load.dropped++;
  });
  const wait = LATENCY * Math.max(1, (active / CAPACITY) ** 4);
  load.slowest = Math.max(load.slowest, Math.round(wait));
  await new Promise((r) => setTimeout(r, wait));
  while (stalled) await new Promise((r) => setTimeout(r, 200));

  if (name === "SYNO.API.Auth.login")
    return p.account === "demo" && p.passwd === "demo"
      ? ok({ sid, synotoken: "tok" })
      : json({ success: false, error: { code: p.account === "otp" && !p.otp_code ? 403 : 400 } });
  const cookie = /id=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  if ((p._sid ?? cookie) !== sid) return json({ success: false, error: { code: 119 } });

  if (name.endsWith("list_shared_with_me_album") || name.endsWith("Album.list")) {
    if (!p.sort_by) return json({ success: false, error: { code: 120 } });
    const mine = name.endsWith("Album.list");
    return ok({ list: +p.offset ? [] : albums.filter((a) => !a.owner === mine).map(rawAlbum) });
  }
  let lib = p.api.includes("FotoTeam") ? teams : items;
  if (p.passphrase || p.album_id) {
    const a = albums.find((x) => (p.passphrase ? JSON.stringify(x.passphrase) === p.passphrase : x.id === +p.album_id));
    if (!a) return json({ success: false, error: { code: 803 } });
    lib = a.items;
  }
  if (name.endsWith("Timeline.get")) {
    const list = [];
    for (const it of lib) {
      const d = new Date(it.t * 1000);
      const last = list[list.length - 1];
      const [year, month, day] = [d.getUTCFullYear(), d.getUTCMonth() + 1, d.getUTCDate()];
      if (last?.day === day && last.month === month && last.year === year) last.item_count++;
      else list.push({ year, month, day, item_count: 1 });
    }
    return ok({ section: [{ offset: 0, limit: lib.length, list }] });
  }
  if (name.endsWith("Item.list"))
    return ok({
      list: lib.slice(+p.offset, +p.offset + +p.limit).map((it) => ({
        id: it.id, filename: `IMG_${it.id}.${it.video ? "MOV" : "JPG"}`, time: it.t, type: it.video ? "video" : "photo",
        additional: {
          thumbnail: it.id % 997 === 0 ? { sm: "broken", m: "broken", xl: "broken", unit_id: it.id, cache_key: `${it.id}_1` }
            : { sm: "ready", m: "ready", xl: "ready", preview: "broken", unit_id: it.id, cache_key: `${it.id}_1700000000` },
          ...(it.video ? { video_meta: { duration: 4000, video_codec: "h264", container_type: "mov" }, video_convert: [] } : {}),
        },
      })),
    });
  if (name.endsWith("Thumbnail.get")) {
    // Like the real thing, sometimes lists a size it doesn't have.
    if (+p.id % 50 === 7 && p.size === '"m"') {
      res.writeHead(404, { "content-type": "text/html" });
      return res.end("<!DOCTYPE html><title>Not found</title>");
    }
    res.setHeader("content-type", "image/jpeg");
    return res.end(await thumb(+p.id, JSON.parse(p.size)));
  }
  if (name.endsWith("Download.download")) {
    const unit = JSON.parse(p.unit_id)[0];
    if (!items.find((i) => i.id === unit)?.video) {
      if (p.passphrase) return json({ success: false, error: { code: 804 } });
      res.setHeader("content-type", "application/octet-stream");
      const photo = await thumb(unit, "original");
      res.setHeader("content-length", photo.length);
      return res.end(photo);
    }
    const buf = readFileSync(clip);
    const m = /bytes=(\d+)-(\d*)/.exec(req.headers.range ?? "");
    res.setHeader("accept-ranges", "bytes");
    res.setHeader("content-type", "application/octet-stream");
    if (!m) return res.end(buf);
    const a = +m[1];
    const b = m[2] ? +m[2] : buf.length - 1;
    res.writeHead(206, { "content-range": `bytes ${a}-${b}/${buf.length}`, "content-length": b - a + 1 });
    return res.end(buf.subarray(a, b + 1));
  }
  json({ success: false, error: { code: 102 } });
});
server.on("connection", () => load.connections++);
server.listen(PORT, "127.0.0.1", () => console.log(`mock NAS on :${PORT}, ${items.length} items`));
