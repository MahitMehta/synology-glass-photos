/** The app's API: a thin layer over Synology Photos, which doesn't allow calls from other origins. */
import { once } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { isAlbum, type Album, type Day, type Item, type Space, type ThumbSize } from "../lib/types.ts";
import { AuthError, Busy, call, fotoApi, getThumb, getVideo, NasError, parseSpace, scope, type Session } from "./nas.ts";

interface Ctx {
  req: IncomingMessage;
  res: ServerResponse;
  q: URLSearchParams;
  /** Aborts when the browser goes away. */
  signal: AbortSignal;
}

/* ---------- helpers ---------- */

const COOKIE = "nas_session";
const MAX_BODY = 64 * 1024;

export class BadRequest extends Error {}

const check = (ok: unknown) => {
  if (!ok) throw new BadRequest();
};

function json(res: ServerResponse, body: unknown, status = 200) {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" }).end(JSON.stringify(body));
}

async function body(req: IncomingMessage) {
  let text = "";
  for await (const part of req.setEncoding("utf8")) {
    text += part;
    check(text.length <= MAX_BODY);
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new BadRequest();
  }
}

function setSession({ req, res }: Ctx, s: Session | null) {
  // Tailscale and other HTTPS proxies say how the browser connected.
  const secure = req.headers["x-forwarded-proto"] === "https" ? "; Secure" : "";
  const value = s ? encodeURIComponent(JSON.stringify(s)) : "";
  res.setHeader("set-cookie", `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${s ? 60 * 60 * 24 * 30 : 0}${secure}`);
}

function session({ req }: Ctx): Session {
  const raw = /(?:^|; )nas_session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  try {
    const s = JSON.parse(decodeURIComponent(raw!));
    if (typeof s.sid === "string" && typeof s.token === "string") return s;
  } catch {}
  throw new AuthError();
}

const validThumb = (id: unknown, key: unknown, size: unknown) =>
  Number.isSafeInteger(id) &&
  (id as number) > 0 &&
  typeof key === "string" &&
  /^[\w-]{1,64}$/.test(key) &&
  (size === "sm" || size === "m" || size === "xl");

/* ---------- sign-in ---------- */

const LOGIN_ERRORS: Record<number, string> = {
  400: "Incorrect account or password.",
  401: "This account is disabled.",
  402: "This account can't sign in here.",
  403: "Enter your verification code.",
  404: "That verification code didn't work.",
  406: "Set up 2-factor authentication in DSM first.",
  407: "The NAS has blocked this app after too many attempts.",
  408: "Your password has expired. Change it in DSM.",
  409: "Your password has expired. Change it in DSM.",
  410: "Change your password in DSM first.",
};

async function login(c: Ctx) {
  const { account, password, otp } = await body(c.req);
  if (typeof account !== "string" || typeof password !== "string" || !account || !password)
    return json(c.res, { message: "Enter your account and password." }, 400);
  try {
    const d = await call<{ sid: string; synotoken?: string }>("SYNO.API.Auth", 6, "login", {
      account,
      passwd: password,
      format: "sid",
      enable_syno_token: "yes",
      ...(typeof otp === "string" && otp && { otp_code: otp }),
    });
    setSession(c, { sid: d.sid, token: d.synotoken ?? "" });
    json(c.res, { ok: true });
  } catch (e) {
    if (!(e instanceof NasError)) throw e;
    const message = LOGIN_ERRORS[e.code] ?? `Sign-in failed (NAS code ${e.code}).`;
    json(c.res, { message, otp: e.code === 403 || e.code === 404 }, 401);
  }
}

async function logout(c: Ctx) {
  try {
    await call("SYNO.API.Auth", 6, "logout", {}, session(c));
  } catch {
    // Local sign-out must work even if the NAS is away or the session is already dead.
  }
  setSession(c, null);
  json(c.res, { ok: true });
}

/* ---------- library ---------- */

interface RawAlbum {
  id: number;
  name: string;
  item_count: number;
  passphrase?: string;
  additional?: {
    thumbnail?: { unit_id?: number; cache_key?: string };
    sharing_info?: { owner?: { name?: string } };
  };
}

async function allAlbums(api: string, version: number, method: string, params: Record<string, string>, s: Session) {
  const limit = 100;
  const out: RawAlbum[] = [];
  for (;;) {
    const { list } = await call<{ list: RawAlbum[] }>(api, version, method, { ...params, offset: out.length, limit }, s);
    out.push(...list);
    if (list.length < limit) return out;
  }
}

/** Albums others shared with this account, then the account's own. */
async function albums(c: Ctx) {
  const s = session(c);
  const common = { additional: '["thumbnail","sharing_info"]', sort_direction: '"desc"' };
  const [theirs, own] = await Promise.all([
    allAlbums("SYNO.Foto.Sharing.Misc", 2, "list_shared_with_me_album", { ...common, sort_by: '"share_modify_time"' }, s),
    allAlbums("SYNO.Foto.Browse.Album", 5, "list", { ...common, sort_by: '"create_time"', category: '"normal"' }, s),
  ]);
  const album = (a: RawAlbum, space: Album["space"], mine: boolean): Album => {
    const t = a.additional?.thumbnail;
    return {
      space,
      name: a.name,
      count: a.item_count,
      mine,
      owner: mine ? undefined : a.additional?.sharing_info?.owner?.name,
      cover: t?.unit_id && t.cache_key ? { u: t.unit_id, ck: t.cache_key } : undefined,
    };
  };
  json(c.res, {
    albums: [
      ...theirs.filter((a) => a.passphrase).map((a) => album(a, `share:${a.passphrase!}`, false)),
      ...own.map((a) => album(a, `album:${a.id}`, true)),
    ],
  });
}

/** DSM has no timeline for albums, but listing items without extras is quick, so count the days here. */
async function albumDays(space: Space, s: Session): Promise<Day[]> {
  const limit = 2000;
  const days: Day[] = [];
  for (let offset = 0; ; offset += limit) {
    const { list } = await call<{ list: { time: number }[] }>(
      fotoApi(space, "Browse.Item"),
      7,
      "list",
      { ...scope(space), offset, limit, sort_by: '"takentime"', sort_direction: '"desc"' },
      s,
    );
    for (const { time } of list) {
      const t = new Date(time * 1000);
      const [y, m, d] = [t.getUTCFullYear(), t.getUTCMonth() + 1, t.getUTCDate()];
      const last = days[days.length - 1];
      if (last?.d === d && last.m === m && last.y === y) last.n++;
      else days.push({ y, m, d, n: 1 });
    }
    if (list.length < limit) return days;
  }
}

async function timeline(c: Ctx) {
  const space = parseSpace(c.q.get("space"));
  const s = session(c);
  if (isAlbum(space)) return json(c.res, { days: await albumDays(space, s) });
  const { section } = await call<{
    section: { list: { year: number; month: number; day: number; item_count: number }[] }[];
  }>(fotoApi(space, "Browse.Timeline"), 6, "get", { timeline_group_unit: '"day"' }, s);
  json(c.res, {
    days: section.flatMap((x) => x.list.map((d): Day => ({ y: d.year, m: d.month, d: d.day, n: d.item_count }))),
  });
}

interface RawItem {
  id: number;
  filename: string;
  time: number;
  type: string;
  additional?: {
    thumbnail?: { unit_id?: number; cache_key?: string; sm?: string; m?: string; xl?: string };
    video_meta?: { duration?: number; video_codec?: string; container_type?: string };
    video_convert?: { quality: string }[];
  };
}

const SIZES: ThumbSize[] = ["sm", "m", "xl"];

async function items(c: Ctx) {
  const offset = Number(c.q.get("offset"));
  const limit = Number(c.q.get("limit"));
  check(Number.isSafeInteger(offset) && offset >= 0 && Number.isSafeInteger(limit) && limit >= 1 && limit <= 1000);
  const space = parseSpace(c.q.get("space"));
  const { list } = await call<{ list: RawItem[] }>(
    fotoApi(space, "Browse.Item"),
    7,
    "list",
    {
      ...scope(space),
      offset,
      limit,
      sort_by: '"takentime"',
      sort_direction: '"desc"',
      additional: '["thumbnail","video_meta","video_convert"]',
    },
    session(c),
  );
  json(c.res, {
    items: list.map(({ additional: a, ...r }): Item => {
      const video = r.type === "video";
      return {
        id: r.id,
        t: r.time,
        k: video ? "video" : r.type === "live" ? "live" : "photo",
        u: a?.thumbnail?.unit_id ?? r.id,
        ck: a?.thumbnail?.cache_key ?? "",
        sz: SIZES.filter((s) => a?.thumbnail?.[s] === "ready"),
        fn: r.filename,
        ...(video && {
          dur: a?.video_meta?.duration,
          vc: a?.video_meta?.video_codec,
          ct: a?.video_meta?.container_type,
          vq: a?.video_convert?.map((v) => v.quality),
        }),
      };
    }),
  });
}

/* ---------- media ---------- */

/** Single thumbnail. The URL contains the thumbnail's version, so it never goes stale. */
async function thumb(c: Ctx) {
  const id = Number(c.q.get("id"));
  const key = c.q.get("key")!;
  const size = c.q.get("size")!;
  check(validThumb(id, key, size));
  const t = await getThumb(parseSpace(c.q.get("space")), id, key, size, session(c), c.signal);
  c.res
    .writeHead(200, {
      "content-type": t.type,
      "content-length": t.bytes.length,
      "cache-control": "private, max-age=31536000, immutable",
    })
    .end(t.bytes);
}

/**
 * Many thumbnails in one response, streamed as they land. Browsers allow only six HTTP/1.1
 * connections per origin, so separate requests would queue.
 *
 * Frame: u32 index, u32 length, bytes. Little endian. Length 0 = failed, 0xffffffff = signed out.
 */
async function thumbs({ req, res, signal, ...c }: Ctx) {
  const { space, items } = (await body(req)) as { space: string; items: [number, string, string][] };
  check(Array.isArray(items) && items.length <= 64 && items.every((i) => Array.isArray(i) && validThumb(i[0], i[1], i[2])));
  const s = session({ req, res, signal, ...c });
  const sp = parseSpace(space);
  res.writeHead(200, { "content-type": "application/octet-stream", "cache-control": "no-store" });

  let next = 0;
  const worker = async () => {
    while (next < items.length && !signal.aborted) {
      const i = next++;
      const head = Buffer.alloc(8);
      head.writeUInt32LE(i, 0);
      let bytes: Buffer | undefined;
      try {
        ({ bytes } = await getThumb(sp, ...items[i], s, signal));
        head.writeUInt32LE(bytes.length, 4);
      } catch (e) {
        head.writeUInt32LE(e instanceof AuthError ? 0xffffffff : 0, 4);
      }
      if (signal.aborted) return;
      res.cork();
      res.write(head);
      const room = bytes ? res.write(bytes) : true;
      res.uncork();
      // On a slow connection, wait instead of piling up images in memory.
      if (!room && res.writableNeedDrain) await once(res, "drain", { signal }).catch(() => {});
    }
  };
  await Promise.all([worker(), worker(), worker(), worker(), worker()]);
  res.end();
}

const QUALITIES = new Set(["raw", "orig_h264", "high", "medium", "low", "mobile"]);

/** Range-aware passthrough, so seeking works and nothing is held here. */
async function video(c: Ctx) {
  const space = parseSpace(c.q.get("space"));
  const id = Number(c.q.get("id"));
  const unit = Number(c.q.get("unit"));
  const quality = c.q.get("quality") ?? "raw";
  check(Number.isSafeInteger(id) && Number.isSafeInteger(unit) && QUALITIES.has(quality));
  const s = session(c);
  const o = { signal: c.signal, range: c.req.headers.range };
  const src =
    quality === "raw"
      ? await getVideo(fotoApi(space, "Download"), "download", { ...scope(space), unit_id: `[${unit}]` }, s, o)
      : await getVideo(fotoApi(space, "Streaming"), "streaming", { ...scope(space), id, type: '"item"', quality: JSON.stringify(quality) }, s, o);
  for (const h of ["content-length", "content-range", "accept-ranges"]) if (src.headers[h]) c.res.setHeader(h, src.headers[h]);
  const type = src.headers["content-type"] ?? "";
  c.res.writeHead(src.statusCode!, {
    "content-type": type.startsWith("video/") ? type : "video/mp4",
    "cache-control": "private, no-store",
  });
  // The viewer closing mid-video is normal.
  await pipeline(src, c.res).catch(() => {});
}

/* ---------- routing ---------- */

const ROUTES: Record<string, (c: Ctx) => Promise<void> | void> = {
  "POST /api/login": login,
  "POST /api/logout": logout,
  "GET /api/albums": albums,
  "GET /api/timeline": timeline,
  "GET /api/items": items,
  "GET /api/thumb": thumb,
  "POST /api/thumbs": thumbs,
  "GET /api/video": video,
};

export async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
  const handler = ROUTES[`${req.method} ${url.pathname}`];
  if (!handler) return json(res, { error: "not found" }, 404);
  if (req.headers["sec-fetch-site"] === "cross-site") return json(res, { error: "forbidden" }, 403);
  const gone = new AbortController();
  res.on("close", () => gone.abort());
  const c: Ctx = { req, res, q: url.searchParams, signal: gone.signal };
  try {
    await handler(c);
  } catch (e) {
    if (gone.signal.aborted) return;
    if (res.headersSent) return void res.destroy();
    if (e instanceof BadRequest) return json(res, { error: "bad request" }, 400);
    if (e instanceof AuthError) {
      setSession(c, null);
      return json(res, { error: "auth" }, 401);
    }
    if (e instanceof NasError) return json(res, { error: "nas", code: e.code }, 502);
    if (!(e instanceof Busy)) console.error("[nas]", e instanceof Error ? e.message : e);
    json(res, { error: "unreachable" }, 503);
  }
}
