"use client";
import dynamic from "next/dynamic";
import { useEffect, useState } from "react";
import { idbClear } from "@/lib/client/idb";
import { STORE_DIR } from "@/lib/client/lru-store";
import { Login } from "./Login";

// Canvas, worker and storage APIs only exist in the browser.
const Timeline = dynamic(() => import("./Timeline").then((m) => m.Timeline), { ssr: false });

export function App() {
  /** Whether someone signed in here before. If the session has since ended, the API says so. */
  const [authed, setAuthed] = useState<boolean | null>(null);
  useEffect(() => setAuthed(localStorage.getItem("signedIn") === "1"), []);
  const change = (on: boolean) => {
    localStorage.setItem("signedIn", on ? "1" : "0");
    setAuthed(on);
  };
  if (authed === null) return null;
  if (authed) return <Timeline onSignedOut={() => change(false)} />;
  return (
    <Login
      onDone={async (account) => {
        // Never show one account's cached library to another.
        const last = localStorage.getItem("account");
        if (last && last !== account) {
          await idbClear();
          const root = await navigator.storage?.getDirectory?.().catch(() => null);
          await root?.removeEntry(STORE_DIR, { recursive: true }).catch(() => {});
        }
        localStorage.setItem("account", account);
        change(true);
      }}
    />
  );
}
