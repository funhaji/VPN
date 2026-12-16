"use client";

import { useCallback, useEffect, useState } from "react";

type Subscription = { id: string; reference: string; kind: string; days: number; devices: number; device_limit: number; traffic_limit: string; used_bytes: string; activated_at: string | null; expires_at: string | null; revoked_at: string | null };
type Server = { id: string; name: string; country: string; controller_node: string; enabled: boolean };
type Log = { id: string; device_hash: string | null; device_id: string | null; subscription_id: string | null; event: string; detail: string; created_at: string };
type BlockedDevice = { device_hash: string; device_id: string | null; platform: string | null; blocked_at: string };
type EnrolledDevice = { device_hash: string; device_id: string | null; platform: string | null; blocked_at: string | null; trial_claimed_at: string | null; active_reference: string | null; linked_trial: boolean };
type DeviceBinding = { subscription_id: string; device_hash: string; device_id: string | null; platform: string; blocked_at: string | null; redeemed_at: string };
type KeyLookup = { subscription: Subscription | null; bindings: DeviceBinding[] };

async function lookupSubscription(key: string, signal: AbortSignal): Promise<KeyLookup> {
  const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  const keyHash = btoa(String.fromCharCode(...new Uint8Array(hash))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, "");
  const response = await fetch("/api/admin/premium", {
    method: "POST", cache: "no-store", signal, headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "lookup-key", keyHash }),
  });
  const result = await response.json();
  if (!response.ok) throw new Error(result.error || "Subscription lookup failed");
  return result;
}

export function PremiumPanel({ catalog, onCatalogChange }: {
  catalog: { id: string; isPremium?: boolean }[]; onCatalogChange: () => Promise<void>;
}) {
  const premiumIds = new Set(catalog.filter(server => server.isPremium).map(server => server.id));
  const [data, setData] = useState<{ subscriptions: Subscription[]; servers: Server[]; logs: Log[]; devices: BlockedDevice[]; enrolledDevices: EnrolledDevice[]; bindings: DeviceBinding[]; trialsEnabled: boolean }>();
  const [section, setSection] = useState<"subscriptions" | "servers" | "security">("subscriptions");
  const [subscriptionFilter, setSubscriptionFilter] = useState("all");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [loading, setLoading] = useState(true);
  const [notice, setNotice] = useState("");
  const [search, setSearch] = useState("");
  const [lookup, setLookup] = useState<KeyLookup | "failed">();
  const keySearch = search.trim().toUpperCase().startsWith("ASTRO-");
  const fullKey = /^ASTRO-[A-F0-9]{48}$/i.test(search.trim()) ? search.trim().toUpperCase() : "";
  const [issued, setIssued] = useState("");
  const [days, setDays] = useState(30);
  const [devices, setDevices] = useState(1);
  const [gb, setGb] = useState(30);
  const [plan, setPlan] = useState("custom");
  type Plan = { label: string; days: number; devices: number; gb: number };
  const plans: Plan[] = [
    { label: "Monthly · 30 days · 2 devices · 50 GiB", days: 30, devices: 2, gb: 50 },
    { label: "Quarterly · 90 days · 3 devices · 150 GiB", days: 90, devices: 3, gb: 150 },
  ];
  const applyPlan = (p: Plan) => { setPlan(p.label); setDays(p.days); setDevices(p.devices); setGb(p.gb); };
  const [name, setName] = useState("");
  const [country, setCountry] = useState("DE");
  const [config, setConfig] = useState("");
  const [editingId, setEditingId] = useState("");
  const [editDays, setEditDays] = useState(30);
  const [editDevices, setEditDevices] = useState(1);
  const [editTrafficGiB, setEditTrafficGiB] = useState(30);
  const [editUsedGiB, setEditUsedGiB] = useState(0);
  const [editExpiry, setEditExpiry] = useState("");
  const load = useCallback(async () => {
    setLoading(true);
    setLookup(undefined);
    try {
      const response = await fetch("/api/admin/premium", { cache: "no-store" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      setData(result); setError("");
    } catch (e) { setError(e instanceof Error ? e.message : "Failed to load premium"); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    if (!fullKey || loading) return;
    const controller = new AbortController();
    void lookupSubscription(fullKey, controller.signal).then(
      result => { if (!controller.signal.aborted) setLookup(result); },
      () => { if (!controller.signal.aborted) setLookup("failed"); },
    );
    return () => controller.abort();
  }, [fullKey, loading]);
  async function action(payload: object) {
    setBusy(true); setError(""); setNotice("");
    try {
      const response = await fetch("/api/admin/premium", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error);
      if (result.key) setIssued(result.key);
      if ("action" in payload && payload.action === "server") { setConfig(""); setName(""); }
      if ("action" in payload && payload.action === "delete-subscription") { setEditingId(""); setIssued(""); }
      if ("action" in payload && (payload.action === "toggle-server" || payload.action === "sync-servers")) await onCatalogChange();
      setNotice(typeof result.synced === "number" ? `Synced ${result.synced} Premium catalog entries. Review private or unmatched servers below.` : "Changes saved successfully.");
      await load();
    } catch (e) { setError(e instanceof Error ? e.message : "Operation failed"); }
    finally { setBusy(false); }
  }
  const input = "mt-1 w-full rounded-xl border border-white/15 bg-black/20 px-3 py-2.5 text-sm text-slate-100 outline-none focus:border-cyan-400/60 focus:ring-2 focus:ring-cyan-400/20";
  const button = "inline-flex min-h-10 shrink-0 items-center justify-center rounded-xl border px-4 py-2 text-sm font-semibold transition focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-cyan-400 disabled:cursor-not-allowed disabled:opacity-40";
  const secondary = `${button} border-white/15 bg-white/5 text-slate-200 hover:bg-white/10`;
  const primary = `${button} border-cyan-400/30 bg-cyan-400/15 text-cyan-200 hover:bg-cyan-400/25`;
  const danger = `${button} border-rose-400/30 bg-rose-400/10 text-rose-200 hover:bg-rose-400/20`;
  const card = "rounded-2xl border border-white/10 bg-zinc-950/40 p-4 sm:p-5 space-y-4";
  const startEditing = (sub: Subscription) => {
    setEditingId(sub.id); setEditDays(sub.days); setEditDevices(sub.device_limit);
    setEditTrafficGiB(Number(sub.traffic_limit) / 1073741824); setEditUsedGiB(Number(sub.used_bytes) / 1073741824);
    const expiry = sub.expires_at ? new Date(sub.expires_at) : null;
    setEditExpiry(expiry ? new Date(expiry.getTime() - expiry.getTimezoneOffset() * 60_000).toISOString().slice(0, 16) : "");
  };
  const match = lookup === "failed" ? undefined : lookup;
  const visibleSubscriptions = keySearch ? (match?.subscription ? [match.subscription] : [])
    : data?.subscriptions.filter(sub => (subscriptionFilter === "all" || sub.kind === subscriptionFilter) && `${sub.reference} ${sub.kind}`.toLowerCase().includes(search.toLowerCase().trim()));
  return <section className="space-y-5 min-w-0">
    <header className="flex flex-wrap items-center justify-between gap-4"><div><h2 className="text-xl font-semibold">Premium</h2><p className="text-sm text-slate-400">Manage subscriptions and trial activation.</p></div><button className={secondary} disabled={loading || busy} onClick={() => void load()}>{loading ? "Refreshing…" : "Refresh"}</button></header>
    {notice && <p role="status" className="rounded-xl border border-emerald-400/20 bg-emerald-400/10 p-3 text-sm text-emerald-200">{notice}</p>}
    {data && <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">{[["Subscriptions", data.subscriptions.length], ["Revoked", data.subscriptions.filter(sub => sub.revoked_at).length], ["Enabled servers", data.servers.filter(server => server.enabled).length], ["Blocked devices", data.devices.length]].map(([label, count]) => <div key={label} className={card}><p className="text-xs font-medium uppercase tracking-wider text-slate-400">{label}</p><p className="text-2xl font-semibold text-slate-100">{count}</p></div>)}</div>}
    {error && <p role="alert" className="text-rose-300">{error}</p>}
    <nav aria-label="Premium sections" className="flex flex-wrap gap-2">{(["subscriptions", "servers", "security"] as const).map(tab => <button key={tab} className={section === tab ? primary : secondary} aria-pressed={section === tab} onClick={() => setSection(tab)}>{tab === "subscriptions" ? "Subscriptions" : tab === "servers" ? `Servers (${data?.servers.length ?? 0})` : "Devices & audit"}</button>)}</nav>
    {section === "subscriptions" && <div className={`${card} flex flex-wrap items-center justify-between gap-3`}><div><h3 className="font-semibold">Trial activation <span className={data?.trialsEnabled ? "text-emerald-300" : "text-amber-200"}>{data ? data.trialsEnabled ? "· Enabled" : "· Paused" : ""}</span></h3><p className="mt-1 text-sm text-slate-400">Pause new trials without affecting existing trials or paid subscriptions.</p></div><button className={data?.trialsEnabled ? danger : primary} disabled={!data || busy || loading} onClick={() => void action({ action: "trial-settings", enabled: !data?.trialsEnabled })}>{data?.trialsEnabled ? "Pause trials" : "Enable trials"}</button></div>}
    {issued && <div className="rounded-xl border border-emerald-400/30 bg-emerald-400/5 p-4"><strong>Save this key now — shown only once</strong><p className="break-all font-mono my-3 select-all">{issued}</p><div className="flex flex-wrap gap-2"><button className={primary} onClick={() => { void navigator.clipboard.writeText(issued).then(() => setNotice("Key copied."), () => setError("Clipboard unavailable. Select and copy the key manually.")); }}>Copy key</button><button className={secondary} onClick={() => setIssued("")}>Dismiss key</button></div></div>}
    {section === "subscriptions" && <details className={card}><summary className="cursor-pointer font-semibold">Create subscription key</summary><form className="space-y-3" onSubmit={e => { e.preventDefault(); void action({ action: "issue", days, devices, bytes: Math.round(gb * 1073741824) }); }}>
      <h3 className="font-semibold">Create subscription key</h3>
      <div className="flex flex-wrap gap-2">
        {plans.map(p => (
          <button type="button" key={p.label} onClick={() => applyPlan(p)} aria-pressed={plan === p.label}
            className={`rounded-full border px-3 py-1.5 text-xs transition ${plan === p.label ? "border-cyan-400/60 bg-cyan-400/15 text-cyan-200" : "border-white/15 text-slate-300 hover:border-white/30"}`}>
            {p.label}
          </button>
        ))}
        <button type="button" onClick={() => setPlan("custom")} aria-pressed={plan === "custom"}
          className={`rounded-full border px-3 py-1.5 text-xs transition ${plan === "custom" ? "border-cyan-400/60 bg-cyan-400/15 text-cyan-200" : "border-white/15 text-slate-300 hover:border-white/30"}`}>
          Custom
        </button>
      </div>
      <div className="grid sm:grid-cols-3 gap-3">
        <label>Days<input className={input} type="number" min="1" max="3650" required value={days} onChange={e => setDays(Number(e.target.value))} /></label>
        <label>Device slots<input className={input} type="number" min="1" max="100" required value={devices} onChange={e => setDevices(Number(e.target.value))} /></label>
        <label>Total traffic (GiB)<input className={input} type="number" min="0.01" step="0.01" required value={gb} onChange={e => setGb(Number(e.target.value))} /></label>
      </div><p className="text-xs text-slate-400">The clock starts on first redemption. Redeemed device slots cannot be reset by logging out.</p><button disabled={busy} className={primary}>{busy ? "Saving…" : "Create key"}</button>
    </form></details>}
    {section === "servers" && <><p className="text-xs text-slate-400">Private configs are available only to active subscribers. Deleting or revoking an app subscription cannot invalidate provider credentials already copied outside the app.</p><details className={card}><summary className="cursor-pointer font-semibold">Add private premium server</summary><form className="space-y-3" onSubmit={e => { e.preventDefault(); void action({ action: "server", name, country, rawConfig: config }); }}>
      <h3 className="font-semibold">Add private premium server</h3><div className="grid sm:grid-cols-2 gap-3"><label>Display name<input className={input} required maxLength={70} value={name} onChange={e => setName(e.target.value)} /></label><label>Country<input className={input} required maxLength={80} value={country} onChange={e => setCountry(e.target.value)} /></label></div>
      <label className="block">Private provider config<textarea className={`${input} min-h-32 font-mono`} required value={config} onChange={e => setConfig(e.target.value)} placeholder="Imported share link or JSON profile — encrypted at rest, never published to the free catalog" /></label><button disabled={busy} className={primary}>Add premium server</button>
    </form></details>
    <div className={card}>
      <h3 className="font-semibold">Premium servers</h3>
      <p className="text-sm text-slate-400">Sync refreshes Premium entries from the server catalog. Disabled entries stay disabled. Review private or unmatched entries and disable any old replacements.</p>
      <button className={primary} disabled={busy} onClick={() => void action({ action: "sync-servers" })}>Sync from catalog</button>
      {data?.servers.map(server => <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3" key={server.id}>
        <span className="min-w-0 break-words">{server.name} · {server.country}
          <small className="block text-slate-400">{premiumIds.has(server.id) ? "Catalog" : "Private or unmatched"} · {server.controller_node} · {server.enabled ? "Enabled" : "Disabled"} · {server.id}</small>
        </span>
        <button className={server.enabled ? secondary : primary} disabled={busy} onClick={() => void action({ action: "toggle-server", id: server.id, enabled: !server.enabled })}>{server.enabled ? "Disable" : "Enable"}</button>
      </div>)}
      {data && !data.servers.length && <p className="text-sm text-slate-400">No premium servers yet. Add one above or use Premium only in the server editor.</p>}
    </div>
    </>}
    {section === "subscriptions" && <div className={card}>
      <div className="flex flex-wrap items-center justify-between gap-3"><h3 className="font-semibold">Subscriptions</h3>
        <div className="flex w-full items-center gap-2 sm:max-w-md">
          <input aria-label="Search subscriptions by key, reference or plan" placeholder="Paste a key or search reference or plan…"
            type={keySearch ? "password" : "text"} autoComplete="off" spellCheck={false} className={`${input} min-w-0`} value={search}
            onChange={e => {
              const value = e.target.value;
              if (value.trim().toUpperCase() !== fullKey) setLookup(undefined);
              setSearch(value);
            }} />
          {search && <button className={secondary} onClick={() => { setSearch(""); setLookup(undefined); }}>Clear</button>}
        </div>
      </div>
      {keySearch ? <p role="status" className="text-sm text-slate-400">{!fullKey ? "Enter the complete ASTRO- subscription key."
        : lookup === "failed" ? "Subscription lookup failed. Refresh to try again."
        : !match ? "Searching all subscriptions…" : match.subscription ? "Exact key match" : "No subscription matches this key."}</p>
        : <div className="flex flex-wrap gap-2">{["all", "paid", "trial"].map(filter => <button key={filter} className={subscriptionFilter === filter ? primary : secondary} aria-pressed={subscriptionFilter === filter} onClick={() => setSubscriptionFilter(filter)}>{filter === "all" ? "All" : filter === "paid" ? "Paid" : "Trials"}</button>)}</div>}
      {visibleSubscriptions?.map(sub => {
        const expired = Boolean(sub.expires_at && new Date(sub.expires_at).getTime() <= Date.now());
        const exhausted = Number(sub.used_bytes) >= Number(sub.traffic_limit);
        const status = sub.revoked_at ? "Revoked" : expired ? "Expired" : exhausted ? "Traffic exhausted" : sub.expires_at ? "Active" : "Awaiting redemption";
        const assigned = match?.bindings ?? data?.bindings.filter(binding => binding.subscription_id === sub.id) ?? [];
        return <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-4" key={sub.id}>
          <div className="min-w-0 space-y-2"><div className="flex flex-wrap items-center gap-2"><strong className="break-all font-mono">{sub.reference}</strong><span className={`rounded-full border px-2.5 py-1 text-xs ${status === "Active" ? "border-emerald-400/25 bg-emerald-400/10 text-emerald-200" : "border-white/15 bg-white/5 text-slate-300"}`}>{status}</span></div><p className="text-sm text-slate-400">{sub.kind} · {sub.days} days · {sub.devices}/{sub.device_limit} devices · {(Number(sub.used_bytes) / 1073741824).toFixed(2)}/{(Number(sub.traffic_limit) / 1073741824).toFixed(2)} GiB</p><p className="text-xs text-slate-400">{sub.expires_at ? `Expires ${new Date(sub.expires_at).toLocaleString()}` : "Clock starts on first redemption"}</p></div>
          <div className="flex flex-wrap gap-2 w-full sm:w-auto"><button className={secondary} disabled={busy} onClick={() => startEditing(sub)}>Edit</button>
          <button className={secondary} disabled={busy} onClick={() => { if (confirm(`Rotate ${sub.reference}? The old key stops working; the replacement is shown once.`)) void action({ action: "rotate-key", id: sub.id }); }}>Rotate key</button>
          <button className={sub.revoked_at ? primary : danger} disabled={busy} onClick={() => {
            const operation = sub.revoked_at ? "unrevoke" : "revoke";
            if (confirm(sub.revoked_at ? `Unrevoke ${sub.reference}? Expiry, traffic usage and device blocks will not change.` : `Revoke ${sub.reference}?`)) void action({ action: operation, id: sub.id });
          }}>{sub.revoked_at ? "Unrevoke" : "Revoke"}</button>
          <button className={danger} disabled={busy} onClick={() => { if (confirm(`Permanently delete ${sub.reference}? This removes access, usage sessions and device links. It cannot be undone.${sub.kind === "trial" ? " Devices with no remaining trial links may claim a new trial when trials are enabled." : ""}`)) void action({ action: "delete-subscription", id: sub.id }); }}>Delete</button></div>
          {editingId === sub.id && <form className="w-full basis-full rounded-xl border border-white/10 bg-black/20 p-3 space-y-3" onSubmit={e => {
            e.preventDefault();
            const trafficLimit = Math.round(editTrafficGiB * 1073741824);
            const usedBytes = Math.round(editUsedGiB * 1073741824);
            if (usedBytes > trafficLimit) { setError("Used traffic cannot exceed the traffic limit."); return; }
            void action({ action: "edit-key", id: sub.id, days: editDays, devices: editDevices, trafficLimit, usedBytes,
              expiresAt: editExpiry ? new Date(editExpiry).toISOString() : null });
            setEditingId("");
          }}>
            <h4 className="font-medium">Edit {sub.reference}</h4>
            <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-5">
              <label>Plan days<input className={input} type="number" min="1" max="3650" required value={editDays} onChange={e => setEditDays(Number(e.target.value))} /></label>
              <label>Device limit<input className={input} type="number" min="1" max="100" required value={editDevices} onChange={e => setEditDevices(Number(e.target.value))} /></label>
              <label>Traffic limit (GiB)<input className={input} type="number" min="0.01" step="any" required value={editTrafficGiB} onChange={e => setEditTrafficGiB(Number(e.target.value))} /></label>
              <label>Traffic used (GiB)<input className={input} type="number" min="0" step="any" required value={editUsedGiB} onChange={e => setEditUsedGiB(Number(e.target.value))} /></label>
              <label>Expires at<input className={input} type="datetime-local" value={editExpiry} onChange={e => setEditExpiry(e.target.value)} /></label>
            </div>
            <div className="flex flex-wrap gap-2"><button disabled={busy} className={primary}>Save changes</button><button type="button" disabled={busy} className={secondary} onClick={() => setEditUsedGiB(0)}>Set used traffic to 0</button><button type="button" className={secondary} onClick={() => setEditingId("")}>Cancel</button></div>
          </form>}
          {assigned.length > 0 && <details className="w-full basis-full text-sm"><summary className="cursor-pointer text-slate-400">Linked devices ({assigned.length})</summary>{assigned.map(device => <div key={device.device_hash} className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-white/10 pt-2"><span className="min-w-0 break-all">{device.device_id || `Legacy hash: ${device.device_hash}`} · {device.platform}{device.blocked_at ? " · blocked" : ""}</span><button className={danger} disabled={busy} onClick={() => { if (confirm(`Remove ${device.device_id || "this device"} from ${sub.reference}?`)) void action({ action: "remove-device", id: sub.id, deviceHash: device.device_hash }); }}>Remove device</button></div>)}</details>}
        </div>;
      })}
      {!keySearch && data && !visibleSubscriptions?.length && <p className="text-sm text-slate-400">{search || subscriptionFilter !== "all" ? "No subscriptions match your filters." : "No subscriptions yet. Create a key above."}</p>}
    </div>}
    {section === "security" && <div className="space-y-4 [&>div]:max-h-[32rem] [&>div]:overflow-y-auto">
    <div className={card}><h3 className="font-semibold">Blocked devices</h3><p className="text-xs text-slate-400">Devices blocked by the protocol guard. Unblocking clears the block and restores the subscription that was revoked with it.</p>{data?.devices.length ? data.devices.map(device => <div className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3" key={device.device_hash}><span className="min-w-0 break-all"><strong className="font-mono text-xs">{device.device_id || `Legacy hash: ${device.device_hash}`}</strong><small className="block text-slate-400">{device.platform || "unknown platform"} · blocked {new Date(device.blocked_at).toLocaleString()}</small></span><button className={primary} disabled={busy} onClick={() => { if (confirm(`Unblock device ${device.device_id || device.device_hash.slice(0, 12)} and restore its subscription?`)) void action({ action: "unblock-device", deviceHash: device.device_hash }); }}>Unblock</button></div>) : <p className="text-sm text-slate-400">{loading ? "Loading devices…" : "No blocked devices."}</p>}</div>
    <div className="rounded-2xl border border-white/10 p-4 space-y-3"><h3 className="font-semibold">Security audit · latest 200 events</h3><p className="text-xs text-slate-400">No subscription secrets, server credentials, browsing destinations or request bodies are logged.</p>{data?.logs.map(log => <article key={log.id} className="border-t border-white/10 pt-3 break-all"><strong>{log.event}</strong><time className="block text-xs text-slate-400">{new Date(log.created_at).toLocaleString()}</time><p className="text-sm">{log.detail}</p><p className="text-xs text-slate-400">Device: {log.device_id || (log.device_hash ? `Legacy hash: ${log.device_hash}` : "—")} · Subscription: {log.subscription_id || "—"}</p></article>)}</div>
    <div className={card}><h3 className="font-semibold">Enrolled devices and trials</h3><p className="text-xs text-slate-400">Removing all trial links or deleting their subscriptions restores trial eligibility when trials are enabled. Device blocks and active premium plans still apply.</p>{data?.enrolledDevices.map(device => <div key={device.device_hash} className="flex flex-wrap items-center justify-between gap-3 border-t border-white/10 pt-3"><span className="min-w-0 break-all"><strong className="font-mono text-xs">{device.device_id || `Legacy hash: ${device.device_hash}`}</strong><small className="block text-slate-400">{device.platform || "unknown platform"} · {device.active_reference ? `Key ${device.active_reference}` : "No active key"} · {device.linked_trial ? "Linked to a trial" : "No trial link"}{device.blocked_at ? " · blocked" : ""}</small></span></div>)}{data && !data.enrolledDevices.length && <p className="text-sm text-slate-400">No enrolled devices yet.</p>}</div>
    </div>}
  </section>;
}
