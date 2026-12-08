"use client";

import { useEffect, useState } from "react";

type Status = { enabled: boolean; discovery: "device" };
export function JumpJumpPanel({ provider = "JumpJump" }: { provider?: "JumpJump" | "Lantern" }) {
  const [status, setStatus] = useState<Status | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  async function api(init?: RequestInit) {
    const response = await fetch(`/api/admin/${provider.toLowerCase()}`, { ...init, cache: "no-store", headers: { "Content-Type": "application/json" } });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || `${provider} request failed`);
    return result;
  }
  useEffect(() => {
    let active = true;
    api().then(result => { if (active) setStatus(result); }).catch(error => { if (active) setMessage(error.message); });
    return () => { active = false; };
  }, [provider]);
  async function update() {
    if (!status || busy) return;
    setBusy(true);
    setMessage("");
    try {
      await api({ method: "PATCH", body: JSON.stringify({ enabled: !status.enabled }) });
      setStatus(await api());
      setMessage("Saved and published. Clients receive this change on their next server refresh.");
    } catch (error) { setMessage(error instanceof Error ? error.message : `${provider} request failed`); setStatus(await api().catch(() => null)); }
    finally { setBusy(false); }
  }
  return <div className="rounded-2xl border border-zinc-800 bg-zinc-950/70 p-4 space-y-3">
    <h2 className="font-semibold text-white">{provider} free servers</h2>
    <p className="text-sm text-zinc-400">Each Android device fetches its own guest servers directly from {provider}. Our server only publishes this visibility setting, never provider credentials. Premium servers are unaffected.</p>
    {status && <p className="text-sm text-zinc-300">{status.enabled ? "Enabled" : "Disabled"} · Device-side discovery</p>}
    <div className="flex flex-wrap gap-3">
      <button type="button" disabled={!status || busy} onClick={() => void update()} className="rounded-lg border border-zinc-700 px-3 py-2 text-sm disabled:opacity-40">{busy ? "Working…" : `${status?.enabled ? "Disable" : "Enable"} ${provider}`}</button>
    </div>
    <p className="text-xs text-amber-300">Changes are published automatically, preserving other currently published servers. Disabled {provider} servers disappear on the next successful client refresh in supported app versions. Older apps may not understand a new provider switch. Offline devices cannot receive changes until they reconnect.</p>
    {message && <p role="status" className="text-sm text-zinc-300">{message}</p>}
  </div>;
}
