/** Bundles the server and the exported interface into dist/, which runs with Node alone. */
import { cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { brotliCompressSync } from "node:zlib";
import { build } from "esbuild";

rmSync("dist", { recursive: true, force: true });
await build({
  entryPoints: ["server/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  minify: true,
  platform: "node",
  format: "esm",
  target: "node22",
});
cpSync("out", "dist/public", { recursive: true });
for (const f of readdirSync("dist/public", { recursive: true, withFileTypes: true }))
  if (f.isFile() && [".html", ".js", ".css", ".txt", ".svg"].includes(extname(f.name))) {
    const path = join(f.parentPath, f.name);
    writeFileSync(`${path}.br`, brotliCompressSync(readFileSync(path)));
  }
