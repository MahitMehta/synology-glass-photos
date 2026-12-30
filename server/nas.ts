/** Client for the Synology Photos API. */
import type { Agent, IncomingMessage, RequestOptions } from "node:http";
import type { Space } from "../lib/types.ts";
import { Busy, Gate } from "./gate.ts";

const NAS_URL = (process.env.NAS_URL ?? "http://127.0.0.1:5000").replace(/\/$/, "");
const servername = process.env.NAS_TLS_NAME || undefined;
const MAX = 5;
const TIMEOUT = 15_000;

// Over plain HTTP, as on the NAS itself, TLS never has to be loaded.
const web = NAS_URL.startsWith("https:") ? await import("node:https") : await import("node:http");
const agent = new web.Agent({ keepAlive: true, maxSockets: MAX, servername } as object);
/** Separate, since a playing video would otherwise hold a slot for minutes. */
const videoAgent = new web.Agent({ keepAlive: true, maxSockets: 2, servername } as object);
const gate = new Gate({ max: MAX, slow: 800, pause: 5_000, maxPause: 60_000 });

export interface Session {
  sid: string;
  token: string;
}

export class AuthError extends Error {}
export class NasError extends Error {
  code: number;
  constructor(code: number) {
    super(`NAS error ${code}`);
    this.code = code;
  }
}
export { Busy };

/** The NAS answering with an error is still an answer. Anything else means it's in trouble. */
const failed = (e: unknown) => !(e instanceof NasError || e instanceof AuthError);

// 105 no permission for session, 106 timed out, 107 replaced by another login, 119 unknown sid
const AUTH_CODES = new Set([105, 106, 107, 119]);

type Params = Record<string, string | number>;

function send(path: string, o: RequestOptions & { agent: Agent; signal?: AbortSignal }, body?: string, retry = true): Promise<IncomingMessage> {
  return new Promise((resolve, reject) => {
    const req = web.request(NAS_URL + path, { ...o, timeout: TIMEOUT } as object, resolve);
    req.on("timeout", () => req.destroy(new Error("NAS timed out")));
    req.on("error", (e: NodeJS.ErrnoException) => {
      // The NAS may close an idle connection just as it's reused.
      if (retry && req.reusedSocket && e.code === "ECONNRESET") send(path, o, body, false).then(resolve, reject);
      else reject(e);
    });
    req.end(body);
  });
}

async function read(res: IncomingMessage) {
  const parts: Buffer[] = [];
  for await (const p of res) parts.push(p);
  return Buffer.concat(parts);
}

export const fotoApi = (space: Space, name: string) => `${space === "shared" ? "SYNO.FotoTeam" : "SYNO.Foto"}.${name}`;

export function parseSpace(v: unknown): Space {
  if (typeof v === "string" && (/^album:\d{1,15}$/.test(v) || /^share:[\w-]{1,64}$/.test(v))) return v as Space;
  return v === "shared" ? "shared" : "personal";
}

/** Extra parameters that scope a call to an album. A share's passphrase also grants access. */
export function scope(space: Space): Record<string, string> {
  if (space.startsWith("album:")) return { album_id: space.slice(6) };
  if (space.startsWith("share:")) return { passphrase: JSON.stringify(space.slice(6)) };
  return {};
}

const query = (base: Params, params: Params) => {
  const q = new URLSearchParams();
  for (const [k, v] of Object.entries({ ...base, ...params })) q.set(k, String(v));
  return q;
};

/** JSON call. Parameters go in the body so credentials never reach NAS access logs. */
export async function call<T>(api: string, version: number, method: string, params: Params, session?: Session): Promise<T> {
  const body = query({ api, version, method, ...(session && { _sid: session.sid }) }, params).toString();
  const headers = {
    "content-type": "application/x-www-form-urlencoded",
    "content-length": Buffer.byteLength(body),
    ...(session?.token && { "x-syno-token": session.token }),
  };
  const json = await gate.run(
    async () => {
      const res = await send("/webapi/entry.cgi", { method: "POST", agent, headers }, body);
      const text = (await read(res)).toString();
      if (!text.startsWith("{")) throw new NasError(res.statusCode!);
      return JSON.parse(text) as { success: boolean; data: T; error?: { code: number } };
    },
    { urgent: true, failed },
  );
  if (json.success) return json.data;
  const code = json.error?.code ?? 0;
  if (session && AUTH_CODES.has(code)) throw new AuthError();
  throw new NasError(code);
}

/** Binary GET. The caller must read or destroy the result. */
async function binary(
  api: string,
  method: string,
  params: Params,
  session: Session,
  o: { agent: Agent; signal?: AbortSignal; range?: string },
): Promise<IncomingMessage> {
  const q = query({ api, version: 2, method, ...(session.token && { SynoToken: session.token }) }, params);
  const headers = { cookie: `id=${session.sid}`, ...(o.range && { range: o.range }) };
  const res = await send(`/webapi/entry.cgi?${q}`, { agent: o.agent, signal: o.signal, headers });
  const type = res.headers["content-type"] ?? "";
  // Most failures are 200 with JSON.
  if (type.includes("json")) {
    const code = JSON.parse((await read(res)).toString()).error?.code ?? 0;
    throw AUTH_CODES.has(code) ? new AuthError() : new NasError(code);
  }
  // A missing file comes back as an HTML page. Never let that be cached as an image.
  if (res.statusCode! >= 400 || type.includes("text/html")) {
    res.resume();
    throw new NasError(res.statusCode!);
  }
  return res;
}

export async function getVideo(api: string, method: string, params: Params, session: Session, o: { signal: AbortSignal; range?: string }) {
  const res = await binary(api, method, params, session, { ...o, agent: videoAgent });
  // From here on, silence only means the player has buffered enough.
  res.socket.setTimeout(0);
  return res;
}

export interface Thumb {
  type: string;
  bytes: Buffer;
}

/** DSM sometimes lists a size as ready when its file is missing, so fall back to another. */
export async function getThumb(space: Space, id: number, key: string, size: string, session: Session, signal: AbortSignal): Promise<Thumb> {
  let error: unknown;
  for (const s of [size, ...["m", "sm", "xl"].filter((x) => x !== size)])
    try {
      const params = { ...scope(space), id, cache_key: JSON.stringify(key), type: '"unit"', size: JSON.stringify(s) };
      return await gate.run(
        async () => {
          const res = await binary(fotoApi(space, "Thumbnail"), "get", params, session, { agent });
          return { type: res.headers["content-type"] ?? "image/jpeg", bytes: await read(res) };
        },
        // Full-size images are what someone is looking at right now.
        { urgent: s === "xl", signal, failed },
      );
    } catch (e) {
      if (!(e instanceof NasError)) throw e;
      error = e;
    }
  throw error;
}
