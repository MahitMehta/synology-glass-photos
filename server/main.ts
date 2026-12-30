/** Serves the built interface and the API. No dependencies, to stay small on a NAS. */
import { createReadStream, readdirSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, relative } from "node:path";
import { api } from "./api.ts";

const PORT = Number(process.env.PORT ?? 3210);
const HOST = process.env.HOST ?? "127.0.0.1";
const PUBLIC = join(import.meta.dirname, "public");

const TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

/** Every file that may be served, listed once at start. Nothing else can be reached. */
const files = new Map<string, { path: string; size: number }>();
try {
  for (const f of readdirSync(PUBLIC, { recursive: true, withFileTypes: true }))
    if (f.isFile()) {
      const path = join(f.parentPath, f.name);
      files.set("/" + relative(PUBLIC, path), { path, size: statSync(path).size });
    }
} catch {
  console.log("No built interface found: serving the API only.");
}

function file(req: IncomingMessage, res: ServerResponse, path: string) {
  const name = path === "/" ? "/index.html" : path;
  const br = /\bbr\b/.test(String(req.headers["accept-encoding"])) ? files.get(`${name}.br`) : undefined;
  const f = br ?? files.get(name);
  if (!f || (req.method !== "GET" && req.method !== "HEAD")) return void res.writeHead(404).end();
  res.writeHead(200, {
    "content-type": TYPES[extname(name)] ?? "application/octet-stream",
    "content-length": f.size,
    "cache-control": name.startsWith("/_next/static/") ? "public, max-age=31536000, immutable" : "no-cache",
    vary: "accept-encoding",
    ...(br && { "content-encoding": "br" }),
  });
  if (req.method === "HEAD") return void res.end();
  createReadStream(f.path).on("error", () => res.destroy()).pipe(res);
}

createServer((req, res) => {
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("x-frame-options", "DENY");
  res.setHeader("referrer-policy", "no-referrer");
  const url = URL.parse(req.url ?? "/", "http://localhost");
  if (!url) return void res.writeHead(400).end();
  if (url.pathname.startsWith("/api/")) void api(req, res, url);
  else file(req, res, url.pathname);
}).listen(PORT, HOST, () => console.log(`Listening on http://${HOST}:${PORT}`));
