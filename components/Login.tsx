"use client";
import { useState, type FormEvent } from "react";
import { Glass } from "./Glass";

export function Login({ onDone }: { onDone: (account: string) => void }) {
  const [msg, setMsg] = useState("");
  const [otp, setOtp] = useState(false);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(e.currentTarget));
    setBusy(true);
    setMsg("");
    try {
      const r = await fetch("/api/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(f),
      });
      if (r.ok) return onDone(String(f.account));
      const j = await r.json();
      if (j.otp) setOtp(true);
      setMsg(j.message ?? "Can't reach the NAS. Check that it's on and you're on the same network.");
    } catch {
      setMsg("Can't reach the app server.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <main className="login">
      <div className="orbs" aria-hidden />
      <Glass className="login-card">
        <form onSubmit={submit}>
          <h1>Photos</h1>
          <p>Sign in with your Synology account.</p>
          <input name="account" aria-label="Account" placeholder="Account" autoComplete="username" autoCapitalize="none" autoFocus required />
          <input name="password" aria-label="Password" type="password" placeholder="Password" autoComplete="current-password" required />
          {otp && (
            <input name="otp" aria-label="Verification code" placeholder="Verification code" inputMode="numeric" autoComplete="one-time-code" autoFocus />
          )}
          <button disabled={busy}>{busy ? "Signing in…" : "Sign In"}</button>
          <div role="alert" className="error">{msg}</div>
        </form>
      </Glass>
    </main>
  );
}
