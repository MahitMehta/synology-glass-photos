import type { NextConfig } from "next";
import { PHASE_DEVELOPMENT_SERVER } from "next/constants";

/** Next.js only builds the interface. The API is in server/, which `next dev` forwards to. */
export default (phase: string): NextConfig => ({
  reactStrictMode: true,
  turbopack: { root: import.meta.dirname },
  ...(phase === PHASE_DEVELOPMENT_SERVER
    ? { rewrites: async () => [{ source: "/api/:path*", destination: "http://127.0.0.1:3212/api/:path*" }] }
    : { output: "export" }),
});
