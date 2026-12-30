/** Builds the server and gathers it with the exported interface in dist/. Takes an optional Rust target. */
import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { brotliCompressSync } from "node:zlib";

const target = process.argv[2];
// On the NAS itself, Synology Photos is reached over plain HTTP, so encryption is left out.
const options = target ? ["--target", target, "--no-default-features"] : [];
// Keep this machine's folder names out of the program.
const RUSTFLAGS = `--remap-path-prefix=${process.cwd()}=. --remap-path-prefix=${homedir()}=~`;
execFileSync("cargo", ["build", "--release", "--locked", ...options], {
  cwd: "server",
  stdio: "inherit",
  env: { ...process.env, CARGO_ENCODED_RUSTFLAGS: RUSTFLAGS.split(" --").map((f, i) => (i ? `--${f}` : f)).join("\x1f") },
});

rmSync("dist", { recursive: true, force: true });
cpSync("out", "dist/public", { recursive: true });
copyFileSync(join("server/target", target ?? "", "release/glass-photos"), "dist/glass-photos");
for (const f of readdirSync("dist/public", { recursive: true, withFileTypes: true }))
  if (f.isFile() && [".html", ".js", ".css", ".txt", ".svg"].includes(extname(f.name))) {
    const path = join(f.parentPath, f.name);
    writeFileSync(`${path}.br`, brotliCompressSync(readFileSync(path)));
  }
