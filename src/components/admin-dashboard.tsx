"use client";

import { useCallback, useDeferredValue, useEffect, useId, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import type { AdminServerRecord as ServerRecord } from "@/types/server";
import { detectProfileMetadata, splitImportedProfiles, parseWireGuardConf, type ParsedWireGuardProfile } from "@/lib/profile-import";
import { protocolSupportsCredentials, unwrapOpenVpnProfileContent, readStoredCredentials } from "@/lib/credentials";
import { RoutingRulesPanel } from "@/components/routing-rules-panel";
import { ActiveUsersPanel } from "@/components/active-users-panel";
import { DbSyncModal } from "@/components/db-sync-modal";
import { BulkReplaceModal } from "@/components/bulk-replace-modal";
import { AccessPolicyPanel } from "@/components/access-policy-panel";
import { PremiumPanel } from "@/components/premium-panel";
import { JumpJumpPanel } from "@/components/jumpjump-panel";
import { COUNTRIES, flagFromCountryCode, getCountryMeta, normalizeLocationCode } from "@/lib/countries";
import { createAutoNamer, namingServersForTier, type IdentifiedNamingServer, type RenamePlan } from "@/lib/server-naming";
import styles from "./admin-dashboard.module.css";

type TabId = "v2ray" | "ssh" | "openvpn" | "wireguard" | "warp" | "custom" | "bulk" | "routing" | "http" | "l2tp" | "users" | "safety" | "premium";
type SshMode = "direct" | "http" | "ws" | "dnstt";
type SshResolverMode = "udp" | "dot" | "doh";
type OpenVpnMode = "tcp" | "udp";
type OpenVpnInputMode = "file" | "paste";
type WireGuardInputMode = "form" | "file" | "paste";

type WgConfigFile = {
  id: string;
  name: string;
  content: string;
  selected: boolean;
  parsed: ParsedWireGuardProfile | null;
};

type OvpnFile = {
  id: string;
  name: string;
  content: string;
  selected: boolean;
  username: string;
  password: string;
};

type FormState = {
  name: string;
  country: string;
  notice: string;
  host: string;
  port: string;
  rawConfig: string;
  extraJson: string;
  mux: boolean;
  fragment: boolean;
  sniffing: boolean;
  allowInsecure: boolean;
  isPremium: boolean;
  sshUser: string;
  sshPassword: string;
  sshPrivateKey: string;
  sshPrivateKeyPassphrase: string;
  sshHostKeys: string;
  sshClientVersion: string;
  sshResolver: string;
  dnsttQuerySize: string;
  dnsttMtu: string;
  sshDomain: string;
  sshPublicKey: string;
  sshTunnelPort: string;
  sshLocalPort: string;
  wgLocalAddress: string;
  wgPrivateKey: string;
  wgPeerPublicKey: string;
  wgPresharedKey: string;
  wgAllowedIps: string;
  wgReserved: string;
  wgMtu: string;
  wgDns: string;
  wgConf: string;
  openVpnUsername: string;
  openVpnPassword: string;
  httpUsername: string;
  httpPassword: string;
  l2tpUsername: string;
  l2tpPassword: string;
  l2tpPsk: string;
  l2tpAuths: L2tpAuthItem[];
  warpJc: string;
  warpJmin: string;
  warpJmax: string;
  warpI1: string;
};

type L2tpAuthItem = {
  id: string;
  username: string;
  password: string;
  psk: string;
};

const BLANK: FormState = {
  name: "",
  country: "",
  notice: "",
  host: "",
  port: "",
  rawConfig: "",
  extraJson: "{}",
  mux: false,
  fragment: false,
  sniffing: true,
  allowInsecure: false,
  isPremium: false,
  sshUser: "",
  sshPassword: "",
  sshPrivateKey: "",
  sshPrivateKeyPassphrase: "",
  sshHostKeys: "",
  sshClientVersion: "",
  sshResolver: "8.8.8.8:53",
  dnsttQuerySize: "1232",
  dnsttMtu: "1232",
  sshDomain: "",
  sshPublicKey: "",
  sshTunnelPort: "2222",
  sshLocalPort: "1080",
  wgLocalAddress: "10.0.0.2/32",
  wgPrivateKey: "",
  wgPeerPublicKey: "",
  wgPresharedKey: "",
  wgAllowedIps: "0.0.0.0/0",
  wgReserved: "",
  wgMtu: "1408",
  wgDns: "1.1.1.1, 8.8.8.8",
  wgConf: "",
  openVpnUsername: "",
  openVpnPassword: "",
  httpUsername: "",
  httpPassword: "",
  l2tpUsername: "",
  l2tpPassword: "",
  l2tpPsk: "",
  l2tpAuths: [],
  warpJc: "4",
  warpJmin: "40",
  warpJmax: "70",
  warpI1: "",
};

const PROTOCOLS: Array<{
  id: TabId;
  label: string;
  badge: string;
  support: string;
}> = [
  { id: "v2ray", label: "V2Ray", badge: "vless / vmess / trojan / ss / hy2 / socks", support: "Desktop-ready" },
  { id: "ssh", label: "SSH", badge: "direct / dnstt", support: "Direct ready & DNSTT stored" },
  { id: "warp", label: "WARP", badge: "Cloudflare Anycast", support: "Mobile & Desktop" },
  { id: "http", label: "HTTP", badge: "http proxy", support: "Desktop-ready" },
  { id: "wireguard", label: "WireGuard", badge: "structured profile", support: "Stored for rollout" },
  { id: "openvpn", label: "OpenVPN", badge: ".ovpn / inline", support: "Stored for rollout" },
  { id: "l2tp", label: "L2TP IPsec", badge: "native windows l2tp", support: "Desktop-ready" },
  { id: "custom", label: "Custom", badge: "sing-box / xray / URI", support: "Advanced" },
  { id: "bulk", label: "Bulk", badge: "JSON array import", support: "Import" },
  { id: "routing", label: "Routing Rules", badge: "Iran Direct", support: "Geo IP bypass" },
  { id: "users", label: "Active Users", badge: "Telemetry & Devices", support: "Live activity" },
  { id: "safety", label: "Catalog & Safety", badge: "V2 & API Policy", support: "Publication & deduplication" },
  { id: "premium", label: "Premium", badge: "Subscriptions & security", support: "Private servers" },
];

const NAV_META: Record<TabId, { short: string; tone: string; group: "protocols" | "manage" }> = {
  premium: { short: "PR", tone: "text-amber-200 ring-amber-400/30", group: "manage" },
  v2ray: { short: "V2", tone: "from-violet-500/30 to-violet-500/10 text-violet-200 ring-violet-400/30", group: "protocols" },
  ssh: { short: "SSH", tone: "from-amber-500/30 to-amber-500/10 text-amber-200 ring-amber-400/30", group: "protocols" },
  warp: { short: "WP", tone: "from-orange-500/30 to-orange-500/10 text-orange-200 ring-orange-400/30", group: "protocols" },
  http: { short: "HT", tone: "from-sky-500/30 to-sky-500/10 text-sky-200 ring-sky-400/30", group: "protocols" },
  wireguard: { short: "WG", tone: "from-rose-500/30 to-rose-500/10 text-rose-200 ring-rose-400/30", group: "protocols" },
  openvpn: { short: "OV", tone: "from-emerald-500/30 to-emerald-500/10 text-emerald-200 ring-emerald-400/30", group: "protocols" },
  l2tp: { short: "L2", tone: "from-cyan-500/30 to-cyan-500/10 text-cyan-200 ring-cyan-400/30", group: "protocols" },
  custom: { short: "{ }", tone: "from-zinc-500/30 to-zinc-500/10 text-zinc-200 ring-zinc-400/30", group: "protocols" },
  bulk: { short: "⇪", tone: "from-indigo-500/30 to-indigo-500/10 text-indigo-200 ring-indigo-400/30", group: "manage" },
  routing: { short: "⇄", tone: "from-teal-500/30 to-teal-500/10 text-teal-200 ring-teal-400/30", group: "manage" },
  users: { short: "◉", tone: "from-fuchsia-500/30 to-fuchsia-500/10 text-fuchsia-200 ring-fuchsia-400/30", group: "manage" },
  safety: { short: "🛡", tone: "from-emerald-500/30 to-emerald-500/10 text-emerald-200 ring-emerald-400/30", group: "manage" },
};

const stripLeadingCountryFlag = (value: string): string =>
  value
    .replace(/^(?:[\u{1F1E6}-\u{1F1FF}]{2}|[\p{Emoji_Presentation}\p{Extended_Pictographic}])\s*/u, "")
    .replace(/^[-–—:\s]+/, "")
    .trim();

const parseNumber = (value: string): number | undefined => {
  const parsed = Number(value.trim());
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const parseExtra = (raw: string): Record<string, string | number | boolean> => {
  const parsed = JSON.parse(raw || "{}") as unknown;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("Extra options must be a JSON object");
  }
  return parsed as Record<string, string | number | boolean>;
};

const splitList = (value: string, separator = /[\n,]+/): string[] =>
  value
    .split(separator)
    .map((item) => item.trim())
    .filter(Boolean);

const buildSshDirectConfig = (form: FormState): string =>
  JSON.stringify(
    {
      type: "ssh",
      tag: "proxy",
      server: form.host.trim(),
      server_port: parseNumber(form.port) ?? 22,
      user: form.sshUser.trim() || "root",
      ...(form.sshPassword.trim() ? { password: form.sshPassword.trim() } : {}),
      ...(form.sshPrivateKey.trim() ? { private_key: form.sshPrivateKey.trim() } : {}),
      ...(form.sshPrivateKeyPassphrase.trim()
        ? { private_key_passphrase: form.sshPrivateKeyPassphrase.trim() }
        : {}),
      ...(splitList(form.sshHostKeys).length > 0 ? { host_key: splitList(form.sshHostKeys) } : {}),
      ...(form.sshClientVersion.trim() ? { client_version: form.sshClientVersion.trim() } : {}),
    },
    null,
    2,
  );

const buildSshDnsttProfile = (form: FormState, resolverMode: SshResolverMode): string =>
  JSON.stringify(
    {
      type: "dnstt-ssh",
      ssh: {
        host: form.host.trim(),
        port: parseNumber(form.port) ?? 22,
        user: form.sshUser.trim(),
        ...(form.sshPassword.trim() ? { password: form.sshPassword.trim() } : {}),
      },
      tunnel: {
        transport: resolverMode,
        resolver: form.sshResolver.trim(),
        domain: form.sshDomain.trim(),
        public_key: form.sshPublicKey.trim(),
        local_port: parseNumber(form.sshLocalPort) ?? 1080,
        tunnel_port: parseNumber(form.sshTunnelPort) ?? 2222,
        ...(parseNumber(form.dnsttMtu) ? { mtu: parseNumber(form.dnsttMtu) } : {}),
        ...(parseNumber(form.dnsttQuerySize)
          ? { query_size: parseNumber(form.dnsttQuerySize) }
          : {}),
      },
    },
    null,
    2,
  );

const generateWireGuardConfFromForm = (form: FormState): string => {
  const lines: string[] = ["[Interface]"];
  if (form.wgPrivateKey.trim()) lines.push(`PrivateKey = ${form.wgPrivateKey.trim()}`);
  if (form.wgLocalAddress.trim()) lines.push(`Address = ${form.wgLocalAddress.trim()}`);
  if (form.wgDns.trim()) lines.push(`DNS = ${form.wgDns.trim()}`);
  if (form.wgMtu.trim()) lines.push(`MTU = ${form.wgMtu.trim()}`);

  lines.push("", "[Peer]");
  if (form.wgPeerPublicKey.trim()) lines.push(`PublicKey = ${form.wgPeerPublicKey.trim()}`);
  if (form.wgPresharedKey.trim()) lines.push(`PresharedKey = ${form.wgPresharedKey.trim()}`);
  const host = form.host.trim();
  const port = parseNumber(form.port) ?? 51820;
  if (host) lines.push(`Endpoint = ${host}:${port}`);
  if (form.wgAllowedIps.trim()) lines.push(`AllowedIPs = ${form.wgAllowedIps.trim()}`);
  if (form.wgReserved.trim()) lines.push(`Reserved = ${form.wgReserved.trim()}`);

  return lines.join("\n");
};

const buildWarpProfile = (form: FormState): string => {
  const host = form.host.trim();
  const port = parseNumber(form.port) ?? 2408;
  const jc = parseNumber(form.warpJc) ?? 4;
  const jmin = parseNumber(form.warpJmin) ?? 40;
  const jmax = parseNumber(form.warpJmax) ?? 70;
  const i1 = form.warpI1.trim();

  return JSON.stringify(
    {
      type: "warp",
      tag: "proxy",
      server: host,
      server_port: port,
      endpoint: {
        host,
        port,
      },
      options: {
        jc,
        jmin,
        jmax,
        ...(i1 ? { i1 } : {}),
        s1: 0,
        s2: 0,
        s3: 0,
        s4: 0,
        h1: 1,
        h2: 2,
        h3: 3,
        h4: 4,
        mtu: 1280,
      },
    },
    null,
    2,
  );
};

const buildWireGuardProfile = (form: FormState): string => {
  const generatedConf = form.wgConf.trim() || generateWireGuardConfFromForm(form);
  return JSON.stringify(
    {
      type: "wireguard-profile",
      endpoint: {
        host: form.host.trim(),
        port: parseNumber(form.port) ?? 51820,
      },
      local_address: splitList(form.wgLocalAddress),
      private_key: form.wgPrivateKey.trim(),
      peer_public_key: form.wgPeerPublicKey.trim(),
      ...(form.wgPresharedKey.trim() ? { pre_shared_key: form.wgPresharedKey.trim() } : {}),
      ...(splitList(form.wgAllowedIps).length > 0 ? { allowed_ips: splitList(form.wgAllowedIps) } : {}),
      ...(splitList(form.wgDns).length > 0 ? { dns: splitList(form.wgDns) } : {}),
      ...(splitList(form.wgReserved).length > 0
        ? { reserved: splitList(form.wgReserved).map((item) => Number(item)).filter(Number.isFinite) }
        : {}),
      ...(parseNumber(form.wgMtu) ? { mtu: parseNumber(form.wgMtu) } : {}),
      ...(generatedConf ? { conf: generatedConf } : {}),
    },
    null,
    2,
  );
};

const parseOvpnRemote = (content: string): { host: string; port: number; transport: string } | null => {
  const match = content.match(/^remote[ \t]+(\S+)[ \t]+(\d+)(?:[ \t]+(udp|tcp))?/im);
  if (!match) return null;
  return { host: match[1], port: Number(match[2]), transport: (match[3] ?? "udp").toLowerCase() };
};

const buildOpenVpnProfile = (form: FormState, mode: OpenVpnMode): string => {
  const profileContent = unwrapOpenVpnProfileContent(form.rawConfig);
  const detected = parseOvpnRemote(profileContent);
  const host = form.host.trim() || detected?.host || "";
  const port = parseNumber(form.port) ?? detected?.port ?? 1194;
  const transport = detected?.transport ?? mode;
  return JSON.stringify(
    {
      type: "openvpn-profile",
      transport,
      remote: { host, port },
      credentials: {
        username: form.openVpnUsername.trim(),
        password: form.openVpnPassword.trim(),
      },
      profile: profileContent,
    },
    null,
    2,
  );
};

const buildHttpProfile = (form: FormState): string =>
  JSON.stringify(
    {
      type: "http",
      server: form.host.trim(),
      server_port: parseNumber(form.port) ?? 8080,
      ...(form.httpUsername.trim() ? { username: form.httpUsername.trim() } : {}),
      ...(form.httpPassword.trim() ? { password: form.httpPassword.trim() } : {}),
    },
    null,
    2,
  );

const buildL2tpProfile = (form: FormState): string => {
  const extraAuths = (form.l2tpAuths || [])
    .map((item) => ({
      username: item.username.trim(),
      password: item.password.trim(),
      ...(item.psk.trim() ? { psk: item.psk.trim() } : {}),
    }))
    .filter((item) => Boolean(item.username && item.password));

  return JSON.stringify(
    {
      server: form.host.trim(),
      username: form.l2tpUsername.trim(),
      password: form.l2tpPassword.trim(),
      psk: form.l2tpPsk.trim(),
      ...(extraAuths.length > 0 ? { auths: extraAuths } : {}),
    },
    null,
    2,
  );
};

/** " — 🇩🇪 Germany 3 … Germany 5" style suffix for success messages. */
const describeCreatedNames = (names: string[] | undefined) => {
  if (!names || names.length === 0) return "";
  if (names.length === 1) return ` as ${names[0]}`;
  return ` — ${names[0]} … ${stripLeadingCountryFlag(names[names.length - 1]).trim()}`;
};

type ServerImportResult = { count: number; names?: string[]; premiumWarnings?: string[] };
type ServerRenamePreview = RenamePlan & { revision: string };

const describeServerImport = (result: ServerImportResult, label: string, autoName: boolean) => {
  const text = `Imported ${result.count} ${label}${result.count === 1 ? "" : "s"}${autoName ? describeCreatedNames(result.names) : ""}`;
  const warning = result.premiumWarnings?.join("; ");
  return warning ? { ok: false, text: `${text}. ${warning}.` } : { ok: true, text };
};

/** First value that resolves to a known location code, or "GLOBAL". */
const firstKnownLocation = (...values: (string | null | undefined)[]) => {
  for (const value of values) {
    const code = normalizeLocationCode(value);
    if (code !== "GLOBAL") return code;
  }
  return "GLOBAL";
};

const buildImportedPayload = (
  rawConfig: string,
  fallbackProtocol: string,
  form: FormState,
  index = 0,
) => {
  const detected = detectProfileMetadata(rawConfig, fallbackProtocol);
  const explicitName = form.name.trim();
  const explicitCountry = form.country.trim();
  const explicitHost = form.host.trim();
  const explicitPort = parseNumber(form.port);
  const rawName = explicitName
    ? index > 0
      ? `${explicitName} #${index + 1}`
      : explicitName
    : detected.name;
  const safeName = rawName.trim() || `Imported profile #${index + 1}`;
  const rawCountry = (explicitCountry && explicitCountry !== "XX" && explicitCountry !== "GLOBAL")
    ? explicitCountry
    : (detected.country && detected.country !== "XX" && detected.country !== "GLOBAL")
      ? detected.country
      : safeName;
  const safeCountry = normalizeLocationCode(rawCountry);

  return {
    name: safeName,
    protocol: detected.protocol,
    country: safeCountry,
    rawConfig: detected.rawConfig,
    isEnabled: true,
    isPremium: form.isPremium,
    options: {
      mux: form.mux,
      fragment: form.fragment,
      sniffing: form.sniffing,
      allowInsecure: form.allowInsecure,
      extra: parseExtra(form.extraJson),
    },
    ...(explicitHost || detected.host ? { host: explicitHost || detected.host } : {}),
    ...(explicitPort || detected.port ? { port: explicitPort ?? detected.port } : {}),
  };
};

function ToggleChip(props: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  const { label, checked, onChange } = props;

  return (
    <button
      type="button"
      onClick={() => onChange(!checked)}
      className={`rounded-full border px-3 py-2 text-xs font-medium transition ${
        checked
          ? "border-cyan-400/60 bg-cyan-400/15 text-cyan-200"
          : "border-zinc-700 bg-zinc-900 text-zinc-400 hover:border-zinc-600 hover:text-zinc-200"
      }`}
    >
      {label}
    </button>
  );
}

function Field(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  mono?: boolean;
  type?: string;
}) {
  const { label, value, onChange, placeholder, mono, type = "text" } = props;

  return (
    <label className="block">
      <span className="mb-1 block text-xs text-zinc-500">{label}</span>
      <input
        type={type}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className={`w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500 ${mono ? "font-mono" : ""}`}
      />
    </label>
  );
}

function ServerNameField(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  autoName: boolean;
  onAutoNameChange: (value: boolean) => void;
  /** False while editing an existing server — auto naming only applies to new servers. */
  autoNameAvailable: boolean;
  /** Names that will be generated, in order. Empty when the location is unknown. */
  previewNames: string[];
  /** Shown instead of the preview when no names could be generated. */
  previewHint: string;
  /** Extra info under the preview, e.g. items whose location couldn't be detected. */
  previewNote?: string;
}) {
  const { label, value, onChange, placeholder, autoName, onAutoNameChange, autoNameAvailable, previewNames, previewHint, previewNote } = props;
  const active = autoName && autoNameAvailable;
  const shown = previewNames.length > 3
    ? `${previewNames[0]} … ${stripLeadingCountryFlag(previewNames[previewNames.length - 1])}`
    : previewNames.join(", ");

  return (
    <div className="block">
      <div className="mb-1 flex items-center justify-between gap-2">
        <span className="text-xs text-zinc-500">{label}</span>
        <button
          type="button"
          role="switch"
          aria-checked={active}
          disabled={!autoNameAvailable}
          onClick={() => onAutoNameChange(!autoName)}
          title={
            autoNameAvailable
              ? "Name new servers after their location, numbered after existing servers in the same country and tier"
              : "Auto naming applies to new servers only. Use “Auto-name” in the server list to rename existing ones."
          }
          className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-400 transition hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
        >
          <span
            className={`relative inline-flex h-3.5 w-6 items-center rounded-full transition ${active ? "bg-cyan-500" : "bg-zinc-700"}`}
          >
            <span
              className={`absolute h-2.5 w-2.5 rounded-full bg-white transition-all ${active ? "left-3" : "left-0.5"}`}
            />
          </span>
          Auto-name
        </button>
      </div>
      {active ? (
        <div
          className="flex min-h-[46px] w-full items-center gap-2 rounded-2xl border border-cyan-500/30 bg-cyan-500/5 px-3 py-2 text-sm"
          title={previewNames.join("\n")}
        >
          {previewNames.length > 0 ? (
            <>
              <span className="truncate text-zinc-100">{shown}</span>
              {previewNames.length > 1 ? (
                <span className="ml-auto flex-shrink-0 rounded-full border border-cyan-500/30 px-2 py-0.5 text-[10px] font-semibold text-cyan-300">
                  {previewNames.length} servers
                </span>
              ) : null}
            </>
          ) : (
            <span className="text-xs text-zinc-500">{previewHint}</span>
          )}
        </div>
      ) : (
        <input
          type="text"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          placeholder={placeholder}
          className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500"
        />
      )}
      {active && previewNote ? <p className="mt-1 text-[11px] text-amber-400/80">{previewNote}</p> : null}
    </div>
  );
}

function AutoNameModal(props: {
  plan: RenamePlan;
  scope: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void | Promise<void>;
}) {
  const { plan, scope, busy, onClose, onConfirm } = props;
  const { changes, unchanged, skipped } = plan;

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm" onClick={onClose}>
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="auto-name-title"
        onClick={(event) => event.stopPropagation()}
        className="flex max-h-[85vh] w-full max-w-2xl flex-col rounded-2xl border border-zinc-800 bg-zinc-950 shadow-2xl"
      >
        <div className="border-b border-zinc-900 px-6 py-5">
          <h3 id="auto-name-title" className="text-lg font-semibold text-zinc-100">Auto-name servers</h3>
          <p className="mt-1 text-xs leading-5 text-zinc-500">
            Renames {scope} to their location. Free and Premium servers are numbered separately within each country.
          </p>
          <div className="mt-3 flex flex-wrap gap-2 text-[11px]">
            <span className="rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-0.5 font-semibold text-amber-300">{changes.length} to rename</span>
            {unchanged > 0 ? <span className="rounded-full border border-zinc-800 px-2.5 py-0.5 text-zinc-400">{unchanged} already named</span> : null}
            {skipped.length > 0 ? (
              <span
                className="rounded-full border border-rose-500/30 bg-rose-500/10 px-2.5 py-0.5 text-rose-300"
                title={skipped.map((item) => `${item.name} — ${item.reason ? "mismatched Premium location" : "unknown location"}`).join("\n")}
              >
                {skipped.length} skipped
              </span>
            ) : null}
          </div>
        </div>

        <div className="min-h-0 flex-1 overflow-y-auto px-6 py-4">
          {changes.length === 0 ? (
            <p className="py-8 text-center text-sm text-zinc-500">No names to change.</p>
          ) : (
            <ul className="space-y-1.5">
              {changes.map((item) => (
                <li key={item.id} className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,1fr)] items-center gap-3 rounded-xl border border-zinc-900 bg-zinc-900/40 px-3 py-2 text-sm">
                  <span className="truncate text-zinc-500 line-through decoration-zinc-700" title={item.oldName}>{item.oldName}</span>
                  <span className="text-zinc-600">→</span>
                  <span className="truncate font-medium text-zinc-100" title={item.newName}>{item.newName}</span>
                </li>
              ))}
            </ul>
          )}
          {skipped.some((item) => !item.reason) ? (
            <p className="mt-4 text-[11px] leading-5 text-zinc-500">
              Set a country on servers with an unknown location to include them.
            </p>
          ) : null}
          {skipped.some((item) => item.reason === "premium-location-mismatch") ? (
            <p className="mt-4 text-[11px] leading-5 text-zinc-500">
              Re-save servers with a mismatched Premium location to sync their country before renaming.
            </p>
          ) : null}
        </div>

        <div className="flex justify-end gap-3 border-t border-zinc-900 px-6 py-4">
          <button
            type="button"
            onClick={onClose}
            disabled={busy}
            className="rounded-2xl border border-zinc-800 px-5 py-2.5 text-sm text-zinc-300 transition hover:bg-zinc-900 disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            onClick={() => void onConfirm()}
            disabled={busy || changes.length === 0}
            className="rounded-2xl bg-amber-400 px-5 py-2.5 text-sm font-semibold text-amber-950 transition hover:bg-amber-300 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {busy ? "Renaming..." : `Rename ${changes.length} server${changes.length === 1 ? "" : "s"}`}
          </button>
        </div>
      </div>
    </div>
  );
}

function CountrySelector(props: {
  country: string;
  name: string;
  set: (key: keyof FormState, value: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [isOpen, setIsOpen] = useState(false);
  const listId = useId();

  // Resolve effective country code:
  // 1. Try props.country normalized (if valid and not "XX" or "GLOBAL")
  // 2. Fall back to extracting country code from props.name (which may start with a flag emoji or country name)
  const effectiveCode = useMemo(() => {
    const fromCountry = normalizeLocationCode(props.country);
    if (fromCountry && fromCountry !== "XX" && fromCountry !== "GLOBAL") {
      return fromCountry;
    }
    const fromName = normalizeLocationCode(props.name);
    if (fromName && fromName !== "XX" && fromName !== "GLOBAL") {
      return fromName;
    }
    return "";
  }, [props.country, props.name]);

  const selectedCountry = useMemo(
    () => (effectiveCode ? COUNTRIES.find((country) => country.code === effectiveCode) : undefined),
    [effectiveCode],
  );

  // Auto-sync props.country if effectiveCode was detected from name and country was missing/XX/raw
  useEffect(() => {
    if (effectiveCode && props.country !== effectiveCode) {
      if (!props.country || props.country === "XX" || !/^[A-Z]{2}$/.test(props.country)) {
        props.set("country", effectiveCode);
      }
    }
  }, [effectiveCode, props.country, props.set]);

  const normalizedQuery = query.trim().toLowerCase();
  const filteredCountries = useMemo(
    () =>
      normalizedQuery
        ? COUNTRIES.filter(
            (country) =>
              country.name.toLowerCase().includes(normalizedQuery) ||
              country.code.toLowerCase().includes(normalizedQuery),
          )
        : COUNTRIES,
    [normalizedQuery],
  );

  const chooseCountry = (country: (typeof COUNTRIES)[number]) => {
    props.set("country", country.code);
    const cleanName = stripLeadingCountryFlag(props.name).trim();
    props.set("name", cleanName ? `${country.flag} ${cleanName}` : `${country.flag} ${country.name}`);
    setQuery("");
    setIsOpen(false);
  };

  return (
    <div className="relative">
      <span className="mb-1 block text-xs text-zinc-500">Country (adds flag to name)</span>
      <input
        type="text"
        value={
          isOpen
            ? query
            : selectedCountry
              ? `${selectedCountry.flag} ${selectedCountry.name}`
              : (props.country && props.country !== "XX" && props.country !== "GLOBAL" ? props.country : "")
        }
        onFocus={() => {
          setIsOpen(true);
          setQuery("");
        }}
        onChange={(e) => {
          setQuery(e.target.value);
          setIsOpen(true);
        }}
        onBlur={() => setIsOpen(false)}
        placeholder="Search countries..."
        role="combobox"
        aria-expanded={isOpen}
        aria-controls={listId}
        aria-autocomplete="list"
        className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500"
      />
      {isOpen ? (
        <div
          id={listId}
          role="listbox"
          className="absolute z-30 mt-2 max-h-64 w-full overflow-y-auto rounded-2xl border border-zinc-800 bg-zinc-950 p-1 shadow-2xl shadow-black/40"
        >
          {filteredCountries.length > 0 ? (
            filteredCountries.map((country) => {
              const isChosen = country.code === (selectedCountry?.code || props.country);
              return (
                <button
                  key={country.code}
                  type="button"
                  role="option"
                  aria-selected={isChosen}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => chooseCountry(country)}
                  className={`flex w-full items-center justify-between gap-3 rounded-xl px-3 py-2.5 text-left text-sm transition ${
                    isChosen
                      ? "bg-cyan-400/12 text-cyan-100"
                      : "text-zinc-200 hover:bg-white/6"
                  }`}
                >
                  <span className="min-w-0 truncate">
                    <span className="mr-2">{country.flag}</span>
                    {country.name}
                  </span>
                  <span className="font-mono text-xs text-zinc-500">{country.code}</span>
                </button>
              );
            })
          ) : (
            <div className="px-3 py-4 text-sm text-zinc-500">No countries found</div>
          )}
        </div>
      ) : null}
    </div>
  );
}

function TextArea(props: {
  label: string;
  value: string;
  onChange: (value: string) => void;
  rows?: number;
  placeholder?: string;
  readOnly?: boolean;
}) {
  const { label, value, onChange, rows = 6, placeholder, readOnly } = props;

  return (
    <label className="block">
      <span className="mb-1 block text-xs text-zinc-500">{label}</span>
      <textarea
        value={value}
        onChange={(e) => onChange(e.target.value)}
        rows={rows}
        placeholder={placeholder}
        readOnly={readOnly}
        className={`w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500 resize-none font-mono ${readOnly ? "opacity-90" : ""}`}
      />
    </label>
  );
}

export function AdminDashboard() {
  const router = useRouter();
  const [tab, setTab] = useState<TabId>("v2ray");
  const [form, setForm] = useState<FormState>(BLANK);
  const [variant, setVariant] = useState("vless");
  const [sshMode, setSshMode] = useState<SshMode>("direct");
  const [sshResolverMode, setSshResolverMode] = useState<SshResolverMode>("udp");
  const [openVpnMode, setOpenVpnMode] = useState<OpenVpnMode>("udp");
  const [openVpnInputMode, setOpenVpnInputMode] = useState<OpenVpnInputMode>("paste");
  const [ovpnFiles, setOvpnFiles] = useState<OvpnFile[]>([]);
  const [ovpnBulkUsername, setOvpnBulkUsername] = useState("");
  const [ovpnBulkPassword, setOvpnBulkPassword] = useState("");
  const [ovpnDragging, setOvpnDragging] = useState(false);
  const ovpnFileInputRef = useRef<HTMLInputElement>(null);
  const [wgInputMode, setWgInputMode] = useState<WireGuardInputMode>("form");
  const [wgFiles, setWgFiles] = useState<WgConfigFile[]>([]);
  const [wgDragging, setWgDragging] = useState(false);
  const wgFileInputRef = useRef<HTMLInputElement>(null);
  const [wgPastedText, setWgPastedText] = useState("");
  const [wgPreviewMode, setWgPreviewMode] = useState<"json" | "conf">("json");
  const [customProto, setCustomProto] = useState("custom:tcp");
  const [showWarpAdvanced, setShowWarpAdvanced] = useState(false);
  const [bulk, setBulk] = useState("");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [hasPendingReorder, setHasPendingReorder] = useState(false);
  const [servers, setServers] = useState<ServerRecord[]>([]);
  const loadGeneration = useRef(0);
  const [premiumNamingServers, setPremiumNamingServers] = useState<IdentifiedNamingServer[]>([]);
  const [stats, setStats] = useState({ total: 0, enabled: 0, locations: 0, totalLocations: 0 });
  const [userAnalytics, setUserAnalytics] = useState<{
    platforms: Record<string, {
      platform: string;
      total: number;
      active24h: number;
      active7d: number;
      active30d: number;
      versions: Record<string, number>;
    }>;
    totalAll: number;
    active24hAll: number;
    updatedAt: string;
  } | null>(null);
  const [pendingServerId, setPendingServerId] = useState<string | null>(null);
  const [editingServerId, setEditingServerId] = useState<string | null>(null);
  const [serversPage, setServersPage] = useState(0);
  const [selectedServerIds, setSelectedServerIds] = useState<Set<string>>(new Set());
  const [adminCategories, setAdminCategories] = useState<Record<string, string>>({});
  const [categoryFilter, setCategoryFilter] = useState("all");
  const [premiumOnly, setPremiumOnly] = useState(false);
  const [showPremium, setShowPremium] = useState(false);
  const [categoryDraft, setCategoryDraft] = useState("");
  const [selectedOnly, setSelectedOnly] = useState(false);
  const lastSelectionRef = useRef<string | null>(null);
  const [bulkCredUsername, setBulkCredUsername] = useState("");
  const [bulkCredPassword, setBulkCredPassword] = useState("");
  const [bulkCredPsk, setBulkCredPsk] = useState("");
  const [bulkExtraAuthText, setBulkExtraAuthText] = useState("");
  const [bulkExtraAuthBusy, setBulkExtraAuthBusy] = useState(false);
  const [bulkNoticeText, setBulkNoticeText] = useState("");
  const [bulkNoticeBusy, setBulkNoticeBusy] = useState(false);
  const [showBulkV2ray, setShowBulkV2ray] = useState(false);
  const [bulkV2rayHost, setBulkV2rayHost] = useState("");
  const [bulkV2rayPort, setBulkV2rayPort] = useState("");
  const [bulkV2rayUuid, setBulkV2rayUuid] = useState("");
  const [bulkV2raySni, setBulkV2raySni] = useState("");
  const [bulkV2rayPath, setBulkV2rayPath] = useState("");
  const [bulkV2rayNetwork, setBulkV2rayNetwork] = useState("");
  const [bulkV2rayMux, setBulkV2rayMux] = useState<"keep" | "enable" | "disable">("keep");
  const [bulkV2rayBusy, setBulkV2rayBusy] = useState(false);
  const [dbStatus, setDbStatus] = useState<{
    neon: { configured: boolean; healthy: boolean; serverCount: number | null; error: string | null };
    supabase: { configured: boolean; healthy: boolean; serverCount: number | null; error: string | null };
  } | null>(null);
  const [syncingDb, setSyncingDb] = useState(false);
  const [syncModalOpen, setSyncModalOpen] = useState(false);
  const [bulkReplaceOpen, setBulkReplaceOpen] = useState(false);
  const [autoName, setAutoNameState] = useState(false);
  const [renamePreview, setRenamePreview] = useState<{ ids: string[] | null; plan: ServerRenamePreview } | null>(null);
  const [renameBusy, setRenameBusy] = useState(false);
  const [dnsttDefaults, setDnsttDefaults] = useState<{ dns: string; querySize: string; mtu: string }>({
    dns: "8.8.8.8:53",
    querySize: "1232",
    mtu: "1232",
  });

  useEffect(() => {
    const raw = localStorage.getItem("astro_admin_dnstt_defaults_v1");
    if (!raw) return;
    try {
      const parsed = JSON.parse(raw) as Partial<{ dns: string; querySize: string; mtu: string }>;
      const dns = parsed.dns?.trim();
      const querySize = parsed.querySize?.trim();
      const mtu = parsed.mtu?.trim();
      if (dns) setDnsttDefaults((cur) => ({ ...cur, dns }));
      if (querySize) setDnsttDefaults((cur) => ({ ...cur, querySize }));
      if (mtu) setDnsttDefaults((cur) => ({ ...cur, mtu }));
    } catch {
      // ignore bad localStorage
    }
  }, []);

  useEffect(() => {
    localStorage.setItem("astro_admin_dnstt_defaults_v1", JSON.stringify(dnsttDefaults));
  }, [dnsttDefaults]);

  useEffect(() => {
    if (localStorage.getItem("astro_admin_auto_name_v1") === "1") setAutoNameState(true);
  }, []);

  const setAutoName = useCallback((value: boolean) => {
    setAutoNameState(value);
    localStorage.setItem("astro_admin_auto_name_v1", value ? "1" : "0");
  }, []);

  // Auto naming only applies to new servers, never while editing one.
  const autoNameActive = autoName && !editingServerId;

  const api = useCallback(async <T,>(path: string, init?: RequestInit): Promise<T> => {
    const res = await fetch(path, {
      ...init,
      headers: { "Content-Type": "application/json", ...(init?.headers ?? {}) },
    });
    if (!res.ok) {
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(data.error ?? `HTTP ${res.status}`);
    }
    return res.json() as Promise<T>;
  }, []);

  const openAutoNamePreview = async (ids: string[] | null) => {
    setRenameBusy(true);
    setMsg(null);
    try {
      const plan = await api<ServerRenamePreview>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({ action: "auto-name", preview: true, ...(ids ? { ids } : {}) }),
      });
      setRenamePreview({ ids, plan });
    } catch (error) {
      const reason = error instanceof Error ? `: ${error.message}` : "";
      setMsg({ ok: false, text: `Could not preview names${reason}. Click Auto-name again to retry.` });
    } finally {
      setRenameBusy(false);
    }
  };

  const load = useCallback(async (refreshAnalytics = true) => {
    const generation = ++loadGeneration.current;
    setBusy(true);
    void api<{ servers: IdentifiedNamingServer[] }>("/api/admin/premium?serversOnly=1")
      .then(data => { if (generation === loadGeneration.current) setPremiumNamingServers(data.servers); })
      .catch(() => { if (generation === loadGeneration.current) setPremiumNamingServers([]); });
    // Secondary data loads in parallel and never blocks the server list.
    if (refreshAnalytics) {
      void api<{ categories: Record<string, string> }>("/api/admin/categories")
        .then(data => { if (generation === loadGeneration.current) setAdminCategories(data.categories); }).catch(() => {});
      void api<any>("/api/admin/users?summary=1")
        .then((uData) => { if (generation === loadGeneration.current) setUserAnalytics(uData); })
        .catch(() => {});
      void api<any>("/api/admin/db-sync")
        .then((dbData) => {
          if (generation === loadGeneration.current && dbData?.status) setDbStatus(dbData.status);
        })
        .catch(() => {});
    }
    try {
      const data = await api<{ servers: ServerRecord[] }>("/api/admin/servers");
      if (generation !== loadGeneration.current) return;
      setServers(data.servers);
      setSelectedServerIds(current => new Set([...current].filter(id => data.servers.some(server => server.id === id))));
      setServersPage((p) => Math.min(p, Math.max(0, Math.ceil(data.servers.length / PAGE_SIZE) - 1)));
      const enabledServers = data.servers.filter((server) => server.isEnabled);
      const enabledLocations = new Set(
        enabledServers
          .map((s) => normalizeLocationCode(s.country))
          .filter((code) => code && code !== "UNKNOWN")
      ).size;
      const totalLocations = new Set(
        data.servers
          .map((s) => normalizeLocationCode(s.country))
          .filter((code) => code && code !== "UNKNOWN")
      ).size;
      setStats({
        total: data.servers.length,
        enabled: enabledServers.length,
        locations: enabledLocations,
        totalLocations,
      });

    } catch (error) {
      if (generation === loadGeneration.current) setMsg({ ok: false, text: error instanceof Error ? error.message : "Load failed" });
    } finally {
      if (generation === loadGeneration.current) setBusy(false);
    }
  }, [api]);

  useEffect(() => {
    void load();
    const generation = loadGeneration;
    return () => { ++generation.current; };
  }, [load]);
  const handleSyncDatabases = useCallback(async () => {
    setSyncingDb(true);
    try {
      const res = await api<{
        ok: boolean;
        source: string;
        target: string;
        synced: { servers: number; routingRules: number; settings: number };
      }>("/api/admin/db-sync", {
        method: "POST",
      });
      setMsg({
        ok: true,
        text: `Databases synced (${res.synced?.servers ?? 0} servers copied from ${res.source} to ${res.target})`,
      });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Sync failed" });
    } finally {
      setSyncingDb(false);
    }
  }, [api, load]);


  const handleOvpnFiles = useCallback(async (files: File[]) => {
    const loaded = await Promise.all(
      files.map(async (file): Promise<OvpnFile> => {
        const content = await file.text();
        const name = file.name.replace(/\.ovpn$/i, "");
        return {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          name: name || file.name,
          content,
          selected: true,
          username: "",
          password: "",
        };
      }),
    );
    setOvpnFiles((prev) => {
      const existingContents = new Set(prev.map((f) => f.content));
      const fresh = loaded.filter((f) => !existingContents.has(f.content));
      return [...prev, ...fresh];
    });
  }, []);

  const handleWgFiles = useCallback(async (files: File[]) => {
    const selectedCountry = COUNTRIES.find((c) => c.code === form.country);
    const countryFlag = selectedCountry ? selectedCountry.flag : "";
    const loaded = await Promise.all(
      files.map(async (file, idx): Promise<WgConfigFile> => {
        const content = await file.text();
        let baseName = file.name.replace(/\.conf$/i, "");
        if (files.length === 1 && form.name.trim()) {
          baseName = stripLeadingCountryFlag(form.name).trim();
        } else if (form.name.trim() && files.length > 1) {
          baseName = `${stripLeadingCountryFlag(form.name).trim()} ${idx + 1}`;
        }
        const fileNameWithFlag = countryFlag
          ? `${countryFlag} ${stripLeadingCountryFlag(baseName).trim()}`
          : baseName;
        const parsed = parseWireGuardConf(content);
        return {
          id: `${Date.now()}-${Math.random().toString(36).slice(2)}`,
          name: fileNameWithFlag || file.name,
          content,
          selected: true,
          parsed,
        };
      }),
    );
    setWgFiles((prev) => {
      const existingContents = new Set(prev.map((f) => f.content));
      const fresh = loaded.filter((f) => !existingContents.has(f.content));
      return [...prev, ...fresh];
    });
  }, [form.country, form.name]);

  const reset = useCallback((keepFields?: boolean) => {
    if (keepFields) {
      setForm((prev) => ({
        ...BLANK,
        name: prev.name,
        country: prev.country,
        host: prev.host,
        port: prev.port,
        httpUsername: prev.httpUsername,
        httpPassword: prev.httpPassword,
        sshUser: prev.sshUser,
        sshPassword: prev.sshPassword,
        openVpnUsername: prev.openVpnUsername,
        openVpnPassword: prev.openVpnPassword,
        wgLocalAddress: prev.wgLocalAddress,
        wgPrivateKey: prev.wgPrivateKey,
        wgPeerPublicKey: prev.wgPeerPublicKey,
        wgPresharedKey: prev.wgPresharedKey,
        wgAllowedIps: prev.wgAllowedIps,
        wgReserved: prev.wgReserved,
        wgMtu: prev.wgMtu,
        wgDns: prev.wgDns,
        wgConf: prev.wgConf,
      }));
    } else {
      setForm(BLANK);
      setVariant("vless");
      setSshMode("direct");
      setSshResolverMode("udp");
      setOpenVpnMode("udp");
      setOvpnFiles([]);
      setWgFiles([]);
      setWgPastedText("");
      setCustomProto("custom:tcp");
    }
    setEditingServerId(null);
  }, []);

  const selectSshMode = useCallback(
    (next: SshMode) => {
      setSshMode(next);
      if (next === "dnstt") {
        setForm((current) => ({
          ...current,
          sshResolver: dnsttDefaults.dns,
          dnsttMtu: dnsttDefaults.mtu,
          dnsttQuerySize: dnsttDefaults.querySize,
        }));
      }
    },
    [dnsttDefaults],
  );

  const protocol = useMemo(() => {
    if (tab === "warp") return "warp";
    if (tab === "custom") return customProto.trim().toLowerCase();
    if (tab === "ssh") return `ssh:${sshMode}`;
    if (tab === "openvpn") return `openvpn:${openVpnMode}`;
    if (tab === "wireguard") return "wireguard:profile";
    if (tab === "http") return "http";
    if (tab === "l2tp") return "l2tp";
    return `${tab}:${variant}`;
  }, [customProto, openVpnMode, sshMode, tab, variant]);

  const [protocolFilter, setProtocolFilter] = useState<string>("all");
  const [serverSearch, setServerSearch] = useState("");
  const [showBulkPasteAuth, setShowBulkPasteAuth] = useState(false);
  const [bulkPasteText, setBulkPasteText] = useState("");

  const addL2tpAuthItem = useCallback(() => {
    setForm((prev) => ({
      ...prev,
      l2tpAuths: [
        ...prev.l2tpAuths,
        {
          id: `auth-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          username: "",
          password: "",
          psk: "",
        },
      ],
    }));
  }, []);

  const updateL2tpAuthItem = useCallback(
    (id: string, field: "username" | "password" | "psk", value: string) => {
      setForm((prev) => ({
        ...prev,
        l2tpAuths: prev.l2tpAuths.map((item) =>
          item.id === id ? { ...item, [field]: value } : item
        ),
      }));
    },
    []
  );

  const removeL2tpAuthItem = useCallback((id: string) => {
    setForm((prev) => ({
      ...prev,
      l2tpAuths: prev.l2tpAuths.filter((item) => item.id !== id),
    }));
  }, []);

  const handleBulkPasteAuth = useCallback(() => {
    if (!bulkPasteText.trim()) return;
    const lines = bulkPasteText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const newItems: L2tpAuthItem[] = [];

    for (const line of lines) {
      let parts: string[] = [];
      if (line.includes(":")) parts = line.split(":");
      else if (line.includes(",")) parts = line.split(",");
      else parts = line.split(/\s+/);

      const u = parts[0]?.trim();
      const p = parts[1]?.trim();
      const k = parts[2]?.trim() || "";

      if (u && p) {
        newItems.push({
          id: `auth-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
          username: u,
          password: p,
          psk: k,
        });
      }
    }

    if (newItems.length > 0) {
      setForm((prev) => ({
        ...prev,
        l2tpAuths: [...prev.l2tpAuths, ...newItems],
      }));
      setBulkPasteText("");
      setShowBulkPasteAuth(false);
    }
  }, [bulkPasteText]);



  const protocolFilterTabs = useMemo(() => {
    let l2tp = 0;
    let v2ray = 0;
    let openvpn = 0;
    let wireguard = 0;
    let warp = 0;
    let ssh = 0;
    let http = 0;

    for (const s of servers) {
      if (!showPremium && s.isPremium) continue;
      const p = s.protocol.toLowerCase();
      if (p.startsWith("l2tp")) l2tp++;
      else if (
        p.startsWith("v2ray") ||
        p.startsWith("vless") ||
        p.startsWith("vmess") ||
        p.startsWith("trojan") ||
        p.startsWith("ss:") ||
        p.startsWith("hysteria") ||
        p.startsWith("shadowsocks")
      ) {
        v2ray++;
      } else if (p.startsWith("openvpn")) openvpn++;
      else if (p === "warp" || p.startsWith("warp")) warp++;
      else if (p.startsWith("wireguard") || p === "wg") wireguard++;
      else if (p.startsWith("ssh")) ssh++;
      else if (p === "http") http++;
    }

    return [
      { id: "all", label: "All", count: servers.filter(server => showPremium || !server.isPremium).length },
      { id: "l2tp", label: "L2TP", count: l2tp },
      { id: "v2ray", label: "V2Ray", count: v2ray },
      { id: "openvpn", label: "OpenVPN", count: openvpn },
      { id: "wireguard", label: "WireGuard", count: wireguard },
      { id: "warp", label: "WARP", count: warp },
      { id: "ssh", label: "SSH", count: ssh },
      { id: "http", label: "HTTP", count: http },
    ];
  }, [servers, showPremium]);

  const filteredServers = useMemo(() => {
    const query = serverSearch.trim().toLowerCase();
    const scoped = servers.filter(server =>
      (showPremium || !server.isPremium) &&
      (!premiumOnly || server.isPremium) &&
      (!selectedOnly || selectedServerIds.has(server.id)) &&
      (categoryFilter === "all" || (adminCategories[server.id] || "") === categoryFilter));
    const searched = query
      ? scoped.filter((s) =>
          [s.name, s.country, s.host, s.protocol, s.notice]
            .some((value) => typeof value === "string" && value.toLowerCase().includes(query)),
        )
      : scoped;
    if (protocolFilter === "all") return searched;
    return searched.filter((s) => {
      const p = s.protocol.toLowerCase();
      if (protocolFilter === "l2tp") return p.startsWith("l2tp");
      if (protocolFilter === "v2ray") {
        return (
          p.startsWith("v2ray") ||
          p.startsWith("vless") ||
          p.startsWith("vmess") ||
          p.startsWith("trojan") ||
          p.startsWith("ss:") ||
          p.startsWith("hysteria") ||
          p.startsWith("shadowsocks")
        );
      }
      if (protocolFilter === "openvpn") return p.startsWith("openvpn");
      if (protocolFilter === "wireguard") return p.startsWith("wireguard") || p === "wg";
      if (protocolFilter === "warp") return p === "warp" || p.startsWith("warp");
      if (protocolFilter === "ssh") return p.startsWith("ssh");
      if (protocolFilter === "http") return p === "http";
      return true;
    });
  }, [servers, protocolFilter, serverSearch, adminCategories, categoryFilter, selectedOnly, selectedServerIds, premiumOnly, showPremium]);

  const PAGE_SIZE = 15;
  const totalFilteredPages = Math.max(1, Math.ceil(filteredServers.length / PAGE_SIZE));
  const currentServersPage = Math.min(serversPage, totalFilteredPages - 1);
  const displayedServers = useMemo(
    () => filteredServers.slice(currentServersPage * PAGE_SIZE, (currentServersPage + 1) * PAGE_SIZE),
    [filteredServers, currentServersPage],
  );

  const filteredCredentialServers = useMemo(
    () => filteredServers.filter((server) => protocolSupportsCredentials(server.protocol)),
    [filteredServers],
  );

  const filteredLocationsCount = useMemo(
    () =>
      new Set(
        filteredServers
          .map((s) => normalizeLocationCode(s.country))
          .filter((code) => code && code !== "UNKNOWN")
      ).size,
    [filteredServers],
  );

  const selectedFilteredCredentialCount = useMemo(
    () => filteredCredentialServers.filter((server) => selectedServerIds.has(server.id)).length,
    [filteredCredentialServers, selectedServerIds],
  );

  const selectedL2tpServerIds = useMemo(
    () =>
      filteredServers
        .filter((server) => server.protocol.toLowerCase().startsWith("l2tp") && selectedServerIds.has(server.id))
        .map((server) => server.id),
    [filteredServers, selectedServerIds],
  );

  const toggleServerSelection = useCallback((id: string, checked: boolean, range = false) => {
    setSelectedServerIds((current) => {
      const next = new Set(current);
      const start = filteredServers.findIndex(server => server.id === lastSelectionRef.current);
      const end = filteredServers.findIndex(server => server.id === id);
      const ids = range && start >= 0 && end >= 0
        ? filteredServers.slice(Math.min(start, end), Math.max(start, end) + 1).map(server => server.id) : [id];
      for (const selected of ids) { if (checked) next.add(selected); else next.delete(selected); }
      return next;
    });
    lastSelectionRef.current = id;
  }, [filteredServers]);

  const selectedServersList = useMemo(
    () => servers.filter((server) => selectedServerIds.has(server.id)),
    [servers, selectedServerIds],
  );

  const selectedFilteredCount = useMemo(
    () => filteredServers.filter((server) => selectedServerIds.has(server.id)).length,
    [filteredServers, selectedServerIds],
  );

  const selectedFreeCount = useMemo(
    () => filteredServers.filter((server) => selectedServerIds.has(server.id) && !server.isPremium).length,
    [filteredServers, selectedServerIds],
  );

  const toggleAllFilteredServers = useCallback((checked: boolean) => {
    setSelectedServerIds((current) => {
      const next = new Set(current);
      for (const server of filteredServers) {
        if (checked) next.add(server.id);
        else next.delete(server.id);
      }
      return next;
    });
  }, [filteredServers]);

  const toggleAllFilteredCredentialServers = useCallback((checked: boolean) => {
    setSelectedServerIds((current) => {
      const next = new Set(current);
      for (const server of filteredCredentialServers) {
        if (checked) next.add(server.id);
        else next.delete(server.id);
      }
      return next;
    });
  }, [filteredCredentialServers]);

  const bulkToggleSelectedEnabled = useCallback(async (enable: boolean) => {
    const ids = filteredServers
      .filter((server) => selectedServerIds.has(server.id))
      .map((server) => server.id);
    if (ids.length === 0) {
      setMsg({ ok: false, text: "Select at least one server" });
      return;
    }

    setBusy(true);
    setMsg(null);
    try {
      const res = await api<{ changed: number }>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({
          action: enable ? "enable-selected" : "disable-selected",
          ids,
        }),
      });
      setMsg({
        ok: true,
        text: `${enable ? "Enabled" : "Disabled"} ${res.changed} servers`,
      });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Failed to update servers" });
    } finally {
      setBusy(false);
    }
  }, [api, filteredServers, load, selectedServerIds]);

  const bulkMakePremium = useCallback(async () => {
    const ids = filteredServers
      .filter(server => selectedServerIds.has(server.id) && !server.isPremium)
      .map(server => server.id);
    if (ids.length === 0) return;
    if (!window.confirm(`Make ${ids.length} selected server${ids.length === 1 ? "" : "s"} Premium? They will no longer be available to Free users.`)) return;

    setBusy(true);
    setMsg(null);
    try {
      const result = await api<{ updated: number }>('/api/admin/servers', {
        method: 'PATCH',
        body: JSON.stringify({ action: 'set-premium', ids, isPremium: true }),
      });
      setSelectedServerIds(current => {
        const next = new Set(current);
        for (const id of ids) next.delete(id);
        return next;
      });
      setMsg({ ok: true, text: `Made ${result.updated} server${result.updated === 1 ? "" : "s"} Premium` });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Failed to make servers Premium" });
    } finally {
      setBusy(false);
    }
  }, [api, filteredServers, load, selectedServerIds]);

  const bulkDeleteSelected = useCallback(async () => {
    const ids = filteredServers
      .filter((server) => selectedServerIds.has(server.id))
      .map((server) => server.id);
    if (ids.length === 0) {
      setMsg({ ok: false, text: "Select at least one server" });
      return;
    }

    if (!window.confirm(`Delete ${ids.length} selected server${ids.length === 1 ? "" : "s"}? This cannot be undone.`)) {
      return;
    }

    setBusy(true);
    setMsg(null);
    try {
      const res = await api<{ deleted: number }>("/api/admin/servers", {
        method: "DELETE",
        body: JSON.stringify({ ids }),
      });
      setSelectedServerIds((current) => {
        const next = new Set(current);
        for (const id of ids) {
          next.delete(id);
        }
        return next;
      });
      setMsg({
        ok: true,
        text: `Deleted ${res.deleted} servers`,
      });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Failed to delete servers" });
    } finally {
      setBusy(false);
    }
  }, [api, filteredServers, load, selectedServerIds]);

  const bulkAddExtraAuths = useCallback(
    async (mode: "append" | "replace") => {
      const lines = bulkExtraAuthText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      const auths: Array<{ username: string; password: string; psk?: string }> = [];
      for (const line of lines) {
        let parts: string[] = [];
        if (line.includes(":")) parts = line.split(":");
        else if (line.includes(",")) parts = line.split(",");
        else parts = line.split(/\s+/);

        const u = parts[0]?.trim();
        const p = parts[1]?.trim();
        const k = parts[2]?.trim();
        if (u && p) {
          auths.push({
            username: u,
            password: p,
            ...(k ? { psk: k } : {}),
          });
        }
      }

      if (auths.length === 0) {
        setMsg({ ok: false, text: "Enter at least one account in username:password format" });
        return;
      }
      if (selectedL2tpServerIds.length === 0) {
        setMsg({ ok: false, text: "Select at least one L2TP server" });
        return;
      }
      setBulkExtraAuthBusy(true);
      setMsg(null);
      try {
        const res = await api<{ ok: boolean; updated: number }>("/api/admin/servers", {
          method: "PATCH",
          body: JSON.stringify({
            action: "bulk-add-extra-auths",
            ids: selectedL2tpServerIds,
            auths,
            mode,
          }),
        });
        setMsg({
          ok: true,
          text: `${mode === "replace" ? "Replaced" : "Added"} ${auths.length} account${auths.length === 1 ? "" : "s"} on ${res.updated} L2TP server${res.updated === 1 ? "" : "s"}`,
        });
        setBulkExtraAuthText("");
        await load();
      } catch (err) {
        setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed to update accounts" });
      } finally {
        setBulkExtraAuthBusy(false);
      }
    },
    [api, bulkExtraAuthText, load, selectedL2tpServerIds],
  );

  const bulkSetNotice = useCallback(async (clear = false) => {
    if (selectedServerIds.size === 0) return;
    setBulkNoticeBusy(true);
    try {
      const res = await api<{ ok: boolean; updated: number }>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({
          action: "bulk-set-notice",
          ids: Array.from(selectedServerIds),
          notice: clear ? "" : bulkNoticeText,
        }),
      });
      setMsg({ ok: true, text: clear ? `Cleared notice for ${res.updated} server(s)` : `Set notice for ${res.updated} server(s)` });
      if (clear) setBulkNoticeText("");
      await load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Failed to set notice" });
    } finally {
      setBulkNoticeBusy(false);
    }
  }, [api, bulkNoticeText, load, selectedServerIds]);

  const bulkUpdateV2ray = useCallback(async () => {
    if (selectedServerIds.size === 0) return;
    setBulkV2rayBusy(true);
    try {
      const res = await api<{ ok: boolean; updated: number; warnings?: string[] }>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({
          action: "bulk-edit-v2ray",
          ids: Array.from(selectedServerIds),
          v2ray: {
            host: bulkV2rayHost.trim() || undefined,
            port: bulkV2rayPort ? Number(bulkV2rayPort) : undefined,
            uuid: bulkV2rayUuid.trim() || undefined,
            sni: bulkV2raySni.trim() || undefined,
            path: bulkV2rayPath.trim() || undefined,
            network: bulkV2rayNetwork.trim() || undefined,
            mux: bulkV2rayMux === "enable" ? true : bulkV2rayMux === "disable" ? false : undefined,
          },
        }),
      });
      setMsg({ ok: true, text: `Successfully updated ${res.updated} V2Ray server(s)` });
      setShowBulkV2ray(false);
      await load();
    } catch (e) {
      setMsg({ ok: false, text: e instanceof Error ? e.message : "Failed to update V2Ray servers" });
    } finally {
      setBulkV2rayBusy(false);
    }
  }, [api, bulkV2rayHost, bulkV2rayMux, bulkV2rayNetwork, bulkV2rayPath, bulkV2rayPort, bulkV2raySni, bulkV2rayUuid, load, selectedServerIds]);

  const bulkClearExtraAuths = useCallback(async () => {
    if (selectedL2tpServerIds.length === 0) {
      setMsg({ ok: false, text: "Select at least one L2TP server" });
      return;
    }
    setBulkExtraAuthBusy(true);
    setMsg(null);
    try {
      const res = await api<{ ok: boolean; updated: number }>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({
          action: "bulk-clear-extra-auths",
          ids: selectedL2tpServerIds,
        }),
      });
      setMsg({
        ok: true,
        text: `Cleared extra accounts on ${res.updated} L2TP server${res.updated === 1 ? "" : "s"}`,
      });
      await load();
    } catch (err) {
      setMsg({ ok: false, text: err instanceof Error ? err.message : "Failed to clear accounts" });
    } finally {
      setBulkExtraAuthBusy(false);
    }
  }, [api, load, selectedL2tpServerIds]);

  const effectiveRawConfig = useMemo(() => {
    if (tab === "ssh") {
      return sshMode === "direct"
        ? buildSshDirectConfig(form)
        : buildSshDnsttProfile(form, sshResolverMode);
    }
    if (tab === "wireguard") {
      return buildWireGuardProfile(form);
    }
    if (tab === "warp") {
      return buildWarpProfile(form);
    }
    if (tab === "openvpn") {
      return buildOpenVpnProfile(form, openVpnMode);
    }
    if (tab === "http") {
      return buildHttpProfile(form);
    }
    if (tab === "l2tp") {
      return buildL2tpProfile(form);
    }
    return form.rawConfig.trim();
  }, [form, openVpnMode, sshMode, sshResolverMode, tab]);

  // Deferred so the big JSON preview doesn't block keystrokes
  const deferredEffectiveRawConfig = useDeferredValue(effectiveRawConfig);

  const previewWgConf = useMemo(() => {
    return form.wgConf.trim() || generateWireGuardConfFromForm(form);
  }, [form]);

  const parsedImportProfiles = useMemo(
    () => (tab === "v2ray" || tab === "custom" ? splitImportedProfiles(effectiveRawConfig) : []),
    [effectiveRawConfig, tab],
  );

  const payloadHost = useMemo(() => {
    if (tab === "ssh" && sshMode === "dnstt") return form.sshDomain.trim();
    return form.host.trim();
  }, [form.host, form.sshDomain, sshMode, tab]);

  const payloadPort = useMemo(() => {
    if (tab === "ssh" && sshMode === "dnstt") return parseNumber(form.sshTunnelPort) ?? 2222;
    return parseNumber(form.port);
  }, [form.port, form.sshTunnelPort, sshMode, tab]);

  const supportTone = useMemo(() => {
    if (tab === "v2ray") {
      return "Paste one share link or multiple share links at once. Names, protocol, host, and port are auto-detected per profile.";
    }
    if (tab === "ssh" && sshMode === "direct") return "Direct SSH can be serialized into sing-box outbound JSON.";
    if (tab === "ssh" && sshMode === "dnstt") return "DNSTT-SSH outbound is stored as-is and executed by the desktop runtime.";
    if (tab === "custom") return "Use this for raw sing-box JSON, xray JSON, or custom URIs. Multiple entries are split when possible.";
    if (tab === "http") return "Standard HTTP proxy outbound for sing-box/xray.";
    return "This profile is stored cleanly in admin, but the current desktop runtime path is not enabled yet.";
  }, [sshMode, tab]);

  /**
   * Preview of the names auto naming will produce, one entry per server that
   * will be created. Countries are resolved the same way `submit` does; the
   * API recomputes the numbers against the live list, so this is a preview only.
   */
  const autoNamePreview = useMemo(() => {
    const empty = { items: [] as { country: string; name: string | null }[], names: [] as string[], hint: "", note: undefined as string | undefined };
    if (!autoNameActive || tab === "bulk") return empty;

    const formCode = form.country.trim() && form.country !== "XX" ? normalizeLocationCode(form.country) : "GLOBAL";
    const fixed = formCode !== "GLOBAL" ? formCode : null;

    let countries: string[] = [];
    let hint = "Pick a country to generate the name";
    if (tab === "wireguard" && wgInputMode === "file") {
      countries = wgFiles.filter((file) => file.selected).map((file) => fixed ?? firstKnownLocation(file.name));
      hint = "Add .conf files to preview the names";
    } else if (tab === "openvpn" && openVpnInputMode === "file") {
      countries = ovpnFiles.filter((file) => file.selected).map((file) => fixed ?? firstKnownLocation(file.name));
      hint = "Add .ovpn files to preview the names";
    } else if (tab === "v2ray" || tab === "custom") {
      if (parsedImportProfiles.length > 1) {
        countries = parsedImportProfiles.map((entry, index) => buildImportedPayload(entry, protocol, form, index).country);
      } else if (effectiveRawConfig.trim()) {
        const detected = detectProfileMetadata(effectiveRawConfig.trim(), protocol);
        countries = [fixed ?? firstKnownLocation(detected.name, detected.country)];
        hint = "Location not detected — pick a country to auto-name";
      } else {
        if (fixed) countries = [fixed];
        hint = "Paste a config or pick a country — the location is detected automatically";
      }
    } else if (fixed) {
      countries = [fixed];
    }

    const namer = createAutoNamer(namingServersForTier(servers, premiumNamingServers, form.isPremium));
    const items = countries.map((country) => ({ country, name: namer.next(country) }));
    const names = items.flatMap((item) => (item.name ? [item.name] : []));
    const unresolved = items.length - names.length;
    const note = unresolved > 0 && names.length > 0
      ? `${unresolved} item${unresolved !== 1 ? "s have" : " has"} no detectable location and will keep ${unresolved !== 1 ? "their" : "its"} original name — pick a country to name them all`
      : unresolved > 1
        ? "No location detected — pick a country to auto-name these servers"
        : undefined;
    return { items, names, hint, note };
  }, [autoNameActive, effectiveRawConfig, form, openVpnInputMode, ovpnFiles, parsedImportProfiles, premiumNamingServers, protocol, servers, tab, wgFiles, wgInputMode]);

  const canSubmit = useMemo(() => {
    if (tab === "bulk") return bulk.trim().length > 0;
    if (tab === "v2ray" || tab === "custom") return effectiveRawConfig.trim().length > 0;
    if (tab === "openvpn" && openVpnInputMode === "file") {
      return ovpnFiles.some((file) => file.selected);
    }
    if (autoNameActive) {
      // The name is generated from the location, so a known country is required.
      if (!autoNamePreview.names[0]) return false;
    } else if (!form.name.trim() || !form.country.trim()) {
      return false;
    }
    if (tab === "ssh" && sshMode === "direct") {
      return Boolean(form.host.trim() && form.port.trim() && form.sshUser.trim() && (form.sshPassword.trim() || form.sshPrivateKey.trim()));
    }
    if (tab === "ssh" && sshMode === "dnstt") {
      return Boolean(form.host.trim() && form.sshUser.trim() && form.sshDomain.trim() && form.sshPublicKey.trim() && form.sshResolver.trim());
    }
    if (tab === "wireguard") {
      if (wgInputMode === "file") {
        return wgFiles.some((f) => f.selected && f.parsed != null);
      }
      return Boolean(form.host.trim() && form.port.trim() && form.wgLocalAddress.trim() && form.wgPrivateKey.trim() && form.wgPeerPublicKey.trim());
    }
    if (tab === "warp") {
      return Boolean(form.host.trim() && form.port.trim());
    }
    if (tab === "openvpn") {
      const detectedRemote = parseOvpnRemote(form.rawConfig);
      return Boolean((autoNameActive || form.name.trim()) && form.rawConfig.trim() && (form.host.trim() || detectedRemote));
    }
    if (tab === "http") {
      return Boolean(form.host.trim() && form.port.trim());
    }
    if (tab === "l2tp") {
      return Boolean(form.host.trim() && form.l2tpUsername.trim() && form.l2tpPassword.trim() && form.l2tpPsk.trim());
    }
    return effectiveRawConfig.trim().length > 0;
  }, [autoNameActive, autoNamePreview, bulk, effectiveRawConfig, form, openVpnInputMode, ovpnFiles, sshMode, tab, wgFiles, wgInputMode]);

  const submit = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    try {
      // ── WireGuard file-upload bulk submit ────────────────────────────────
      if (tab === "wireguard" && wgInputMode === "file") {
        const selectedFiles = wgFiles.filter((file) => file.selected);
        if (selectedFiles.length === 0) {
          throw new Error("Select at least one WireGuard .conf file");
        }
        const selectedCountry = COUNTRIES.find((c) => c.code === form.country);

        const payloads = selectedFiles.map((file) => {
          const parsed = file.parsed ?? parseWireGuardConf(file.content);
          if (!parsed) {
            throw new Error(`Could not parse WireGuard configuration in ${file.name}`);
          }
          const rawConfig = JSON.stringify(parsed, null, 2);
          let chosenName = (selectedFiles.length === 1 && form.name.trim() && !autoNameActive)
            ? form.name.trim()
            : (file.name.trim() || `WireGuard ${parsed.endpoint.host}`);

          const rawDetectedCountry = normalizeLocationCode(form.country);
          const countryCode = (selectedCountry?.code && selectedCountry.code !== "XX" && selectedCountry.code !== "GLOBAL")
            ? selectedCountry.code
            : (rawDetectedCountry && rawDetectedCountry !== "XX" && rawDetectedCountry !== "GLOBAL")
              ? rawDetectedCountry
              : normalizeLocationCode(chosenName) || normalizeLocationCode(file.name) || "GLOBAL";

          const effectiveFlag = (selectedCountry ? selectedCountry.flag : "")
            || (countryCode !== "GLOBAL" && countryCode !== "XX" ? flagFromCountryCode(countryCode) : "");
          if (effectiveFlag && !chosenName.startsWith(effectiveFlag)) {
            chosenName = `${effectiveFlag} ${stripLeadingCountryFlag(chosenName).trim()}`;
          }

          const safeName = chosenName.trim();
          return {
            name: safeName.length >= 2 ? safeName : `${safeName} Profile`,
            protocol: "wireguard:profile",
            country: countryCode,
            rawConfig,
            isEnabled: true,
            isPremium: form.isPremium,
            options: { mux: false, fragment: false, sniffing: false, allowInsecure: false, extra: {} },
            host: parsed.endpoint.host,
            port: parsed.endpoint.port,
          };
        });
        const result = await api<ServerImportResult>("/api/admin/servers", {
          method: "POST",
          body: JSON.stringify({ servers: payloads, ...(autoNameActive ? { autoName: true } : {}) }),
        });
        setMsg(describeServerImport(result, "WireGuard profile", autoNameActive));
        setWgFiles([]);
        await load(false);
        return;
      }
      // ── End WireGuard file-upload ────────────────────────────────────────

      // ── OpenVPN file-upload bulk submit ──────────────────────────────────
      if (tab === "openvpn" && openVpnInputMode === "file") {
        const selectedFiles = ovpnFiles.filter((file) => file.selected);
        if (selectedFiles.length === 0) {
          throw new Error("Select at least one OpenVPN file");
        }
        const selectedCountry = COUNTRIES.find((c) => c.code === form.country);

        const payloads = selectedFiles.map((file) => {
          const detected = parseOvpnRemote(file.content);
          const transport = detected?.transport ?? openVpnMode;
          const username = file.username || ovpnBulkUsername;
          const password = file.password || ovpnBulkPassword;
          const rawConfig = JSON.stringify({
            type: "openvpn-profile",
            transport,
            remote: {
              host: detected?.host ?? "embedded-config",
              port: detected?.port ?? 1194,
            },
            credentials: { username, password },
            profile: file.content,
          });
          let chosenName = (selectedFiles.length === 1 && form.name.trim() && !autoNameActive)
            ? form.name.trim()
            : (file.name.trim() || `OpenVPN ${detected?.host ?? "Config"}`);

          const rawDetectedCountry = normalizeLocationCode(form.country);
          const countryCode = (selectedCountry?.code && selectedCountry.code !== "XX" && selectedCountry.code !== "GLOBAL")
            ? selectedCountry.code
            : (rawDetectedCountry && rawDetectedCountry !== "XX" && rawDetectedCountry !== "GLOBAL")
              ? rawDetectedCountry
              : normalizeLocationCode(chosenName) || normalizeLocationCode(file.name) || "GLOBAL";

          const effectiveFlag = (selectedCountry ? selectedCountry.flag : "")
            || (countryCode !== "GLOBAL" && countryCode !== "XX" ? flagFromCountryCode(countryCode) : "");
          if (effectiveFlag && !chosenName.startsWith(effectiveFlag)) {
            chosenName = `${effectiveFlag} ${stripLeadingCountryFlag(chosenName).trim()}`;
          }

          const safeName = chosenName.trim();
          return {
            name: safeName.length >= 2 ? safeName : `${safeName} Config`,
            protocol: `openvpn:${transport}`,
            country: countryCode,
            rawConfig,
            isEnabled: true,
            isPremium: form.isPremium,
            options: { mux: false, fragment: false, sniffing: false, allowInsecure: false, extra: {} },
            host: detected?.host ?? "embedded-config",
            port: detected?.port ?? 1194,
          };
        });
        const result = await api<ServerImportResult>("/api/admin/servers", {
          method: "POST",
          body: JSON.stringify({ servers: payloads, ...(autoNameActive ? { autoName: true } : {}) }),
        });
        setMsg(describeServerImport(result, "OpenVPN profile", autoNameActive));
        setOvpnFiles([]);
        await load(false);
        return;
      }
      // ── End OpenVPN file-upload ──────────────────────────────────────────

      const importableProfiles =
        tab === "v2ray" || tab === "custom" ? splitImportedProfiles(effectiveRawConfig) : [];

      if (!editingServerId && importableProfiles.length > 1) {
        const payloads = importableProfiles.map((entry, index) =>
          buildImportedPayload(entry, protocol, form, index),
        );
        const result = await api<ServerImportResult>("/api/admin/servers", {
          method: "POST",
          body: JSON.stringify({ servers: payloads, ...(autoNameActive ? { autoName: true } : {}) }),
        });
        setMsg(describeServerImport(result, "profile", autoNameActive));
        reset(false);
        await load(false);
        return;
      }

      const detected = detectProfileMetadata(effectiveRawConfig.trim(), protocol);
      const selectedCountry = COUNTRIES.find((c) => c.code === form.country);
      // When auto naming, the preview already resolved the location; the API
      // assigns the final number against the live list.
      const autoItem = autoNameActive ? autoNamePreview.items[0] : undefined;
      let finalName = autoItem?.name || (autoNameActive ? "" : form.name.trim()) || detected.name || form.name.trim();

      const rawDetectedCountry = normalizeLocationCode(form.country);
      const countryCode = autoItem?.name ? autoItem.country : (selectedCountry?.code && selectedCountry.code !== "XX" && selectedCountry.code !== "GLOBAL")
        ? selectedCountry.code
        : (rawDetectedCountry && rawDetectedCountry !== "XX" && rawDetectedCountry !== "GLOBAL")
          ? rawDetectedCountry
          : normalizeLocationCode(finalName) || normalizeLocationCode(detected.country) || "GLOBAL";

      const effectiveFlag = (selectedCountry ? selectedCountry.flag : "")
        || (countryCode !== "GLOBAL" && countryCode !== "XX" ? flagFromCountryCode(countryCode) : "");
      if (effectiveFlag && !finalName.startsWith(effectiveFlag)) {
        finalName = `${effectiveFlag} ${stripLeadingCountryFlag(finalName).trim()}`;
      }

      const payload: Record<string, unknown> = {
        name: finalName,
        protocol: detected.protocol,
        country: countryCode,
        rawConfig: effectiveRawConfig.trim(),
        isEnabled: true,
        isPremium: form.isPremium,
        options: {
          mux: form.mux,
          fragment: form.fragment,
          sniffing: form.sniffing,
          allowInsecure: form.allowInsecure,
          extra: {
            ...parseExtra(form.extraJson),
            ...(form.notice.trim() ? { notice: form.notice.trim() } : {}),
            ...(tab === "warp"
              ? {
                  jc: parseNumber(form.warpJc) ?? 4,
                  jmin: parseNumber(form.warpJmin) ?? 40,
                  jmax: parseNumber(form.warpJmax) ?? 70,
                  ...(form.warpI1.trim() ? { i1: form.warpI1.trim() } : {}),
                }
              : {}),
          },
        },
      };

      if (payloadHost || detected.host) payload.host = payloadHost || detected.host;
      if (payloadPort || detected.port) payload.port = payloadPort ?? detected.port;
      if (autoItem?.name) payload.autoName = true;

      if (editingServerId) {
        await api(`/api/admin/servers/${editingServerId}`, { method: "PATCH", body: JSON.stringify(payload) });
        setMsg({ ok: true, text: `Server updated successfully` });
        reset(false);
      } else {
        const result = await api<{ name?: string; warning?: string }>("/api/admin/servers", { method: "POST", body: JSON.stringify(payload) });
        setMsg({ ok: !result.warning, text: result.warning ?? `${result.name ?? String(payload.name)} saved successfully` });
        reset(true);
      }
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Failed" });
    } finally {
      setBusy(false);
    }
  }, [api, autoNameActive, autoNamePreview, editingServerId, effectiveRawConfig, form, load, openVpnInputMode, openVpnMode, ovpnBulkPassword, ovpnBulkUsername, ovpnFiles, payloadHost, payloadPort, protocol, tab, reset]);

  const submitBulk = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    try {
      let mapped: Array<Record<string, unknown>> = [];
      let parsedAsJson = false;

      try {
        const items = JSON.parse(bulk) as Array<{
          name?: unknown;
          protocol?: unknown;
          variant?: unknown;
          country?: unknown;
          rawConfig?: unknown;
          config?: unknown;
          host?: unknown;
          port?: unknown;
          isPremium?: unknown;
          options?: {
            mux?: unknown;
            fragment?: unknown;
            sniffing?: unknown;
            allowInsecure?: unknown;
            extra?: unknown;
          };
          mux?: unknown;
          fragment?: unknown;
          sniffing?: unknown;
          allowInsecure?: unknown;
          extra?: unknown;
        }>;
        parsedAsJson = true;
        if (!Array.isArray(items) || items.length === 0) {
          throw new Error("Must be a non-empty array");
        }

        mapped = items.map((item, index) => {
          if (item.isPremium !== undefined && typeof item.isPremium !== "boolean") {
            throw new Error(`Server ${index + 1}: isPremium must be true or false`);
          }
          const rawConfig = String(item.rawConfig ?? item.config ?? "").trim();
          const detected = detectProfileMetadata(
            rawConfig,
            String(item.protocol ?? `custom:${item.variant ?? "tcp"}`),
          );

          const rawItemCountry = String(item.country ?? "").trim();
          const resolvedCountry = (rawItemCountry && rawItemCountry !== "XX" && rawItemCountry !== "GLOBAL")
            ? rawItemCountry
            : (detected.country && detected.country !== "XX" && detected.country !== "GLOBAL")
              ? detected.country
              : String(item.name ?? "");
          const countryCode = normalizeLocationCode(resolvedCountry);

          return {
            name: String(item.name ?? "").trim() || detected.name || `Imported profile #${index + 1}`,
            protocol: String(item.protocol ?? detected.protocol ?? `custom:${item.variant ?? "tcp"}`).toLowerCase(),
            country: countryCode,
            rawConfig: detected.rawConfig,
            isEnabled: true,
            isPremium: item.isPremium ?? false,
            options: {
              mux: Boolean(item.options?.mux ?? item.mux),
              fragment: Boolean(item.options?.fragment ?? item.fragment),
              sniffing: Boolean(item.options?.sniffing ?? item.sniffing ?? true),
              allowInsecure: Boolean(item.options?.allowInsecure ?? item.allowInsecure),
              extra: (item.options?.extra ?? item.extra) ?? {},
            },
            ...(item.host || detected.host ? { host: item.host ?? detected.host } : {}),
            ...(item.port || detected.port ? { port: Number(item.port ?? detected.port) } : {}),
          };
        });
      } catch (error) {
        if (parsedAsJson) throw error;
        const profiles = splitImportedProfiles(bulk);
        if (profiles.length === 0) {
          throw new Error("Paste a JSON array or one share link per line");
        }
        mapped = profiles.map((entry, index) =>
          buildImportedPayload(entry, "custom:tcp", form, index),
        );
      }

      const result = await api<ServerImportResult>("/api/admin/servers", {
        method: "POST",
        body: JSON.stringify({ servers: mapped, ...(autoName ? { autoName: true } : {}) }),
      });
      setMsg(describeServerImport(result, "server", autoName));
      setBulk("");
      await load(false);
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Bulk import failed" });
    } finally {
      setBusy(false);
    }
  }, [api, autoName, bulk, form, load]);

  const toggle = useCallback(async (id: string, isEnabled: boolean) => {
    setPendingServerId(id);
    try {
      await api(`/api/admin/servers/${id}`, {
        method: "PATCH",
        body: JSON.stringify({ isEnabled }),
      });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Toggle failed" });
    } finally {
      setPendingServerId(null);
    }
  }, [api, load]);

  const remove = useCallback(async (id: string) => {
    setPendingServerId(id);
    try {
      await api(`/api/admin/servers/${id}`, { method: "DELETE" });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Delete failed" });
    } finally {
      setPendingServerId(null);
    }
  }, [api, load]);

  const duplicateServer = useCallback(async (id: string) => {
    setPendingServerId(id);
    try {
      const data = await api<{ server: ServerRecord; rawConfig: string }>(`/api/admin/servers/${id}`);
      const s = data.server;
      const baseName = (s.name || "Server").trim();
      const copySuffix = " (Copy)";
      const duplicateName = (baseName.length + copySuffix.length > 70)
        ? `${baseName.slice(0, 70 - copySuffix.length).trim()}${copySuffix}`
        : `${baseName}${copySuffix}`;

      const payload: Record<string, unknown> = {
        name: duplicateName,
        protocol: s.protocol,
        country: s.country || "GLOBAL",
        rawConfig: data.rawConfig,
        isEnabled: s.isEnabled,
        isPremium: s.isPremium,
        options: {
          mux: Boolean(s.options?.mux),
          fragment: Boolean(s.options?.fragment),
          sniffing: s.options?.sniffing ?? false,
          allowInsecure: Boolean(s.options?.allowInsecure),
          extra: s.options?.extra || {},
        },
        ...(s.host ? { host: s.host } : {}),
        ...(s.port ? { port: Number(s.port) } : {}),
      };

      await api("/api/admin/servers", {
        method: "POST",
        body: JSON.stringify(payload),
      });

      setMsg({ ok: true, text: `Duplicated server as "${duplicateName}"` });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Duplicate failed" });
    } finally {
      setPendingServerId(null);
    }
  }, [api, load]);

  const bulkServerAction = useCallback(async (action: "enable-all" | "disable-all" | "delete-all") => {
    if (action === "delete-all" && !window.confirm("Delete every server in the fleet, including Premium servers hidden by the list toggle? This cannot be undone.")) {
      return;
    }

    setBusy(true);
    setMsg(null);
    try {
      if (action === "delete-all") {
        const res = await api<{ deleted: number }>("/api/admin/servers", { method: "DELETE" });
        setSelectedServerIds(new Set());
        setMsg({ ok: true, text: `Deleted ${res.deleted} servers` });
      } else {
        const res = await api<{ changed: number }>("/api/admin/servers", {
          method: "PATCH",
          body: JSON.stringify({ action }),
        });
        setMsg({
          ok: true,
          text: `${action === "enable-all" ? "Enabled" : "Disabled"} ${res.changed} servers`,
        });
      }
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Bulk action failed" });
    } finally {
      setBusy(false);
    }
  }, [api, load]);

  const bulkUpdateCredentials = useCallback(async () => {
    const ids = filteredCredentialServers
      .filter((server) => selectedServerIds.has(server.id))
      .map((server) => server.id);
    if (ids.length === 0) {
      setMsg({ ok: false, text: "Select at least one OpenVPN, HTTP, SSH, or L2TP server" });
      return;
    }
    if (!bulkCredUsername.trim() && !bulkCredPassword.trim() && !bulkCredPsk.trim()) {
      setMsg({ ok: false, text: "Enter a username, password, and/or PSK to apply" });
      return;
    }

    setBusy(true);
    setMsg(null);
    try {
      const res = await api<{ updated: number; warnings?: string[] }>("/api/admin/servers", {
        method: "PATCH",
        body: JSON.stringify({
          action: "update-credentials",
          ids,
          username: bulkCredUsername,
          password: bulkCredPassword,
          psk: bulkCredPsk,
        }),
      });
      const warningText =
        res.warnings && res.warnings.length > 0 ? ` (${res.warnings.length} skipped with warnings)` : "";
      setMsg({
        ok: true,
        text: `Updated credentials on ${res.updated} server${res.updated === 1 ? "" : "s"}${warningText}`,
      });
      setBulkCredUsername("");
      setBulkCredPassword("");
      setBulkCredPsk("");
      setSelectedServerIds(new Set());
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Bulk credential update failed" });
    } finally {
      setBusy(false);
    }
  }, [api, bulkCredPassword, bulkCredUsername, bulkCredPsk, filteredCredentialServers, load, selectedServerIds]);

  const logout = async () => {
    await fetch("/api/admin/auth/logout", { method: "POST" });
    router.refresh();
  };

  const autoSort = useCallback(async () => {
    setBusy(true);
    setMsg(null);
    try {
      const sorted = [...servers].sort((a, b) => {
        const nameA = a.name || "";
        const nameB = b.name || "";
        return nameA.localeCompare(nameB, undefined, { numeric: true, sensitivity: 'base' });
      });
      const orders = sorted.map((s, index) => ({ id: s.id, sort_order: index }));
      await api("/api/admin/servers/reorder", {
        method: "POST",
        body: JSON.stringify(orders),
      });
      setMsg({ ok: true, text: "Auto-sorted successfully" });
      await load();
    } catch (error) {
      setMsg({ ok: false, text: error instanceof Error ? error.message : "Sort failed" });
    } finally {
      setBusy(false);
    }
  }, [api, load, servers]);

  const moveServer = useCallback(async (serverId: string, direction: 'up' | 'down') => {
    const indexInList = servers.findIndex((s) => s.id === serverId);
    if (indexInList === -1) return;
    if (direction === 'up' && indexInList === 0) return;
    if (direction === 'down' && indexInList === servers.length - 1) return;

    const newServers = [...servers];
    const targetIndex = direction === 'up' ? indexInList - 1 : indexInList + 1;
    const temp = newServers[indexInList];
    newServers[indexInList] = newServers[targetIndex];
    newServers[targetIndex] = temp;
    setServers(newServers);
    setHasPendingReorder(true);
  }, [servers]);

  const saveOrder = useCallback(async () => {
    setBusy(true);
    try {
      const orders = servers.map((s, idx) => ({ id: s.id, sort_order: idx }));
      await api("/api/admin/servers/reorder", {
        method: "POST",
        body: JSON.stringify(orders),
      });
      setHasPendingReorder(false);
      await load();
    } catch {
      setMsg({ ok: false, text: "Save Order failed" });
    } finally {
      setBusy(false);
    }
  }, [api, load, servers]);

  const editServer = useCallback(async (id: string) => {
    setPendingServerId(id);
    setMsg(null);
    try {
      const data = await api<{ server: ServerRecord, rawConfig: string }>(`/api/admin/servers/${id}`);
      const s = data.server;
      
      let newTab: TabId = "custom";
      let newVariant = "vless";
      let newCustomProto = "custom:tcp";
      let newSshMode: SshMode = "direct";
      let newOpenVpnMode: OpenVpnMode = "udp";
      
      const proto = s.protocol.toLowerCase();
      const trimmedRaw = (data.rawConfig || "").trim();

      let isSsh =
        proto.startsWith("ssh") ||
        proto.includes("ssh") ||
        trimmedRaw.toLowerCase().startsWith("ssh://");

      if (!isSsh && (proto === "custom" || proto.startsWith("custom:"))) {
        try {
          const parsed = JSON.parse(trimmedRaw);
          if (
            parsed?.type === "ssh" ||
            parsed?.type === "dnstt-ssh" ||
            parsed?.type === "ssh-profile" ||
            parsed?.protocol?.toLowerCase() === "ssh" ||
            (Array.isArray(parsed?.outbounds) && parsed.outbounds.some((o: any) => o?.type === "ssh" || o?.protocol === "ssh"))
          ) {
            isSsh = true;
          }
        } catch {
          if (
            trimmedRaw.toLowerCase().includes("ssh server") ||
            trimmedRaw.toLowerCase().includes("ssh host") ||
            trimmedRaw.toLowerCase().includes("ssh-proxy-payload")
          ) {
            isSsh = true;
          }
        }
      }

      if (proto.startsWith("v2ray:")) {
        newTab = "v2ray";
        newVariant = proto.replace("v2ray:", "");
      } else if (isSsh) {
        newTab = "ssh";
        newSshMode = (proto.includes("dnstt") || trimmedRaw.includes('"dnstt-ssh"') || trimmedRaw.includes('"type": "dnstt-ssh"')) ? "dnstt" : "direct";
      } else if (proto === "warp" || proto.startsWith("warp")) {
        newTab = "warp";
      } else if (proto.startsWith("wireguard") || proto === "wg") {
        newTab = "wireguard";
      } else if (proto.startsWith("openvpn:")) {
        newTab = "openvpn";
        newOpenVpnMode = proto.includes("tcp") ? "tcp" : "udp";
      } else if (proto === "http") {
        newTab = "http";
      } else if (proto === "l2tp") {
        newTab = "l2tp";
      } else {
        newTab = "custom";
        newCustomProto = proto;
      }
      
      setTab(newTab);
      setVariant(newVariant);
      setSshMode(newSshMode);
      setOpenVpnMode(newOpenVpnMode);
      setCustomProto(newCustomProto);
      
      if (newTab !== "v2ray" && newTab !== "openvpn" && newTab !== "http" && newTab !== "ssh" && newTab !== "wireguard" && newTab !== "l2tp" && newTab !== "warp") {
        setTab("custom");
        setCustomProto(proto);
      }

      let httpUsername = "";
      let httpPassword = "";
      let openVpnUsername = "";
      let openVpnPassword = "";
      let l2tpUsername = "";
      let l2tpPassword = "";
      let l2tpPsk = "";
      let l2tpAuths: L2tpAuthItem[] = [];
      let sshUser = "";
      let sshPassword = "";
      let sshPrivateKey = "";
      let sshPrivateKeyPassphrase = "";
      let sshHostKeys = "";
      let sshClientVersion = "";
      let sshResolver = "8.8.8.8:53";
      let dnsttQuerySize = "1232";
      let dnsttMtu = "1232";
      let sshDomain = "";
      let sshPublicKey = "";
      let sshTunnelPort = "2222";
      let sshLocalPort = "1080";
      let sshHost = s.host;
      let sshPort = String(s.port);
      let wgLocalAddress = "10.0.0.2/32";
      let wgPrivateKey = "";
      let wgPeerPublicKey = "";
      let wgPresharedKey = "";
      let wgAllowedIps = "0.0.0.0/0";
      let wgReserved = "";
      let wgMtu = "1408";
      let wgDns = "1.1.1.1, 8.8.8.8";
      let wgConf = "";
      let wgHost = s.host;
      let wgPort = String(s.port);
      let rawConfig = data.rawConfig;

      if (newTab === "ssh") {
        const trimmed = (data.rawConfig || "").trim();

        // 1. Try parsing JSON
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === "object") {
            if (parsed.type === "dnstt-ssh" || parsed.tunnel) {
              newSshMode = "dnstt";
              setSshMode("dnstt");
              if (parsed.ssh && typeof parsed.ssh === "object") {
                sshUser = parsed.ssh.user || parsed.ssh.username || parsed.ssh.user_name || "";
                sshPassword = parsed.ssh.password || parsed.ssh.pass || "";
                if (parsed.ssh.host || parsed.ssh.server) sshHost = String(parsed.ssh.host || parsed.ssh.server);
                if (parsed.ssh.port || parsed.ssh.server_port) sshPort = String(parsed.ssh.port || parsed.ssh.server_port);
              }
              if (parsed.tunnel && typeof parsed.tunnel === "object") {
                if (parsed.tunnel.transport) {
                  setSshResolverMode(parsed.tunnel.transport === "udp" ? "udp" : "doh");
                }
                sshResolver = parsed.tunnel.resolver || sshResolver;
                sshDomain = parsed.tunnel.domain || "";
                sshPublicKey = parsed.tunnel.public_key || parsed.tunnel.publicKey || "";
                if (parsed.tunnel.local_port || parsed.tunnel.localPort) {
                  sshLocalPort = String(parsed.tunnel.local_port || parsed.tunnel.localPort);
                }
                if (parsed.tunnel.tunnel_port || parsed.tunnel.tunnelPort) {
                  sshTunnelPort = String(parsed.tunnel.tunnel_port || parsed.tunnel.tunnelPort);
                }
                if (parsed.tunnel.mtu) dnsttMtu = String(parsed.tunnel.mtu);
                if (parsed.tunnel.query_size || parsed.tunnel.querySize) {
                  dnsttQuerySize = String(parsed.tunnel.query_size || parsed.tunnel.querySize);
                }
              }
            } else {
              newSshMode = "direct";
              setSshMode("direct");
            }

            // Target object can be root or outbounds[0] or nested ssh object
            let target = parsed;
            if (Array.isArray(parsed.outbounds)) {
              const sshOut = parsed.outbounds.find((o: any) => o && (o.type === "ssh" || o.protocol === "ssh"));
              if (sshOut) target = sshOut;
            }

            if (!sshUser) {
              sshUser =
                target.user ||
                target.username ||
                target.user_name ||
                target.sshUser ||
                (target.ssh && (target.ssh.user || target.ssh.username)) ||
                (target.credentials && (target.credentials.user || target.credentials.username)) ||
                (target.auth && (target.auth.user || target.auth.username)) ||
                "";
            }

            if (!sshPassword) {
              sshPassword =
                target.password ||
                target.pass ||
                target.sshPassword ||
                (target.ssh && (target.ssh.password || target.ssh.pass)) ||
                (target.credentials && (target.credentials.password || target.credentials.pass)) ||
                (target.auth && (target.auth.password || target.auth.pass)) ||
                "";
            }

            if (!sshHost || sshHost === "embedded-config") {
              if (target.server || target.host || target.address) {
                sshHost = String(target.server || target.host || target.address);
              }
            }

            if (!sshPort || sshPort === "22") {
              const p = target.server_port || target.port;
              if (p) sshPort = String(p);
            }

            if (!sshPrivateKey) {
              sshPrivateKey = target.private_key || target.privateKey || "";
            }
            if (!sshPrivateKeyPassphrase) {
              sshPrivateKeyPassphrase = target.private_key_passphrase || target.privateKeyPassphrase || "";
            }
            if (!sshHostKeys) {
              if (Array.isArray(target.host_key)) {
                sshHostKeys = target.host_key.join("\n");
              } else if (typeof target.host_key === "string") {
                sshHostKeys = target.host_key;
              } else if (Array.isArray(target.hostKey)) {
                sshHostKeys = target.hostKey.join("\n");
              } else if (typeof target.hostKey === "string") {
                sshHostKeys = target.hostKey;
              }
            }
            if (!sshClientVersion) {
              sshClientVersion = target.client_version || target.clientVersion || "";
            }
            if (!sshDomain && target.domain) sshDomain = String(target.domain);
            if (!sshPublicKey && (target.public_key || target.publicKey)) {
              sshPublicKey = String(target.public_key || target.publicKey);
            }
          }
        } catch {
          // Ignore JSON parse error, proceed to URI or text
        }

        // 2. Try URI format: ssh://user:pass@host:port or ssh://user@host:port
        if (!sshUser || !sshPassword) {
          if (trimmed.toLowerCase().startsWith("ssh://")) {
            newSshMode = "direct";
            setSshMode("direct");
            try {
              const url = new URL(trimmed);
              if (url.username && !sshUser) sshUser = decodeURIComponent(url.username);
              if (url.password && !sshPassword) sshPassword = decodeURIComponent(url.password);
              if (url.hostname && (!sshHost || sshHost === "embedded-config")) sshHost = url.hostname;
              if (url.port && (!sshPort || sshPort === "22")) sshPort = url.port;
            } catch {
              const m = trimmed.match(/^ssh:\/\/([^:@]+)(?::([^@]+))?@([^:#\/?]+)(?::(\d+))?/i);
              if (m) {
                if (m[1] && !sshUser) sshUser = decodeURIComponent(m[1]);
                if (m[2] && !sshPassword) sshPassword = decodeURIComponent(m[2]);
                if (m[3] && (!sshHost || sshHost === "embedded-config")) sshHost = m[3];
                if (m[4] && (!sshPort || sshPort === "22")) sshPort = m[4];
              }
            }
          }
        }

        // 3. Try table block or key-value text lines
        if (!sshUser || !sshPassword) {
          const lines = trimmed.split(/\r?\n/);
          for (const line of lines) {
            const idx = line.search(/[:=\t]/);
            if (idx !== -1) {
              const key = line.slice(0, idx).trim().toLowerCase();
              const val = line.slice(idx + 1).trim().replace(/^[:=\t]+/, "").trim();
              if ((key === "username" || key === "user" || key === "ssh user" || key === "ssh username") && !sshUser) {
                sshUser = val;
              } else if ((key === "password" || key === "pass" || key === "ssh password") && !sshPassword) {
                sshPassword = val;
              } else if ((key === "server" || key === "host" || key === "ssh server" || key === "ssh host") && (!sshHost || sshHost === "embedded-config")) {
                sshHost = val;
              } else if ((key === "port" || key === "ssh port") && (!sshPort || sshPort === "22")) {
                sshPort = val;
              }
            }
          }
        }

        // 4. Try from readStoredCredentials helper
        if (!sshUser || !sshPassword) {
          const stored = readStoredCredentials(trimmed, s.protocol);
          if (stored) {
            if (!sshUser && stored.username) sshUser = stored.username;
            if (!sshPassword && stored.password) sshPassword = stored.password;
          }
        }

        // 5. Try from server options or credentials
        if (!sshUser && (s.options as any)?.user) sshUser = String((s.options as any).user);
        if (!sshUser && (s.options as any)?.username) sshUser = String((s.options as any).username);
        if (!sshUser && s.options?.extra?.user) sshUser = String(s.options.extra.user);
        if (!sshUser && s.options?.extra?.username) sshUser = String(s.options.extra.username);

        if (!sshPassword && (s.options as any)?.password) sshPassword = String((s.options as any).password);
        if (!sshPassword && (s.options as any)?.pass) sshPassword = String((s.options as any).pass);
        if (!sshPassword && s.options?.extra?.password) sshPassword = String(s.options.extra.password);
        if (!sshPassword && s.options?.extra?.pass) sshPassword = String(s.options.extra.pass);
      }

      if (newTab === "http") {
        try {
          const parsed = JSON.parse(data.rawConfig);
          httpUsername = parsed.username || "";
          httpPassword = parsed.password || "";
        } catch {
          // ignore
        }
      }
      
      if (newTab === "l2tp") {
        try {
          const parsed = JSON.parse(data.rawConfig);
          l2tpUsername = parsed.username || "";
          l2tpPassword = parsed.password || "";
          l2tpPsk = parsed.psk || "";
          if (Array.isArray(parsed.auths)) {
            l2tpAuths = parsed.auths.map((item: any, idx: number) => ({
              id: `auth-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
              username: String(item.username || ""),
              password: String(item.password || ""),
              psk: String(item.psk || ""),
            }));
          }
        } catch {
          // ignore
        }
      }

      if (newTab === "openvpn") {
        try {
          const parsed = JSON.parse(data.rawConfig);
          if (parsed?.type === "openvpn-profile") {
            rawConfig = unwrapOpenVpnProfileContent(data.rawConfig);
            openVpnUsername = parsed.credentials?.username || "";
            openVpnPassword = parsed.credentials?.password || "";
          }
        } catch {
          // ignore
        }
      }

      if (newTab === "wireguard") {
        setWgInputMode("form");
        try {
          const parsed = JSON.parse(data.rawConfig);
          if (parsed && typeof parsed === "object") {
            if (parsed.endpoint && typeof parsed.endpoint === "object") {
              if (parsed.endpoint.host) wgHost = String(parsed.endpoint.host);
              if (parsed.endpoint.port) wgPort = String(parsed.endpoint.port);
            } else if (parsed.server) {
              wgHost = String(parsed.server);
              if (parsed.server_port) wgPort = String(parsed.server_port);
            }
            if (Array.isArray(parsed.local_address)) {
              wgLocalAddress = parsed.local_address.join(", ");
            } else if (typeof parsed.local_address === "string") {
              wgLocalAddress = parsed.local_address;
            }
            if (parsed.private_key) wgPrivateKey = String(parsed.private_key);
            if (parsed.peer_public_key) wgPeerPublicKey = String(parsed.peer_public_key);
            if (parsed.pre_shared_key) wgPresharedKey = String(parsed.pre_shared_key);
            if (Array.isArray(parsed.allowed_ips)) {
              wgAllowedIps = parsed.allowed_ips.join(", ");
            } else if (typeof parsed.allowed_ips === "string") {
              wgAllowedIps = parsed.allowed_ips;
            }
            if (Array.isArray(parsed.dns)) {
              wgDns = parsed.dns.join(", ");
            } else if (typeof parsed.dns === "string") {
              wgDns = parsed.dns;
            }
            if (Array.isArray(parsed.reserved)) {
              wgReserved = parsed.reserved.join(", ");
            }
            if (parsed.mtu) wgMtu = String(parsed.mtu);
            if (parsed.conf) wgConf = String(parsed.conf);
          }
        } catch {
          const parsedConf = parseWireGuardConf(data.rawConfig);
          if (parsedConf) {
            wgHost = parsedConf.endpoint.host;
            wgPort = String(parsedConf.endpoint.port);
            wgLocalAddress = parsedConf.local_address.join(", ");
            wgPrivateKey = parsedConf.private_key;
            wgPeerPublicKey = parsedConf.peer_public_key;
            if (parsedConf.pre_shared_key) wgPresharedKey = parsedConf.pre_shared_key;
            if (parsedConf.allowed_ips) wgAllowedIps = parsedConf.allowed_ips.join(", ");
            if (parsedConf.dns) wgDns = parsedConf.dns.join(", ");
            if (parsedConf.reserved) wgReserved = parsedConf.reserved.join(", ");
            if (parsedConf.mtu) wgMtu = String(parsedConf.mtu);
            wgConf = parsedConf.conf || data.rawConfig;
          }
        }
        if (!wgConf) {
          wgConf = generateWireGuardConfFromForm({
            ...BLANK,
            host: wgHost,
            port: wgPort,
            wgLocalAddress,
            wgPrivateKey,
            wgPeerPublicKey,
            wgPresharedKey,
            wgAllowedIps,
            wgReserved,
            wgMtu,
            wgDns,
            wgConf: "",
          });
        }
      }
      
      let warpJc = "4";
      let warpJmin = "40";
      let warpJmax = "70";
      let warpI1 = "";
      if (newTab === "warp") {
        try {
          const parsed = JSON.parse(data.rawConfig);
          if (parsed && typeof parsed === "object") {
            const opts = parsed.options || {};
            if (opts.jc != null) warpJc = String(opts.jc);
            if (opts.jmin != null) warpJmin = String(opts.jmin);
            if (opts.jmax != null) warpJmax = String(opts.jmax);
            if (opts.i1 != null) warpI1 = String(opts.i1);
          }
        } catch {
          // ignore
        }
        if (s.options?.extra) {
          if (s.options.extra.jc != null) warpJc = String(s.options.extra.jc);
          if (s.options.extra.jmin != null) warpJmin = String(s.options.extra.jmin);
          if (s.options.extra.jmax != null) warpJmax = String(s.options.extra.jmax);
          if (s.options.extra.i1 != null) warpI1 = String(s.options.extra.i1);
        }
      }

      setForm({
        ...BLANK,
        name: s.name,
        country: s.country,
        host: newTab === "wireguard" ? wgHost : newTab === "ssh" && sshHost ? sshHost : s.host,
        port: newTab === "wireguard" ? wgPort : newTab === "ssh" && sshPort ? sshPort : String(s.port),
        rawConfig,
        warpJc,
        warpJmin,
        warpJmax,
        warpI1,
        httpUsername,
        httpPassword,
        l2tpUsername,
        l2tpPassword,
        l2tpPsk,
        l2tpAuths,
        openVpnUsername,
        openVpnPassword,
        sshUser,
        sshPassword,
        sshPrivateKey,
        sshPrivateKeyPassphrase,
        sshHostKeys,
        sshClientVersion,
        sshResolver,
        dnsttQuerySize,
        dnsttMtu,
        sshDomain,
        sshPublicKey,
        sshTunnelPort,
        sshLocalPort,
        wgLocalAddress,
        wgPrivateKey,
        wgPeerPublicKey,
        wgPresharedKey,
        wgAllowedIps,
        wgReserved,
        wgMtu,
        wgDns,
        wgConf,
        notice: s.notice || (typeof s.options?.extra?.notice === "string" ? s.options.extra.notice : ""),
        mux: Boolean(s.options?.mux),
        fragment: Boolean(s.options?.fragment),
        sniffing: s.options?.sniffing ?? true,
        allowInsecure: Boolean(s.options?.allowInsecure),
        extraJson: JSON.stringify(s.options?.extra || {}),
      });
      setEditingServerId(id);
      window.scrollTo({ top: 0, behavior: "smooth" });
    } catch (err) {
      console.error("Failed to load server details:", err);
      setMsg({ ok: false, text: "Failed to load server details" });
    } finally {
      setPendingServerId(null);
    }
  }, [api]);

  const set = <K extends keyof FormState>(key: K, value: FormState[K]) =>
    setForm((current) => ({ ...current, [key]: value }));

  return (
    <div className={`${styles.dashboard} flex flex-col md:flex-row min-h-[calc(100vh-6.5rem)] overflow-clip rounded-[1.6rem] border border-white/8 text-zinc-100 shadow-2xl backdrop-blur-xl`}>
      {/* Sidebar */}
      <aside className={`${styles.sidebar} flex flex-col md:sticky md:top-16 md:h-[calc(100vh-4rem)] md:w-72 md:overflow-y-auto flex-shrink-0 border-b md:border-b-0 md:border-r border-white/5`}>
        {/* Protocol nav */}
        <nav aria-label="Control panel sections" className={`${styles.navigation} flex md:flex-col overflow-x-auto md:overflow-y-auto gap-1 md:gap-0 px-2 py-2 md:py-4 scrollbar-none`}>
          {(["protocols", "manage"] as const).map((group) => (
            <div key={group} className="flex md:flex-col gap-1 md:gap-0.5 md:mb-3">
              <p className={`${styles.navigationHeading} hidden md:block px-3 pb-1.5 pt-1 text-[10px] font-semibold uppercase tracking-[0.2em] text-zinc-600`}>
                {group === "protocols" ? "Add server" : "Manage"}
              </p>
              {PROTOCOLS.filter((item) => NAV_META[item.id].group === group).map((item) => {
                const isActive = tab === item.id;
                const meta = NAV_META[item.id];
                const count =
                  item.id === "users"
                    ? userAnalytics?.totalAll
                    : protocolFilterTabs.find((f) => f.id === item.id)?.count;
                return (
                  <button
                    key={item.id}
                    type="button"
                    aria-current={isActive ? "page" : undefined}
                    onClick={() => { setTab(item.id); setMsg(null); }}
                    className={`${styles.navItem} group relative flex items-center gap-2.5 whitespace-nowrap md:w-full rounded-xl px-2.5 py-2 text-left transition-all ${
                      isActive ? `${styles.navItemActive} bg-gradient-to-r from-white/10 to-white/[0.03] ring-1 ring-white/10 shadow-lg shadow-black/20` : "hover:bg-white/5"
                    }`}
                  >
                    {isActive ? <span className="absolute -left-2 top-1/2 hidden h-5 w-1 -translate-y-1/2 rounded-r-full bg-cyan-400 md:block" /> : null}
                    <span className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-lg bg-gradient-to-br ring-1 text-[10px] font-bold ${meta.tone} ${isActive ? "" : "opacity-70 group-hover:opacity-100"}`}>
                      {meta.short}
                    </span>
                    <span className={`flex-1 text-sm font-medium transition ${isActive ? "text-zinc-50" : "text-zinc-400 group-hover:text-zinc-200"}`}>
                      {item.label}
                    </span>
                    {typeof count === "number" && count > 0 ? (
                      <span className={`hidden md:inline rounded-md px-1.5 py-0.5 font-mono text-[10px] ${isActive ? "bg-cyan-400/15 text-cyan-300" : "bg-white/5 text-zinc-500"}`}>
                        {count}
                      </span>
                    ) : null}
                  </button>
                );
              })}
            </div>
          ))}
        </nav>

        {/* Stats + actions */}
        <div className="hidden md:block border-t border-white/5 px-3 py-3 space-y-2">
          {/* Server & Location stats */}
          <div className={`${styles.summaryCard} rounded-xl border border-white/6 bg-white/3 p-3.5 space-y-2.5`}>
            <div>
              <div className="flex items-center justify-between">
                <p className="text-[10px] uppercase tracking-[0.18em] text-zinc-500">Live servers</p>
                <span className="text-xs font-mono text-zinc-400">{stats.enabled}/{stats.total}</span>
              </div>
              <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-zinc-800">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-cyan-500 to-cyan-400 transition-all"
                  style={{ width: stats.total > 0 ? `${(stats.enabled / stats.total) * 100}%` : "0%" }}
                />
              </div>
            </div>
            <div className="pt-2 border-t border-white/5 flex items-center justify-between">
              <span className="text-[10px] uppercase tracking-[0.18em] text-zinc-500 flex items-center gap-1.5">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400" />
                Locations
              </span>
              <span className="text-xs font-mono text-cyan-300 font-medium">
                {stats.locations} active ({stats.totalLocations} total)
              </span>
            </div>
          </div>

          {/* Platform user counts */}
          <div
            onClick={() => { setTab("users"); setMsg(null); }}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setTab("users"); setMsg(null); } }}
            aria-label="View active user telemetry"
            className={`${styles.summaryCard} cursor-pointer rounded-xl border border-white/6 bg-white/3 p-3.5 space-y-2.5 transition hover:border-cyan-500/30 hover:bg-white/5`}
            title="Click to view full Active Users telemetry"
          >
            {/* Windows summary */}
            <div className="space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase tracking-[0.18em] text-zinc-500 flex items-center gap-1.5">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-cyan-400" />
                  Windows Users
                </span>
                <span className="text-xs font-mono font-medium text-cyan-300">
                  {userAnalytics?.platforms?.windows?.total ?? "—"} total
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1 pt-0.5 text-center">
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">24h</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.windows?.active24h ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">7d</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.windows?.active7d ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">30d</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.windows?.active30d ?? "—"}
                  </p>
                </div>
              </div>
            </div>

            {/* Android summary */}
            <div className="pt-2 border-t border-white/5 space-y-1">
              <div className="flex items-center justify-between">
                <span className="text-[10px] uppercase tracking-[0.18em] text-zinc-500 flex items-center gap-1.5">
                  <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400" />
                  Android Users
                </span>
                <span className="text-xs font-mono font-medium text-emerald-400">
                  {userAnalytics?.platforms?.android?.total ?? "—"} total
                </span>
              </div>
              <div className="grid grid-cols-3 gap-1 pt-0.5 text-center">
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">24h</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.android?.active24h ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">7d</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.android?.active7d ?? "—"}
                  </p>
                </div>
                <div className="rounded-lg bg-black/30 p-1 border border-white/4">
                  <p className="text-[8px] uppercase tracking-[0.1em] text-zinc-500">30d</p>
                  <p className="text-xs font-mono font-semibold text-zinc-200">
                    {userAnalytics?.platforms?.android?.active30d ?? "—"}
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* Catalog & Safety Quick Card */}
          <div
            onClick={() => { setTab("safety"); setMsg(null); }}
            role="button"
            tabIndex={0}
            onKeyDown={(event) => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); setTab("safety"); setMsg(null); } }}
            className={`${styles.summaryCard} cursor-pointer rounded-xl border border-white/6 bg-white/3 p-3.5 space-y-1.5 transition hover:border-emerald-500/30 hover:bg-white/5`}
            title="Click to open Catalog & Safety panel"
          >
            <div className="flex items-center justify-between">
              <span className="text-[10px] uppercase tracking-[0.18em] text-zinc-500 flex items-center gap-1.5">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-emerald-400" />
                Catalog & Safety
              </span>
              <span className="text-[10px] font-mono text-emerald-300">Open ↗</span>
            </div>
            <p className="text-[11px] text-zinc-400">V2 publication, client version gates & endpoint duplicates.</p>
          </div>
          {/* Database Engine & Sync */}
          <div className={`${styles.summaryCard} rounded-xl border border-white/6 bg-white/3 p-3.5 space-y-2.5`}>
            <div className="flex items-center justify-between">
              <span className="text-[10px] uppercase tracking-[0.18em] text-zinc-500 flex items-center gap-1.5">
                <span className="inline-block w-1.5 h-1.5 rounded-full bg-violet-400" />
                Databases
              </span>
              <button
                type="button"
                onClick={() => setSyncModalOpen(true)}
                disabled={busy}
                className="text-[10px] uppercase font-mono px-2 py-0.5 rounded bg-violet-500/20 text-violet-300 hover:bg-violet-500/30 border border-violet-500/30 transition disabled:opacity-40"
                title="Open Database Sync & Migration Center"
              >
                Sync DBs
              </button>
            </div>
            <div className="space-y-1.5 text-xs">
              <div className="flex items-center justify-between">
                <span className="text-zinc-400 flex items-center gap-1.5">
                  <span className={`inline-block w-1.5 h-1.5 rounded-full ${
                    !dbStatus?.neon?.configured ? "bg-zinc-600" : dbStatus?.neon?.healthy ? "bg-emerald-400" : "bg-rose-400"
                  }`} />
                  Neon
                </span>
                <span className="font-mono text-[11px] text-zinc-300">
                  {!dbStatus?.neon?.configured ? "Not set" : dbStatus?.neon?.healthy ? `${dbStatus.neon.serverCount ?? 0} servers` : "Quota / Err"}
                </span>
              </div>
              <div className="flex items-center justify-between">
                <span className="text-zinc-400 flex items-center gap-1.5">
                  <span className={`inline-block w-1.5 h-1.5 rounded-full ${
                    !dbStatus?.supabase?.configured ? "bg-zinc-600" : dbStatus?.supabase?.healthy ? "bg-emerald-400" : "bg-rose-400"
                  }`} />
                  Supabase
                </span>
                <span className="font-mono text-[11px] text-zinc-300">
                  {!dbStatus?.supabase?.configured ? "Not set" : dbStatus?.supabase?.healthy ? `${dbStatus.supabase.serverCount ?? 0} servers` : "Error"}
                </span>
              </div>
            </div>
          </div>

          <button
            type="button"
            onClick={logout}
            className="w-full rounded-xl border border-rose-900/40 px-3 py-2 text-xs text-rose-500/80 transition hover:border-rose-700/50 hover:text-rose-400"
          >
            Lock session
          </button>
        </div>
      </aside>

      {/* Main content */}
      <main className="flex-1 min-w-0 max-w-full">
        <div className={`${styles.toolbar} sticky top-16 z-20 border-b border-white/5 px-4 py-4 sm:px-6`}>
          {(() => {
            const current = PROTOCOLS.find((item) => item.id === tab);
            const meta = NAV_META[tab];
            const livePct = stats.total > 0 ? Math.round((stats.enabled / stats.total) * 100) : 0;
            return (
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <span className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-gradient-to-br ring-1 text-xs font-bold ${meta.tone}`}>
                    {meta.short}
                  </span>
                  <div className="min-w-0">
                    <h3 className="truncate text-lg font-semibold tracking-tight text-zinc-50">{current?.label}</h3>
                    <p className="truncate text-xs text-zinc-500">
                      <span className="font-mono text-zinc-400">{current?.badge}</span>
                      <span className="mx-1.5 text-zinc-700">•</span>
                      {current?.support}
                    </p>
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <div className="hidden items-center gap-2 lg:flex">
                    <span className="flex items-center gap-1.5 rounded-lg border border-emerald-500/20 bg-emerald-500/10 px-2.5 py-1.5 text-xs text-emerald-300">
                      <span className="h-1.5 w-1.5 rounded-full bg-emerald-400 shadow shadow-emerald-400/60" />
                      <span className="font-mono font-semibold">{stats.enabled}</span>/<span className="font-mono">{stats.total}</span> live
                      <span className="text-emerald-500/70">({livePct}%)</span>
                    </span>
                    <span className="flex items-center gap-1.5 rounded-lg border border-cyan-500/20 bg-cyan-500/10 px-2.5 py-1.5 text-xs text-cyan-300">
                      <span className="font-mono font-semibold">{stats.locations}</span> locations
                    </span>
                    {typeof userAnalytics?.active24hAll === "number" ? (
                      <span className="flex items-center gap-1.5 rounded-lg border border-fuchsia-500/20 bg-fuchsia-500/10 px-2.5 py-1.5 text-xs text-fuchsia-300">
                        <span className="font-mono font-semibold">{userAnalytics.active24hAll}</span> users 24h
                      </span>
                    ) : null}
                  </div>
                  <span className="mx-1 hidden h-6 w-px bg-white/10 lg:block" />
                  <button
                    type="button"
                    onClick={() => void load()}
                    disabled={busy}
                    className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                    title="Reload servers and stats"
                  >
                    <svg className={`h-3.5 w-3.5 ${busy ? "animate-spin" : ""}`} fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M16.023 9.348h4.992V4.356M2.985 19.644v-4.992h4.992m0 0l3.181 3.183a8.25 8.25 0 0013.803-3.7M4.031 9.865a8.25 8.25 0 0113.803-3.7l3.181 3.182" /></svg>
                    Refresh
                  </button>
                  <button
                    type="button"
                    onClick={() => void autoSort()}
                    disabled={busy}
                    className="flex items-center gap-1.5 rounded-lg border border-white/10 bg-white/5 px-3 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10 hover:text-white disabled:opacity-40"
                    title="Sort servers by country and protocol"
                  >
                    <svg className="h-3.5 w-3.5" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M3 7.5L7.5 3m0 0L12 7.5M7.5 3v13.5m13.5 0L16.5 21m0 0L12 16.5m4.5 4.5V7.5" /></svg>
                    Auto sort
                  </button>
                  <button
                    type="button"
                    onClick={() => setSyncModalOpen(true)}
                    disabled={busy}
                    className="hidden items-center gap-1.5 rounded-lg border border-violet-500/30 bg-violet-500/15 px-3 py-1.5 text-xs font-medium text-violet-200 transition hover:bg-violet-500/25 disabled:opacity-40 sm:flex"
                  >
                    Sync DBs
                  </button>
                  <button type="button" onClick={logout} className="md:hidden rounded-lg border border-rose-900/40 px-3 py-1.5 text-xs text-rose-300">Lock</button>
                </div>
              </div>
            );
          })()}
        </div>

        <div className={`grid gap-4 p-3 sm:p-5 lg:p-5 min-w-0 ${tab === "users" || tab === "routing" || tab === "safety" || tab === "premium" ? "" : "xl:grid-cols-[minmax(0,1.5fr)_360px]"}`}>
          <section className="space-y-4 min-w-0 max-w-full">
            {tab === "routing" ? (
              <RoutingRulesPanel api={api} busy={busy} setBusy={setBusy} setMsg={setMsg} />
            ) : tab === "users" ? (
              <ActiveUsersPanel api={api} setMsg={setMsg} />
            ) : tab === "premium" ? <PremiumPanel catalog={servers} onCatalogChange={() => load(false)} /> : tab === "safety" ? (
              <><JumpJumpPanel /><JumpJumpPanel provider="Lantern" /><AccessPolicyPanel api={api} busy={busy} setBusy={setBusy} setMsg={setMsg} /></>
            ) : tab !== "bulk" ? (
              <div className={`${styles.formPanel} rounded-2xl border p-4`}>
                <div className="grid gap-4 md:grid-cols-2">
                  <ServerNameField label="Server name" value={form.name} onChange={(value) => set("name", value)} placeholder="Germany Premium #1" autoName={autoName} onAutoNameChange={setAutoName} autoNameAvailable={!editingServerId} previewNames={autoNamePreview.names} previewHint={autoNamePreview.hint} previewNote={autoNamePreview.note} />
                  <CountrySelector country={form.country} name={form.name} set={set} />
                </div>
                <div className="mt-4">
                  <Field
                    label="Server Notice / Announcement (Optional)"
                    value={form.notice}
                    onChange={(value) => set("notice", value)}
                    placeholder="e.g. Low ping gaming server (90ms) · requires Wi-Fi"
                  />
                </div>
                <div className="mt-4 flex items-start gap-3 rounded-xl border border-amber-400/25 bg-amber-400/5 p-3.5">
                  <input
                    id="premium-only-toggle"
                    type="checkbox"
                    checked={form.isPremium}
                    onChange={(event) => set("isPremium", event.target.checked)}
                    className="mt-0.5 h-4 w-4 shrink-0 accent-amber-400"
                  />
                  <label htmlFor="premium-only-toggle" className="cursor-pointer select-none">
                    <span className="block text-sm font-semibold text-amber-200">★ Premium server</span>
                    <span className="mt-0.5 block text-xs text-zinc-400">
                      Tick this to lock the server for premium users only — it is hidden from free users.
                    </span>
                  </label>
                </div>

                {(tab === "v2ray" || tab === "custom") ? (
                  <p className="mt-3 text-xs leading-6 text-zinc-500">
                    Leave these blank to auto-detect from the share link. If you paste multiple profiles, the name is generated per entry.
                  </p>
                ) : null}

                {tab === "v2ray" ? (
                  <div className="mt-4 space-y-4">
                    <div className="flex flex-wrap gap-2">
                      {["vless", "vmess", "trojan", "shadowsocks", "hysteria2", "socks"].map((item) => (
                        <ToggleChip key={item} label={item} checked={variant === item} onChange={() => setVariant(item)} />
                      ))}
                    </div>
                    <TextArea
                      label="Paste URI or JSON"
                      value={form.rawConfig}
                      onChange={(value) => set("rawConfig", value)}
                      rows={7}
                      placeholder={variant === "vmess" ? "vmess://...\nvmess://..." : variant === "vless" ? "vless://...\nvless://..." : "Paste one share link per line or a raw JSON profile"}
                    />
                    {parsedImportProfiles.length > 1 ? (
                      <div className="rounded-2xl border border-cyan-400/15 bg-cyan-400/8 px-4 py-3 text-sm text-cyan-100">
                        {parsedImportProfiles.length} share links detected. Saving will create separate servers automatically.
                      </div>
                    ) : null}
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="Optional host override" value={form.host} onChange={(value) => set("host", value)} placeholder="Leave empty to auto-detect" />
                      <Field label="Optional port override" value={form.port} onChange={(value) => set("port", value)} placeholder="443" />
                    </div>
                  </div>
                ) : null}

                {tab === "ssh" ? (
                  <div className="mt-4 space-y-4">
                    <div className="flex flex-wrap gap-2">
                      <ToggleChip label="Direct SSH" checked={sshMode === "direct"} onChange={() => selectSshMode("direct")} />
                      <ToggleChip label="SSH over DNSTT" checked={sshMode === "dnstt"} onChange={() => selectSshMode("dnstt")} />
                    </div>
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="SSH host / IP" value={form.host} onChange={(value) => set("host", value)} placeholder="203.0.113.5" />
                      <Field label="SSH port" value={form.port} onChange={(value) => set("port", value)} placeholder="22" />
                      <Field label="SSH username" value={form.sshUser} onChange={(value) => set("sshUser", value)} placeholder="root" />
                      <Field label="Password" value={form.sshPassword} onChange={(value) => set("sshPassword", value)} placeholder="Optional when using private key" />
                    </div>

                    {sshMode === "direct" ? (
                      <>
                        <TextArea
                          label="Private key"
                          value={form.sshPrivateKey}
                          onChange={(value) => set("sshPrivateKey", value)}
                          rows={6}
                          placeholder="-----BEGIN OPENSSH PRIVATE KEY-----"
                        />
                        <div className="grid gap-4 md:grid-cols-2">
                          <Field
                            label="Private key passphrase"
                            value={form.sshPrivateKeyPassphrase}
                            onChange={(value) => set("sshPrivateKeyPassphrase", value)}
                            placeholder="Optional"
                          />
                          <Field
                            label="Client version"
                            value={form.sshClientVersion}
                            onChange={(value) => set("sshClientVersion", value)}
                            placeholder="SSH-2.0-OpenSSH_9.6"
                          />
                        </div>
                        <TextArea
                          label="Allowed host keys"
                          value={form.sshHostKeys}
                          onChange={(value) => set("sshHostKeys", value)}
                          rows={4}
                          placeholder="One host key per line. Leave empty to accept any host key."
                        />
                      </>
                    ) : (
                      <>
                        <div className="flex flex-wrap gap-2">
                          {(["udp", "dot", "doh"] as SshResolverMode[]).map((item) => (
                            <ToggleChip key={item} label={item.toUpperCase()} checked={sshResolverMode === item} onChange={() => setSshResolverMode(item)} />
                          ))}
                        </div>
                        <div className="rounded-2xl border border-cyan-400/15 bg-cyan-400/5 px-4 py-3">
                          <div className="flex items-center justify-between gap-3">
                            <div>
                              <p className="text-[11px] font-semibold uppercase tracking-[0.22em] text-cyan-300/80">DNSTT defaults</p>
                              <p className="mt-1 text-xs text-zinc-400">Used to prefill new SSH-DNSTT profiles.</p>
                            </div>
                            <button
                              type="button"
                              onClick={() => {
                                setForm((current) => ({
                                  ...current,
                                  sshResolver: dnsttDefaults.dns,
                                  dnsttMtu: dnsttDefaults.mtu,
                                  dnsttQuerySize: dnsttDefaults.querySize,
                                }));
                              }}
                              className="rounded-2xl border border-cyan-400/30 bg-cyan-400/10 px-3 py-2 text-xs font-semibold text-cyan-200 transition hover:border-cyan-400/60"
                            >
                              Apply defaults
                            </button>
                          </div>

                          <div className="mt-4 grid gap-3 md:grid-cols-3">
                            <Field
                              label="Default DNS resolver"
                              value={dnsttDefaults.dns}
                              onChange={(value) => setDnsttDefaults((cur) => ({ ...cur, dns: value }))}
                              placeholder="8.8.8.8:53 or https://..."
                              mono
                            />
                            <Field
                              label="Default MTU"
                              value={dnsttDefaults.mtu}
                              onChange={(value) => setDnsttDefaults((cur) => ({ ...cur, mtu: value }))}
                              placeholder="1232"
                              mono
                            />
                            <Field
                              label="DNS query size"
                              value={dnsttDefaults.querySize}
                              onChange={(value) => setDnsttDefaults((cur) => ({ ...cur, querySize: value }))}
                              placeholder="1232"
                              mono
                            />
                          </div>
                        </div>
                        <div className="grid gap-4 md:grid-cols-2">
                          <Field label="Tunnel domain" value={form.sshDomain} onChange={(value) => set("sshDomain", value)} placeholder="t.example.com" />
                          <Field label="DNSTT public key" value={form.sshPublicKey} onChange={(value) => set("sshPublicKey", value)} placeholder="64 hex chars or full key text" mono />
                          <Field label="DNS resolver target" value={form.sshResolver} onChange={(value) => set("sshResolver", value)} placeholder={sshResolverMode === "doh" ? "https://dns.google/dns-query" : sshResolverMode === "dot" ? "8.8.8.8:853" : "8.8.8.8:53"} mono />
                          <Field label="Remote tunnel port" value={form.sshTunnelPort} onChange={(value) => set("sshTunnelPort", value)} placeholder="2222" />
                          <Field label="Local proxy/listen port" value={form.sshLocalPort} onChange={(value) => set("sshLocalPort", value)} placeholder="1080" />
                          <Field label="DNSTT MTU" value={form.dnsttMtu} onChange={(value) => set("dnsttMtu", value)} placeholder="1232" mono />
                          <Field label="DNS query size" value={form.dnsttQuerySize} onChange={(value) => set("dnsttQuerySize", value)} placeholder="1232" mono />
                        </div>
                        <div className="rounded-2xl border border-amber-500/20 bg-amber-500/10 px-4 py-3 text-sm text-amber-100">
                          DNSTT requires a separate client/runtime. This panel now stores all required metadata, including the tunnel domain, resolver, and server public key.
                        </div>
                      </>
                    )}
                  </div>
                ) : null}

                {tab === "wireguard" ? (
                  <div className="mt-4 space-y-3.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <ToggleChip label="Manual form" checked={wgInputMode === "form"} onChange={() => setWgInputMode("form")} />
                      <ToggleChip label="Upload .conf files" checked={wgInputMode === "file"} onChange={() => setWgInputMode("file")} />
                      <ToggleChip label="Paste .conf text" checked={wgInputMode === "paste"} onChange={() => setWgInputMode("paste")} />
                    </div>

                    {wgInputMode === "file" ? (
                      <div className="space-y-4">
                        <div
                          onDragOver={(e) => { e.preventDefault(); setWgDragging(true); }}
                          onDragLeave={() => setWgDragging(false)}
                          onDrop={(e) => {
                            e.preventDefault();
                            setWgDragging(false);
                            const files = Array.from(e.dataTransfer.files).filter((f) => f.name.toLowerCase().endsWith(".conf"));
                            void handleWgFiles(files);
                          }}
                          onClick={() => wgFileInputRef.current?.click()}
                          className={`cursor-pointer select-none rounded-2xl border-2 border-dashed px-5 py-8 text-center transition ${
                            wgDragging
                              ? "border-cyan-400/80 bg-cyan-400/10"
                              : "border-zinc-700 hover:border-zinc-600 hover:bg-zinc-900/40"
                          }`}
                        >
                          <input
                            ref={wgFileInputRef}
                            type="file"
                            accept=".conf"
                            multiple
                            className="hidden"
                            onChange={(e) => {
                              const files = Array.from(e.target.files ?? []);
                              void handleWgFiles(files);
                              e.target.value = "";
                            }}
                          />
                          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 text-lg">
                            ↑
                          </div>
                          <p className="text-sm font-medium text-zinc-300">Drop .conf files here or click to browse</p>
                          <p className="mt-1 text-xs text-zinc-600">Multiple files supported: filename becomes the server name</p>
                        </div>

                        {wgFiles.length > 0 && (
                          <div className="space-y-3">
                            <div className="flex items-center justify-between gap-3 px-1">
                              <label className="flex cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  className="accent-cyan-400"
                                  checked={wgFiles.every((f) => f.selected)}
                                  onChange={(e) =>
                                    setWgFiles((prev) => prev.map((f) => ({ ...f, selected: e.target.checked })))
                                  }
                                />
                                <span className="text-xs text-zinc-400">
                                  {wgFiles.filter((f) => f.selected).length} of {wgFiles.length} selected
                                </span>
                              </label>
                              <button
                                type="button"
                                onClick={() => setWgFiles([])}
                                className="text-xs text-zinc-600 transition hover:text-rose-400"
                              >
                                Clear all
                              </button>
                            </div>

                            <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
                              {wgFiles.map((file) => (
                                <div
                                  key={file.id}
                                  className="rounded-xl border border-zinc-800 bg-zinc-950/60 p-3 space-y-2"
                                >
                                  <div className="flex items-center gap-2.5">
                                    <input
                                      type="checkbox"
                                      className="accent-cyan-400"
                                      checked={file.selected}
                                      onChange={(e) =>
                                        setWgFiles((prev) =>
                                          prev.map((f) => (f.id === file.id ? { ...f, selected: e.target.checked } : f)),
                                        )
                                      }
                                    />
                                    <input
                                      type="text"
                                      value={file.name}
                                      onChange={(e) =>
                                        setWgFiles((prev) =>
                                          prev.map((f) => (f.id === file.id ? { ...f, name: e.target.value } : f)),
                                        )
                                      }
                                      className="flex-1 rounded-lg border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 outline-none focus:border-cyan-500"
                                    />
                                    <span className="font-mono text-[10px] text-zinc-500">
                                      {file.parsed ? `${file.parsed.endpoint.host}:${file.parsed.endpoint.port}` : "parse error"}
                                    </span>
                                  </div>
                                </div>
                              ))}
                            </div>
                          </div>
                        )}
                      </div>
                    ) : wgInputMode === "paste" ? (
                      <div className="space-y-4">
                        <TextArea
                          label="Paste WireGuard .conf content"
                          value={wgPastedText}
                          onChange={(val) => {
                            setWgPastedText(val);
                            const parsed = parseWireGuardConf(val);
                            if (parsed) {
                              setForm((prev) => ({
                                ...prev,
                                host: parsed.endpoint.host,
                                port: String(parsed.endpoint.port),
                                wgLocalAddress: parsed.local_address.join(", "),
                                wgPrivateKey: parsed.private_key,
                                wgPeerPublicKey: parsed.peer_public_key,
                                wgPresharedKey: parsed.pre_shared_key ?? "",
                                wgAllowedIps: parsed.allowed_ips ? parsed.allowed_ips.join(", ") : "0.0.0.0/0",
                                wgMtu: parsed.mtu ? String(parsed.mtu) : "1408",
                                wgReserved: parsed.reserved ? parsed.reserved.join(", ") : "",
                                wgDns: parsed.dns ? parsed.dns.join(", ") : "1.1.1.1, 8.8.8.8",
                                wgConf: parsed.conf || val,
                              }));
                            }
                          }}
                          rows={8}
                          placeholder={"[Interface]\nPrivateKey = ...\nAddress = 10.0.0.2/32\nDNS = 1.1.1.1\n\n[Peer]\nPublicKey = ...\nEndpoint = 192.0.2.1:51820\nAllowedIPs = 0.0.0.0/0"}
                        />
                        <button
                          type="button"
                          onClick={() => {
                            const parsed = parseWireGuardConf(wgPastedText);
                            if (parsed) {
                              setForm((prev) => ({
                                ...prev,
                                host: parsed.endpoint.host,
                                port: String(parsed.endpoint.port),
                                wgLocalAddress: parsed.local_address.join(", "),
                                wgPrivateKey: parsed.private_key,
                                wgPeerPublicKey: parsed.peer_public_key,
                                wgPresharedKey: parsed.pre_shared_key ?? "",
                                wgAllowedIps: parsed.allowed_ips ? parsed.allowed_ips.join(", ") : "0.0.0.0/0",
                                wgMtu: parsed.mtu ? String(parsed.mtu) : "1408",
                                wgReserved: parsed.reserved ? parsed.reserved.join(", ") : "",
                                wgDns: parsed.dns ? parsed.dns.join(", ") : "1.1.1.1, 8.8.8.8",
                                wgConf: parsed.conf || wgPastedText,
                              }));
                              setWgInputMode("form");
                              setMsg({ ok: true, text: "Configuration parsed into form fields." });
                            } else {
                              setMsg({ ok: false, text: "Could not parse WireGuard configuration. Make sure [Interface] and [Peer] are present." });
                            }
                          }}
                          className="rounded-xl border border-cyan-500/40 bg-cyan-500/10 px-4 py-2 text-xs font-medium text-cyan-300 hover:bg-cyan-500/20 transition"
                        >
                          Populate form from pasted config
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-4">
                        <div className="grid gap-4 md:grid-cols-2">
                          <Field label="Endpoint host" value={form.host} onChange={(value) => set("host", value)} placeholder="162.159.193.10" />
                          <Field label="Endpoint port" value={form.port} onChange={(value) => set("port", value)} placeholder="51820" />
                          <Field label="Local address" value={form.wgLocalAddress} onChange={(value) => set("wgLocalAddress", value)} placeholder="10.0.0.2/32" mono />
                          <Field label="MTU" value={form.wgMtu} onChange={(value) => set("wgMtu", value)} placeholder="1408" />
                        </div>
                        <div className="grid gap-4 md:grid-cols-2">
                          <Field label="DNS servers" value={form.wgDns} onChange={(value) => set("wgDns", value)} placeholder="1.1.1.1, 8.8.8.8" mono />
                          <Field label="Pre-shared key" value={form.wgPresharedKey} onChange={(value) => set("wgPresharedKey", value)} placeholder="Optional" mono />
                        </div>
                        <div className="grid gap-4 md:grid-cols-2">
                          <TextArea label="Private key" value={form.wgPrivateKey} onChange={(value) => set("wgPrivateKey", value)} rows={3} placeholder="Base64 private key" />
                          <TextArea label="Peer public key" value={form.wgPeerPublicKey} onChange={(value) => set("wgPeerPublicKey", value)} rows={3} placeholder="Base64 peer public key" />
                        </div>
                        <div className="grid gap-4 md:grid-cols-2">
                          <TextArea label="Allowed IPs" value={form.wgAllowedIps} onChange={(value) => set("wgAllowedIps", value)} rows={3} placeholder="0.0.0.0/0, ::/0" />
                          <Field label="Reserved bytes" value={form.wgReserved} onChange={(value) => set("wgReserved", value)} placeholder="0,0,0" mono />
                        </div>
                        <div className="rounded-2xl border border-white/6 bg-white/2 p-4 space-y-3">
                          <div className="flex items-center justify-between">
                            <div>
                              <p className="text-xs font-medium text-zinc-300">Raw .conf text</p>
                              <p className="text-[11px] text-zinc-500">Standard WireGuard client configuration</p>
                            </div>
                            <div className="flex items-center gap-2">
                              <button
                                type="button"
                                onClick={() => {
                                  const generated = generateWireGuardConfFromForm(form);
                                  set("wgConf", generated);
                                  setMsg({ ok: true, text: "Synchronized .conf from form fields." });
                                }}
                                className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1 text-xs text-zinc-300 hover:bg-white/10 transition"
                              >
                                Sync from fields
                              </button>
                              <button
                                type="button"
                                onClick={() => {
                                  const textToParse = form.wgConf.trim() || generateWireGuardConfFromForm(form);
                                  const parsed = parseWireGuardConf(textToParse);
                                  if (parsed) {
                                    setForm((prev) => ({
                                      ...prev,
                                      host: parsed.endpoint.host || prev.host,
                                      port: parsed.endpoint.port ? String(parsed.endpoint.port) : prev.port,
                                      wgLocalAddress: parsed.local_address.length > 0 ? parsed.local_address.join(", ") : prev.wgLocalAddress,
                                      wgPrivateKey: parsed.private_key || prev.wgPrivateKey,
                                      wgPeerPublicKey: parsed.peer_public_key || prev.wgPeerPublicKey,
                                      wgPresharedKey: parsed.pre_shared_key ?? prev.wgPresharedKey,
                                      wgAllowedIps: parsed.allowed_ips ? parsed.allowed_ips.join(", ") : prev.wgAllowedIps,
                                      wgMtu: parsed.mtu ? String(parsed.mtu) : prev.wgMtu,
                                      wgReserved: parsed.reserved ? parsed.reserved.join(", ") : prev.wgReserved,
                                      wgDns: parsed.dns ? parsed.dns.join(", ") : prev.wgDns,
                                      wgConf: parsed.conf || textToParse,
                                    }));
                                    setMsg({ ok: true, text: "Form fields updated from .conf text." });
                                  } else {
                                    setMsg({ ok: false, text: "Could not parse .conf text." });
                                  }
                                }}
                                className="rounded-lg border border-cyan-500/30 bg-cyan-500/10 px-2.5 py-1 text-xs text-cyan-300 hover:bg-cyan-500/20 transition"
                              >
                                Parse into fields
                              </button>
                            </div>
                          </div>
                          <TextArea
                            label=""
                            value={form.wgConf || generateWireGuardConfFromForm(form)}
                            onChange={(val) => set("wgConf", val)}
                            rows={6}
                            placeholder={"[Interface]\n..."}
                          />
                        </div>
                      </div>
                    )}
                  </div>
                ) : null}

                {tab === "openvpn" ? (
                  <div className="mt-4 space-y-3.5">
                    {/* Mode + transport toggles */}
                    <div className="flex flex-wrap items-center gap-2">
                      <ToggleChip label="Upload .ovpn files" checked={openVpnInputMode === "file"} onChange={() => { setOpenVpnInputMode("file"); }} />
                      <ToggleChip label="Paste config" checked={openVpnInputMode === "paste"} onChange={() => setOpenVpnInputMode("paste")} />
                      <span className="h-5 w-px bg-zinc-800" />
                      <ToggleChip label="UDP" checked={openVpnMode === "udp"} onChange={() => setOpenVpnMode("udp")} />
                      <ToggleChip label="TCP" checked={openVpnMode === "tcp"} onChange={() => setOpenVpnMode("tcp")} />
                    </div>

                    {openVpnInputMode === "file" ? (
                      <div className="space-y-4">
                        {/* Drop zone */}
                        <div
                          onDragOver={(e) => { e.preventDefault(); setOvpnDragging(true); }}
                          onDragLeave={() => setOvpnDragging(false)}
                          onDrop={(e) => {
                            e.preventDefault();
                            setOvpnDragging(false);
                            const files = Array.from(e.dataTransfer.files).filter((f) => f.name.toLowerCase().endsWith(".ovpn"));
                            void handleOvpnFiles(files);
                          }}
                          onClick={() => ovpnFileInputRef.current?.click()}
                          className={`cursor-pointer select-none rounded-2xl border-2 border-dashed px-5 py-8 text-center transition ${
                            ovpnDragging
                              ? "border-cyan-400/80 bg-cyan-400/10"
                              : "border-zinc-700 hover:border-zinc-600 hover:bg-zinc-900/40"
                          }`}
                        >
                          <input
                            ref={ovpnFileInputRef}
                            type="file"
                            accept=".ovpn"
                            multiple
                            className="hidden"
                            onChange={(e) => {
                              const files = Array.from(e.target.files ?? []);
                              void handleOvpnFiles(files);
                              e.target.value = "";
                            }}
                          />
                          <div className="mx-auto mb-3 flex h-10 w-10 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900 text-zinc-400 text-lg">
                            ↑
                          </div>
                          <p className="text-sm font-medium text-zinc-300">Drop .ovpn files here or click to browse</p>
                          <p className="mt-1 text-xs text-zinc-600">Multiple files supported. Filename becomes the config name</p>
                        </div>

                        {ovpnFiles.length > 0 && (
                          <div className="space-y-3">
                            {/* Select-all header */}
                            <div className="flex items-center justify-between gap-3 px-1">
                              <label className="flex cursor-pointer items-center gap-2">
                                <input
                                  type="checkbox"
                                  className="accent-cyan-400"
                                  checked={ovpnFiles.every((f) => f.selected)}
                                  onChange={(e) =>
                                    setOvpnFiles((prev) => prev.map((f) => ({ ...f, selected: e.target.checked })))
                                  }
                                />
                                <span className="text-xs text-zinc-400">
                                  {ovpnFiles.filter((f) => f.selected).length} of {ovpnFiles.length} selected
                                </span>
                              </label>
                              <button
                                type="button"
                                onClick={() => setOvpnFiles([])}
                                className="text-xs text-zinc-600 transition hover:text-rose-400"
                              >
                                Clear all
                              </button>
                            </div>

                            {/* File rows */}
                            <div className="space-y-2">
                              {ovpnFiles.map((file) => {
                                const detectedR = parseOvpnRemote(file.content);
                                return (
                                  <div
                                    key={file.id}
                                    className={`rounded-2xl border px-4 py-3 transition ${
                                      file.selected
                                        ? "border-cyan-400/30 bg-cyan-400/5"
                                        : "border-zinc-800 bg-zinc-950"
                                    }`}
                                  >
                                    <div className="flex items-center gap-3">
                                      <input
                                        type="checkbox"
                                        className="flex-shrink-0 accent-cyan-400"
                                        checked={file.selected}
                                        onChange={(e) =>
                                          setOvpnFiles((prev) =>
                                            prev.map((f) =>
                                              f.id === file.id ? { ...f, selected: e.target.checked } : f,
                                            ),
                                          )
                                        }
                                      />
                                      <div className="min-w-0 flex-1">
                                        <p className="truncate text-sm font-medium text-zinc-100">{file.name}</p>
                                        {detectedR ? (
                                          <p className="mt-0.5 text-xs text-zinc-600">
                                            {detectedR.host}:{detectedR.port} · {detectedR.transport.toUpperCase()}
                                          </p>
                                        ) : (
                                          <p className="mt-0.5 text-xs text-amber-600/80">No remote directive detected</p>
                                        )}
                                      </div>
                                      <button
                                        type="button"
                                        onClick={() => setOvpnFiles((prev) => prev.filter((f) => f.id !== file.id))}
                                        className="flex-shrink-0 px-1 text-zinc-600 transition hover:text-rose-400"
                                      >
                                        ✕
                                      </button>
                                    </div>
                                  </div>
                                );
                              })}
                            </div>

                            {/* Bulk credentials panel: only shown when >=1 file is selected */}
                            {ovpnFiles.some((f) => f.selected) && (
                              <div className="rounded-2xl border border-cyan-400/20 bg-cyan-400/5 p-5 space-y-4">
                                <div>
                                  <p className="text-xs font-semibold uppercase tracking-[0.2em] text-cyan-300/80">Credentials</p>
                                  <p className="mt-0.5 text-xs text-zinc-500">
                                    Used for the selected uploaded profile{ovpnFiles.filter((f) => f.selected).length === 1 ? "" : "s"} when you click Save profile.
                                  </p>
                                </div>
                                <div className="grid gap-3 md:grid-cols-2">
                                  <label className="block">
                                    <span className="mb-1 block text-xs text-zinc-500">Username</span>
                                    <input
                                      type="text"
                                      value={ovpnBulkUsername}
                                      onChange={(e) => setOvpnBulkUsername(e.target.value)}
                                      placeholder="VPN username (optional)"
                                      className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500"
                                    />
                                  </label>
                                  <label className="block">
                                    <span className="mb-1 block text-xs text-zinc-500">Password</span>
                                    <input
                                      type="text"
                                      value={ovpnBulkPassword}
                                      onChange={(e) => setOvpnBulkPassword(e.target.value)}
                                      placeholder="VPN password (optional)"
                                      className="w-full rounded-2xl border border-zinc-800 bg-zinc-950/80 px-3 py-3 text-sm text-zinc-100 placeholder-zinc-600 outline-none transition focus:border-cyan-500"
                                    />
                                  </label>
                                </div>
                              </div>
                            )}
                          </div>
                        )}
                      </div>
                    ) : (
                      /* Paste mode */
                      <div className="space-y-4">
                        <div className="grid gap-4 md:grid-cols-2">
                          <ServerNameField label="Config name" value={form.name} onChange={(value) => set("name", value)} placeholder="My OpenVPN Server" autoName={autoName} onAutoNameChange={setAutoName} autoNameAvailable={!editingServerId} previewNames={autoNamePreview.names} previewHint={autoNamePreview.hint} previewNote={autoNamePreview.note} />
                          <CountrySelector country={form.country} name={form.name} set={set} />
                          <Field label="Username (optional)" value={form.openVpnUsername} onChange={(value) => set("openVpnUsername", value)} placeholder="VPN username" />
                          <Field label="Password (optional)" value={form.openVpnPassword} onChange={(value) => set("openVpnPassword", value)} placeholder="VPN password" />
                        </div>
                        <TextArea
                          label="Paste .ovpn config"
                          value={form.rawConfig}
                          onChange={(value) => set("rawConfig", value)}
                          rows={12}
                          placeholder={"dev tun\n\nremote 188.132.173.34 443 udp\n\n<ca>\n-----BEGIN CERTIFICATE-----\n...\n-----END CERTIFICATE-----\n</ca>\n\n<tls-auth>\n...\n</tls-auth>"}
                        />
                        {parseOvpnRemote(form.rawConfig) ? (
                          <div className="rounded-2xl border border-emerald-700/30 bg-emerald-500/8 px-4 py-3 text-sm text-emerald-200">
                            ✓ Remote detected:{" "}
                            <span className="font-mono">
                              {parseOvpnRemote(form.rawConfig)!.host}:{parseOvpnRemote(form.rawConfig)!.port}
                            </span>
                            {" ·"} {parseOvpnRemote(form.rawConfig)!.transport.toUpperCase()}
                          </div>
                        ) : form.rawConfig.trim() ? (
                          <div className="rounded-2xl border border-amber-700/30 bg-amber-500/8 px-4 py-3 text-sm text-amber-200">
                            ⚠ No <span className="font-mono">remote</span> directive found. Add a host in the field below or check the config.
                            <div className="mt-2 grid gap-2 md:grid-cols-2">
                              <Field label="Remote host (override)" value={form.host} onChange={(value) => set("host", value)} placeholder="vpn.example.com" />
                              <Field label="Remote port (override)" value={form.port} onChange={(value) => set("port", value)} placeholder="1194" />
                            </div>
                          </div>
                        ) : null}
                      </div>
                    )}
                  </div>
                ) : null}

                {tab === "http" ? (
                  <div className="mt-4 space-y-4">
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="Proxy host / IP" value={form.host} onChange={(value) => set("host", value)} placeholder="192.168.1.1" />
                      <Field label="Proxy port" value={form.port} onChange={(value) => set("port", value)} placeholder="8080" />
                      <Field label="Username (Optional)" value={form.httpUsername} onChange={(value) => set("httpUsername", value)} placeholder="Optional" />
                      <Field label="Password (Optional)" value={form.httpPassword} onChange={(value) => set("httpPassword", value)} placeholder="Optional" />
                    </div>
                  </div>
                ) : null}

                {tab === "l2tp" ? (
                  <div className="mt-4 space-y-4">
                    {/* Server connection and primary credentials */}
                    <div className="rounded-2xl border border-white/6 bg-white/2 p-4">
                      <p className="mb-3 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        Server Connection & Primary Account
                      </p>
                      <div className="grid gap-4 md:grid-cols-2">
                        <Field
                          label="Server host / IP"
                          value={form.host}
                          onChange={(value) => set("host", value)}
                          placeholder="vpn.example.com"
                        />
                        <Field
                          label="IPsec Pre-Shared Key (PSK)"
                          value={form.l2tpPsk}
                          onChange={(value) => set("l2tpPsk", value)}
                          placeholder="Shared IPsec PSK"
                        />
                        <Field
                          label="Primary Username"
                          value={form.l2tpUsername}
                          onChange={(value) => set("l2tpUsername", value)}
                          placeholder="Primary username"
                        />
                        <Field
                          label="Primary Password"
                          value={form.l2tpPassword}
                          onChange={(value) => set("l2tpPassword", value)}
                          placeholder="Primary password"
                          type="password"
                        />
                      </div>
                    </div>

                    {/* Multi-Account Pool for this server */}
                    <div className="rounded-2xl border border-white/6 bg-white/2 p-4">
                      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="text-sm font-semibold text-zinc-100">Extra Accounts for Rotation</p>
                            <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-cyan-300">
                              {form.l2tpAuths.length} extra {form.l2tpAuths.length === 1 ? "account" : "accounts"}
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-zinc-400">
                            Clients connecting to this server will randomly receive credentials from the primary account and these extra accounts.
                          </p>
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setShowBulkPasteAuth((prev) => !prev)}
                            className="rounded-lg border border-white/10 bg-white/5 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:bg-white/10"
                          >
                            {showBulkPasteAuth ? "Hide Bulk" : "Bulk Paste"}
                          </button>
                          <button
                            type="button"
                            onClick={addL2tpAuthItem}
                            className="rounded-lg bg-cyan-500/20 border border-cyan-400/30 px-3 py-1.5 text-xs font-semibold text-cyan-200 transition hover:bg-cyan-500/30"
                          >
                            + Add Account
                          </button>
                        </div>
                      </div>

                      {showBulkPasteAuth ? (
                        <div className="mt-3 rounded-xl border border-cyan-500/20 bg-cyan-950/20 p-3">
                          <p className="text-xs font-medium text-cyan-300">
                            Paste accounts (one per line): <span className="font-mono text-zinc-300">username:password</span> or <span className="font-mono text-zinc-300">username:password:psk</span>
                          </p>
                          <textarea
                            rows={4}
                            value={bulkPasteText}
                            onChange={(e) => setBulkPasteText(e.target.value)}
                            placeholder={"user1:pass1\nuser2:pass2\nuser3:pass3:customPsk"}
                            className="mt-2 w-full rounded-lg border border-zinc-700 bg-zinc-900 p-2 font-mono text-xs text-zinc-200 placeholder-zinc-500 focus:border-cyan-500 focus:outline-none"
                          />
                          <div className="mt-2 flex justify-end gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setBulkPasteText("");
                                setShowBulkPasteAuth(false);
                              }}
                              className="rounded-lg px-2.5 py-1 text-xs text-zinc-400 hover:text-zinc-200"
                            >
                              Cancel
                            </button>
                            <button
                              type="button"
                              onClick={handleBulkPasteAuth}
                              disabled={!bulkPasteText.trim()}
                              className="rounded-lg bg-cyan-600 px-3 py-1 text-xs font-semibold text-white transition hover:bg-cyan-500 disabled:opacity-40"
                            >
                              Import Accounts
                            </button>
                          </div>
                        </div>
                      ) : null}

                      {form.l2tpAuths.length > 0 ? (
                        <div className="mt-4 space-y-2.5">
                          {form.l2tpAuths.map((authItem, idx) => (
                            <div
                              key={authItem.id}
                              className="flex flex-col gap-2 rounded-xl border border-white/5 bg-zinc-900/60 p-3 sm:flex-row sm:items-center"
                            >
                              <span className="w-7 text-xs font-bold text-zinc-500 sm:text-center">#{idx + 1}</span>
                              <div className="flex-1">
                                <input
                                  type="text"
                                  value={authItem.username}
                                  onChange={(e) => updateL2tpAuthItem(authItem.id, "username", e.target.value)}
                                  placeholder="Username"
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 focus:border-cyan-500 focus:outline-none"
                                />
                              </div>
                              <div className="flex-1">
                                <input
                                  type="text"
                                  value={authItem.password}
                                  onChange={(e) => updateL2tpAuthItem(authItem.id, "password", e.target.value)}
                                  placeholder="Password"
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 focus:border-cyan-500 focus:outline-none"
                                />
                              </div>
                              <div className="flex-1">
                                <input
                                  type="text"
                                  value={authItem.psk}
                                  onChange={(e) => updateL2tpAuthItem(authItem.id, "psk", e.target.value)}
                                  placeholder="PSK (defaults to main PSK)"
                                  className="w-full rounded-lg border border-zinc-800 bg-zinc-950 px-2.5 py-1.5 text-xs text-zinc-200 placeholder-zinc-600 focus:border-cyan-500 focus:outline-none"
                                />
                              </div>
                              <button
                                type="button"
                                onClick={() => removeL2tpAuthItem(authItem.id)}
                                className="rounded-lg p-1.5 text-zinc-500 transition hover:bg-rose-500/10 hover:text-rose-400"
                                title="Remove account"
                                aria-label="Remove account"
                              >
                                <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                                  <line x1="18" y1="6" x2="6" y2="18"></line>
                                  <line x1="6" y1="6" x2="18" y2="18"></line>
                                </svg>
                              </button>
                            </div>
                          ))}
                        </div>
                      ) : (
                        <p className="mt-3 text-center text-xs text-zinc-600">
                          No extra accounts added yet. Only the primary credentials will be used.
                        </p>
                      )}
                    </div>
                  </div>
                ) : null}

                {tab === "warp" ? (
                  <div className="mt-4 space-y-4">
                    <div className="rounded-2xl border border-white/6 bg-white/2 p-4">
                      <div className="flex items-center justify-between">
                        <p className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                          Cloudflare Clean Endpoint
                        </p>
                        <span className="rounded-full bg-orange-500/15 px-2.5 py-0.5 text-[10px] font-semibold uppercase tracking-wider text-orange-400">
                          Stock WireGuard Peer
                        </span>
                      </div>
                      <p className="mt-1 text-xs text-zinc-500">
                        Enter a clean Cloudflare Anycast IP or hostname. Each user device automatically generates and securely saves their own dedicated keypair on launch.
                      </p>

                      <div className="mt-4 grid gap-4 md:grid-cols-2">
                        <Field
                          label="Endpoint Host / Clean IP"
                          value={form.host}
                          onChange={(value) => set("host", value)}
                          placeholder="162.159.193.10 or engage.cloudflareclient.com"
                        />
                        <Field
                          label="Endpoint Port"
                          value={form.port}
                          onChange={(value) => set("port", value)}
                          placeholder="2408"
                        />
                      </div>
                    </div>

                    <div className="rounded-2xl border border-white/6 bg-white/2 p-4">
                      <button
                        type="button"
                        onClick={() => setShowWarpAdvanced((prev) => !prev)}
                        className="flex w-full items-center justify-between text-left"
                      >
                        <div>
                          <p className="text-sm font-semibold text-zinc-200">
                            AmneziaWG Obfuscation (Anti-DPI)
                          </p>
                          <p className="mt-0.5 text-xs text-zinc-500">
                            Pre-handshake junk packets and QUIC Initial decoys to bypass deep packet inspection
                          </p>
                        </div>
                        <span className="text-xs font-medium text-cyan-400">
                          {showWarpAdvanced ? "Collapse" : "Expand"}
                        </span>
                      </button>

                      {showWarpAdvanced ? (
                        <div className="mt-4 space-y-4 border-t border-white/6 pt-4">
                          <div className="grid gap-4 sm:grid-cols-3">
                            <Field
                              label="Junk Packet Count (Jc)"
                              value={form.warpJc}
                              onChange={(value) => set("warpJc", value)}
                              placeholder="4"
                            />
                            <Field
                              label="Junk Min Size (Jmin)"
                              value={form.warpJmin}
                              onChange={(value) => set("warpJmin", value)}
                              placeholder="40"
                            />
                            <Field
                              label="Junk Max Size (Jmax)"
                              value={form.warpJmax}
                              onChange={(value) => set("warpJmax", value)}
                              placeholder="70"
                            />
                          </div>

                          <Field
                            label="Custom I1 Decoy (Optional)"
                            value={form.warpI1}
                            onChange={(value) => set("warpI1", value)}
                            placeholder="Leave empty to auto-generate QUIC Initial decoy"
                            mono
                          />

                          <div className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-3 text-xs text-zinc-400">
                            <span className="font-semibold text-zinc-300">Cloudflare Peer Invariants: </span>
                            S1-S4=0, H1..H4=1,2,3,4, and MTU=1280 are hardcoded to match Cloudflare&apos;s stock WireGuard receiver.
                          </div>
                        </div>
                      ) : null}
                    </div>
                  </div>
                ) : null}

                {tab === "custom" ? (
                  <div className="mt-4 space-y-4">
                    <Field label="Custom protocol id" value={customProto} onChange={setCustomProto} placeholder="custom:tcp or sing-box:manual" mono />
                    <div className="grid gap-4 md:grid-cols-2">
                      <Field label="Optional host" value={form.host} onChange={(value) => set("host", value)} placeholder="Used for list display and ping" />
                      <Field label="Optional port" value={form.port} onChange={(value) => set("port", value)} placeholder="Used for list display and ping" />
                    </div>
                    <TextArea
                      label="Raw config"
                      value={form.rawConfig}
                      onChange={(value) => set("rawConfig", value)}
                      rows={10}
                      placeholder="Paste sing-box outbound JSON, xray config JSON, or one custom URI per line."
                    />
                    {parsedImportProfiles.length > 1 ? (
                      <div className="rounded-2xl border border-cyan-400/15 bg-cyan-400/8 px-4 py-3 text-sm text-cyan-100">
                        {parsedImportProfiles.length} entries detected. Saving will import them as separate profiles.
                      </div>
                    ) : null}
                  </div>
                ) : null}

                <div className="mt-4 rounded-2xl border border-zinc-900 bg-zinc-950/80 p-4">
                  <div className="flex items-center justify-between gap-4">
                    <div>
                      <p className="text-sm font-semibold text-zinc-100">Routing switches</p>
                      <p className="mt-1 text-xs text-zinc-500">These are stored into protocol options and reused by the desktop app.</p>
                    </div>
                    <div className="rounded-full border border-cyan-400/20 bg-cyan-400/10 px-3 py-1 text-[11px] uppercase tracking-[0.18em] text-cyan-300">
                      extra options
                    </div>
                  </div>
                  <div className="mt-4 flex flex-wrap gap-2">
                    <ToggleChip label="Mux" checked={form.mux} onChange={(checked) => set("mux", checked)} />
                    <ToggleChip label="Fragment" checked={form.fragment} onChange={(checked) => set("fragment", checked)} />
                    <ToggleChip label="Sniffing" checked={form.sniffing} onChange={(checked) => set("sniffing", checked)} />
                    <ToggleChip label="Allow insecure" checked={form.allowInsecure} onChange={(checked) => set("allowInsecure", checked)} />
                    <ToggleChip label="★ Premium only" checked={form.isPremium} onChange={(checked) => set("isPremium", checked)} />
                  </div>
                  <div className="mt-4">
                    <TextArea
                      label="Extra options JSON"
                      value={form.extraJson}
                      onChange={(value) => set("extraJson", value)}
                      rows={4}
                      placeholder='{"packetEncoding":"xudp","serverName":"example.com"}'
                    />
                  </div>
                </div>

                <div className="mt-4 flex flex-wrap gap-3">
                  <button
                    type="button"
                    onClick={() => void submit()}
                    disabled={busy || !canSubmit}
                    className="rounded-xl bg-cyan-400 px-5 py-2 text-sm font-semibold text-cyan-950 transition hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy ? "Saving..." : editingServerId ? "Update profile" : "Save profile"}
                  </button>
                  {editingServerId && (
                    <button
                      type="button"
                      onClick={() => {
                        reset(false);
                        setMsg(null);
                      }}
                      className="rounded-xl border border-zinc-800 bg-zinc-950 px-5 py-2 text-sm text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100"
                    >
                      Cancel edit
                    </button>
                  )}
                  {!editingServerId && (
                    <button
                      type="button"
                      onClick={() => reset(false)}
                      className="rounded-xl border border-zinc-800 bg-zinc-950 px-5 py-2 text-sm text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100"
                    >
                      Reset form
                    </button>
                  )}
                </div>
              </div>
            ) : (
              <div className={`${styles.formPanel} rounded-2xl border p-4`}>
                <TextArea
                  label="Bulk import"
                  value={bulk}
                  onChange={setBulk}
                  rows={16}
                  placeholder={`vless://...
vmess://...

or

[
  {
    "name": "Germany VLESS",
    "protocol": "v2ray:vless",
    "country": "Germany",
    "rawConfig": "vless://...",
    "options": { "mux": true, "sniffing": true }
  }
]`}
                />
                <p className="mt-3 text-xs leading-6 text-zinc-500">
                  Paste a JSON array or paste one share link per line. Names, protocol, host, and port are auto-detected when possible.
                </p>
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <button
                    type="button"
                    onClick={() => void submitBulk()}
                    disabled={busy || !bulk.trim()}
                    className="rounded-xl bg-cyan-400 px-5 py-2 text-sm font-semibold text-cyan-950 transition hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    {busy ? "Importing..." : "Import profiles"}
                  </button>
                  <label className="flex cursor-pointer items-center gap-2 text-xs text-zinc-400" title="Name each imported server after its detected location, numbered within its country and tier. Entries without a detectable location keep their own name.">
                    <input
                      type="checkbox"
                      checked={autoName}
                      onChange={(e) => setAutoName(e.target.checked)}
                      className="h-3.5 w-3.5 accent-cyan-400"
                    />
                    Auto-name by location
                  </label>
                </div>
              </div>
            )}

            {msg ? (
              <div className={`rounded-2xl border px-4 py-3 text-sm ${msg.ok ? "border-emerald-700/50 bg-emerald-500/10 text-emerald-200" : "border-rose-700/50 bg-rose-500/10 text-rose-200"}`}>
                {msg.text}
              </div>
            ) : null}

            <div className={`${styles.serverPanel} min-w-0 max-w-full overflow-hidden rounded-2xl border p-3.5 sm:p-5 lg:p-5`}>
              <div className="mb-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
                <div>
                  <h4 className="flex items-center gap-2 text-base font-semibold tracking-tight text-zinc-50">
                    Server fleet
                    <span className="rounded-md bg-white/6 px-1.5 py-0.5 font-mono text-xs text-zinc-400">{filteredServers.length} / {stats.total}</span>
                  </h4>
                  <p className="mt-0.5 text-xs text-zinc-500">
                    <span className="text-cyan-400">{filteredLocationsCount} locations in view</span>
                    <span className="mx-1.5 text-zinc-700">•</span>
                    <span className="text-emerald-400">{userAnalytics?.platforms?.android?.total ?? "—"} Android users</span> ({userAnalytics?.platforms?.android?.active24h ?? "—"} today)
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <label className={`${styles.premiumSwitch} inline-flex cursor-pointer items-center gap-2 rounded-xl border px-3 py-2 text-xs font-medium`} title="When off, Premium servers are excluded from list filters and selection actions. Fleet-wide Enable all, Disable all and Delete all still apply to every server.">
                    <input type="checkbox" checked={showPremium} onChange={event => {
                      const visible = event.target.checked;
                      setShowPremium(visible);
                      setPremiumOnly(false);
                      setServersPage(0);
                      if (!visible) setSelectedServerIds(current => new Set([...current].filter(id => !servers.some(server => server.id === id && server.isPremium))));
                    }} className="sr-only" aria-label="Show Premium servers" />
                    <span aria-hidden="true" className={`${styles.switchTrack} relative h-4 w-7 rounded-full transition-colors`}><span className={`${styles.switchThumb} absolute left-0.5 top-0.5 h-3 w-3 rounded-full transition-transform`} /></span>
                    <span>Show Premium</span>
                    <span className="font-mono opacity-70">{servers.filter(server => server.isPremium).length}</span>
                  </label>
                  {hasPendingReorder && (
                    <button
                      type="button"
                      onClick={() => void saveOrder()}
                      disabled={busy}
                      className="rounded-xl border border-cyan-500/50 bg-cyan-500/10 px-3 py-2 text-xs font-semibold text-cyan-300 transition hover:bg-cyan-500/20 shadow-[0_0_15px_rgba(34,211,238,0.2)]"
                    >
                      Save Order
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => void bulkServerAction("enable-all")}
                    disabled={busy || stats.total === 0}
                    className="rounded-lg border border-emerald-700/50 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Enable all · fleet
                  </button>
                  <button
                    type="button"
                    onClick={() => void bulkServerAction("disable-all")}
                    disabled={busy || stats.total === 0}
                    className="rounded-lg border border-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-400 transition hover:bg-zinc-900 hover:text-zinc-200 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Disable all · fleet
                  </button>
                  <button
                    type="button"
                    onClick={() => void bulkServerAction("delete-all")}
                    disabled={busy || stats.total === 0}
                    className="rounded-lg border border-rose-700/50 px-3 py-1.5 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    Delete all · fleet
                  </button>
                </div>
              </div>

              {/* Search */}
              <div className="relative mb-3">
                <svg className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-zinc-500" fill="none" viewBox="0 0 24 24" stroke="currentColor" strokeWidth={2}><path strokeLinecap="round" strokeLinejoin="round" d="M21 21l-5.197-5.197m0 0A7.5 7.5 0 105.196 5.196a7.5 7.5 0 0010.607 10.607z" /></svg>
                <input
                  type="search"
                  value={serverSearch}
                  onChange={(e) => { setServerSearch(e.target.value); setServersPage(0); }}
                  placeholder="Search servers by name, country, host or protocol..."
                  className="w-full rounded-xl border border-white/8 bg-black/30 py-2.5 pl-10 pr-24 text-sm text-zinc-100 placeholder:text-zinc-600 outline-none transition focus:border-cyan-500/50 focus:ring-2 focus:ring-cyan-500/15"
                />
                {serverSearch ? (
                  <span className="absolute right-3 top-1/2 -translate-y-1/2 text-xs text-zinc-500">
                    {filteredServers.length} match{filteredServers.length === 1 ? "" : "es"}
                  </span>
                ) : null}
              </div>

              {/* Protocol Filter Tabs */}
              <div className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                {showPremium ? <button type="button" aria-pressed={premiumOnly} onClick={() => { setPremiumOnly(value => !value); setServersPage(0); }} className={`rounded-lg border px-3 py-2 ${premiumOnly ? "border-amber-400/50 bg-amber-400/15 text-amber-200" : "border-white/15 text-zinc-300"}`}>★ Premium only</button> : null}
                <select aria-label="Admin category filter" value={categoryFilter} onChange={event => { setCategoryFilter(event.target.value); setServersPage(0); }} className="rounded-lg bg-zinc-900 p-2">
                  <option value="all">All admin categories</option><option value="">Uncategorized</option>
                  {[...new Set(Object.values(adminCategories).filter(Boolean))].sort().map(category => <option key={category} value={category}>{category}</option>)}
                </select>
                {categoryFilter !== "all" && categoryFilter !== "" && <>
                  <button type="button" disabled={busy} onClick={async () => {
                    const to = window.prompt("Rename category (existing names merge assignments)", categoryFilter)?.trim();
                    if (!to || to === categoryFilter) return;
                    setBusy(true);
                    try {
                      await api("/api/admin/categories", { method: "PATCH", body: JSON.stringify({ from: categoryFilter, to }) });
                      setAdminCategories(current => Object.fromEntries(Object.entries(current).map(([id, category]) => [id, category === categoryFilter ? to : category])));
                      setCategoryFilter(to);
                    } catch (error) { setMsg({ ok: false, text: error instanceof Error ? error.message : "Rename failed" }); }
                    finally { setBusy(false); }
                  }}>Rename category</button>
                  <button type="button" disabled={busy} onClick={async () => {
                    setBusy(true);
                    try {
                      await api("/api/admin/categories", { method: "PATCH", body: JSON.stringify({ from: categoryFilter, to: "" }) });
                      setAdminCategories(current => Object.fromEntries(Object.entries(current).filter(([, category]) => category !== categoryFilter)));
                      setCategoryFilter("all");
                    } catch (error) { setMsg({ ok: false, text: error instanceof Error ? error.message : "Delete category failed" }); }
                    finally { setBusy(false); }
                  }}>Delete category</button>
                </>}
                <label><input type="checkbox" checked={selectedOnly} onChange={event => { setSelectedOnly(event.target.checked); setServersPage(0); }} /> Selected only ({selectedServerIds.size})</label>
                <button type="button" onClick={() => setSelectedServerIds(current => new Set([...current, ...displayedServers.map(server => server.id)]))}>Select page</button>
                <button type="button" onClick={() => toggleAllFilteredServers(true)}>Select all matching</button>
                <button type="button" onClick={() => setSelectedServerIds(new Set())}>Clear selection</button>
                <input aria-label="Admin category name" placeholder="Category (blank to clear)" value={categoryDraft} maxLength={60} onChange={event => setCategoryDraft(event.target.value)} className="rounded-lg bg-zinc-900 p-2" />
                <button type="button" disabled={busy || !selectedServerIds.size} onClick={async () => {
                  setBusy(true);
                  try {
                    const ids = [...selectedServerIds];
                    await api("/api/admin/categories", { method: "PUT", body: JSON.stringify({ ids, category: categoryDraft }) });
                    setAdminCategories(current => ({ ...current, ...Object.fromEntries(ids.map(id => [id, categoryDraft.trim()])) }));
                    setMsg({ ok: true, text: `Category updated for ${ids.length} selected servers` });
                  } catch (error) { setMsg({ ok: false, text: error instanceof Error ? error.message : "Category update failed" }); }
                  finally { setBusy(false); }
                }}>Assign to {selectedServerIds.size} selected</button>
              </div>
              <div className="mb-4 flex flex-wrap items-center gap-1.5 rounded-xl border border-white/6 bg-white/2 p-1">
                {protocolFilterTabs.map((f) => {
                  const isActive = protocolFilter === f.id;
                  return (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => {
                        setProtocolFilter(f.id);
                        setServersPage(0);
                      }}
                      className={`flex items-center gap-1.5 rounded-xl px-3 py-1.5 text-xs font-medium transition ${
                        isActive
                          ? "bg-cyan-400 text-cyan-950 font-semibold shadow-sm"
                          : "text-zinc-400 hover:bg-white/4 hover:text-zinc-200"
                      }`}
                    >
                      <span>{f.label}</span>
                      <span
                        className={`rounded-full px-1.5 py-0.5 text-[10px] font-semibold ${
                          isActive
                            ? "bg-cyan-950/20 text-cyan-900"
                            : "bg-white/6 text-zinc-500"
                        }`}
                      >
                        {f.count}
                      </span>
                    </button>
                  );
                })}
              </div>

              {filteredServers.length > 0 ? (
                <div className="sticky top-2 z-20 mb-4 rounded-2xl border border-white/6 bg-zinc-950/95 px-5 py-4">
                  {/* Header row: select all checkbox + enable / disable / update actions */}
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                    <label className="flex cursor-pointer items-center gap-2.5">
                      <input
                        type="checkbox"
                        checked={
                          filteredServers.length > 0 &&
                          filteredServers.every((server) => selectedServerIds.has(server.id))
                        }
                        onChange={(e) => toggleAllFilteredServers(e.target.checked)}
                        className="rounded border-zinc-700 bg-zinc-900 accent-cyan-400"
                      />
                      <div>
                        <p className="text-sm font-medium text-zinc-200">Bulk actions</p>
                        <p className="text-xs text-zinc-500">
                          {selectedFilteredCount} of {filteredServers.length} selected
                          {protocolFilter !== "all" ? ` · ${protocolFilter.toUpperCase()}` : ""}
                        </p>
                      </div>
                    </label>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => void bulkToggleSelectedEnabled(true)}
                        disabled={busy || selectedFilteredCount === 0}
                        className="flex-shrink-0 rounded-xl border border-emerald-500/30 bg-emerald-500/10 px-3 py-1.5 text-xs font-semibold text-emerald-300 transition hover:bg-emerald-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Enable ({selectedFilteredCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => void bulkToggleSelectedEnabled(false)}
                        disabled={busy || selectedFilteredCount === 0}
                        className="flex-shrink-0 rounded-xl border border-zinc-700 bg-zinc-800/80 px-3 py-1.5 text-xs font-semibold text-zinc-300 transition hover:bg-zinc-700 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Disable ({selectedFilteredCount})
                      </button>
                      {selectedFreeCount > 0 ? <button
                        type="button"
                        onClick={() => void bulkMakePremium()}
                        disabled={busy}
                        className="flex-shrink-0 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                        title="Promote the selected Free servers to Premium."
                      >
                        ★ Make Premium ({selectedFreeCount})
                      </button> : null}
                      <button
                        type="button"
                        onClick={() => void bulkDeleteSelected()}
                        disabled={busy || selectedFilteredCount === 0}
                        className="flex-shrink-0 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Delete ({selectedFilteredCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => setShowBulkV2ray((v) => !v)}
                        disabled={busy || selectedFilteredCount === 0}
                        className="flex-shrink-0 rounded-xl border border-purple-500/30 bg-purple-500/10 px-3 py-1.5 text-xs font-semibold text-purple-300 transition hover:bg-purple-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        {showBulkV2ray ? "Hide V2Ray Bulk" : "Bulk Edit V2Ray"}
                      </button>
                      <button
                        type="button"
                        onClick={() => setBulkReplaceOpen(true)}
                        disabled={busy || selectedFilteredCount === 0}
                        className="flex-shrink-0 rounded-xl border border-indigo-500/30 bg-indigo-500/10 px-3 py-1.5 text-xs font-semibold text-indigo-300 transition hover:bg-indigo-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Bulk Replace ({selectedFilteredCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const ids = filteredServers.filter((server) => selectedServerIds.has(server.id)).map((server) => server.id);
                          void openAutoNamePreview(ids);
                        }}
                        disabled={busy || renameBusy || selectedFilteredCount === 0}
                        title="Rename the selected servers by location, with separate numbering for Free and Premium"
                        className="flex-shrink-0 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Auto-name ({selectedFilteredCount})
                      </button>
                      <button
                        type="button"
                        onClick={() => void openAutoNamePreview(null)}
                        disabled={busy || renameBusy || servers.length === 0}
                        title="Rename every server by location, with separate numbering for Free and Premium"
                        className="flex-shrink-0 rounded-xl border border-amber-500/20 px-3 py-1.5 text-xs font-semibold text-amber-300/80 transition hover:bg-amber-500/10 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        Auto-name all
                      </button>
                      {selectedFilteredCredentialCount > 0 && (
                        <button
                          type="button"
                          onClick={() => void bulkUpdateCredentials()}
                          disabled={busy}
                          className="flex-shrink-0 rounded-xl bg-cyan-400 px-3.5 py-1.5 text-xs font-semibold text-cyan-950 transition hover:bg-cyan-300 disabled:cursor-not-allowed disabled:opacity-40"
                        >
                          {busy ? "Updating..." : `Update credentials (${selectedFilteredCredentialCount})`}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* Bulk Notice Toolbar */}
                  <div className="mt-4 border-t border-white/5 pt-3">
                    <p className="mb-2 text-xs font-medium text-zinc-400">
                      Set server notice for {selectedFilteredCount} selected server{selectedFilteredCount === 1 ? "" : "s"}:
                    </p>
                    <div className="flex flex-wrap items-center gap-2">
                      <input
                        type="text"
                        value={bulkNoticeText}
                        onChange={(e) => setBulkNoticeText(e.target.value)}
                        placeholder="Notice text (e.g. High-speed gaming 90ms route, requires Wi-Fi...)"
                        className="flex-1 min-w-[240px] rounded-xl border border-white/10 bg-black/40 px-3 py-1.5 text-xs text-zinc-200 placeholder-zinc-500 focus:border-amber-500 focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => void bulkSetNotice(false)}
                        disabled={bulkNoticeBusy || !bulkNoticeText.trim() || selectedFilteredCount === 0}
                        className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-40"
                      >
                        {bulkNoticeBusy ? "Setting..." : `Set Notice (${selectedFilteredCount})`}
                      </button>
                      <button
                        type="button"
                        onClick={() => void bulkSetNotice(true)}
                        disabled={bulkNoticeBusy || selectedFilteredCount === 0}
                        className="rounded-xl border border-zinc-700 bg-zinc-800 px-3 py-1.5 text-xs font-semibold text-zinc-300 transition hover:bg-zinc-700 disabled:opacity-40"
                      >
                        Clear Notice
                      </button>
                    </div>
                  </div>

                  {/* Bulk V2Ray Fleet Editor */}
                  {showBulkV2ray && selectedFilteredCount > 0 ? (
                    <div className="mt-4 rounded-xl border border-purple-500/20 bg-purple-950/20 p-4">
                      <div className="flex items-center justify-between mb-3">
                        <div>
                          <p className="text-xs font-semibold uppercase tracking-wider text-purple-300">
                            V2Ray Fleet Bulk Configuration
                          </p>
                          <p className="text-[11px] text-zinc-400 mt-0.5">
                            Modify address/IPs, ports, UUIDs, SNI, transport path and mux across {selectedFilteredCount} selected servers. Blank fields are preserved.
                          </p>
                        </div>
                      </div>
                      <div className="grid gap-3 sm:grid-cols-2 md:grid-cols-3">
                        <Field label="Host / IP / Address" value={bulkV2rayHost} onChange={setBulkV2rayHost} placeholder="Keep current address" />
                        <Field label="Port" value={bulkV2rayPort} onChange={setBulkV2rayPort} placeholder="Keep current port" />
                        <Field label="UUID / User ID" value={bulkV2rayUuid} onChange={setBulkV2rayUuid} placeholder="Keep current UUID" />
                        <Field label="SNI / ServerName" value={bulkV2raySni} onChange={setBulkV2raySni} placeholder="Keep current SNI" />
                        <Field label="Path / ServiceName" value={bulkV2rayPath} onChange={setBulkV2rayPath} placeholder="Keep current path" />
                        <Field label="Transport (tcp, ws, xhttp...)" value={bulkV2rayNetwork} onChange={setBulkV2rayNetwork} placeholder="Keep current network" />
                      </div>
                      <div className="mt-3 flex items-center justify-between">
                        <div className="flex items-center gap-2">
                          <span className="text-xs text-zinc-400">Mux:</span>
                          <select
                            value={bulkV2rayMux}
                            onChange={(e) => setBulkV2rayMux(e.target.value as any)}
                            className="rounded-lg border border-white/10 bg-black/40 px-2 py-1 text-xs text-zinc-300 focus:outline-none"
                          >
                            <option value="keep">Keep Current</option>
                            <option value="enable">Enable Mux</option>
                            <option value="disable">Disable Mux</option>
                          </select>
                        </div>
                        <button
                          type="button"
                          onClick={() => void bulkUpdateV2ray()}
                          disabled={bulkV2rayBusy || selectedFilteredCount === 0}
                          className="rounded-xl bg-purple-500 px-4 py-1.5 text-xs font-semibold text-white transition hover:bg-purple-400 disabled:opacity-40"
                        >
                          {bulkV2rayBusy ? "Updating..." : `Apply to ${selectedFilteredCount} Selected Servers`}
                        </button>
                      </div>
                    </div>
                  ) : null}

                  {/* Fields row for credentials - only if credential servers selected */}
                  {selectedFilteredCredentialCount > 0 ? (
                    <div className="mt-4 border-t border-white/5 pt-3">
                      <p className="mb-2 text-xs font-medium text-zinc-400">
                        Set credentials for {selectedFilteredCredentialCount} selected credential-capable servers:
                      </p>
                      <div className="grid gap-3 sm:grid-cols-3">
                        <Field
                          label="Bulk username"
                          value={bulkCredUsername}
                          onChange={setBulkCredUsername}
                          placeholder="Leave blank to keep"
                        />
                        <Field
                          label="Bulk password"
                          value={bulkCredPassword}
                          onChange={setBulkCredPassword}
                          placeholder="Leave blank to keep"
                          type="password"
                        />
                        <Field
                          label="L2TP PSK (L2TP only)"
                          value={bulkCredPsk}
                          onChange={setBulkCredPsk}
                          placeholder="Leave blank to keep"
                        />
                      </div>
                    </div>
                  ) : null}

                  {/* Bulk Extra Accounts for Selected L2TP Servers */}
                  {selectedL2tpServerIds.length > 0 ? (
                    <div className="mt-4 rounded-xl border border-cyan-500/20 bg-cyan-950/20 p-4">
                      <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:justify-between">
                        <div>
                          <div className="flex items-center gap-2">
                            <p className="text-xs font-semibold uppercase tracking-wider text-cyan-300">
                              L2TP Multi-Account Rotation
                            </p>
                            <span className="rounded-full bg-cyan-500/20 px-2 py-0.5 text-[10px] font-bold text-cyan-200">
                              {selectedL2tpServerIds.length} {selectedL2tpServerIds.length === 1 ? "server" : "servers"} selected
                            </span>
                          </div>
                          <p className="mt-1 text-xs text-zinc-400">
                            Paste accounts below to add extra login credentials to the {selectedL2tpServerIds.length} selected L2TP server{selectedL2tpServerIds.length === 1 ? "" : "s"}.
                          </p>
                        </div>
                      </div>

                      <div className="mt-3">
                        <textarea
                          rows={3}
                          value={bulkExtraAuthText}
                          onChange={(e) => setBulkExtraAuthText(e.target.value)}
                          placeholder={"user1:pass1\nuser2:pass2\nuser3:pass3:custom_psk"}
                          className="w-full rounded-xl border border-white/10 bg-black/40 p-2.5 font-mono text-xs text-zinc-200 placeholder-zinc-500 focus:border-cyan-500 focus:outline-none"
                        />
                        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                          <span className="text-[11px] text-zinc-500">
                            Format: <code className="text-zinc-400">username:password</code> or <code className="text-zinc-400">username:password:psk</code>
                          </span>
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => void bulkClearExtraAuths()}
                              disabled={bulkExtraAuthBusy}
                              className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs font-semibold text-rose-300 transition hover:bg-rose-500/20 disabled:opacity-40"
                              title="Clear all extra accounts from selected L2TP servers"
                            >
                              Clear Extra Accounts
                            </button>
                            <button
                              type="button"
                              onClick={() => void bulkAddExtraAuths("replace")}
                              disabled={bulkExtraAuthBusy || !bulkExtraAuthText.trim()}
                              className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-1.5 text-xs font-semibold text-amber-300 transition hover:bg-amber-500/20 disabled:opacity-40"
                              title="Replace all extra accounts with the list above"
                            >
                              Replace Accounts
                            </button>
                            <button
                              type="button"
                              onClick={() => void bulkAddExtraAuths("append")}
                              disabled={bulkExtraAuthBusy || !bulkExtraAuthText.trim()}
                              className="rounded-xl bg-cyan-400 px-3.5 py-1.5 text-xs font-semibold text-cyan-950 transition hover:bg-cyan-300 disabled:opacity-40"
                              title="Add these accounts to existing extra accounts"
                            >
                              + Add to Selected ({selectedL2tpServerIds.length})
                            </button>
                          </div>
                        </div>
                      </div>
                    </div>
                  ) : null}
                </div>
              ) : null}

              <div className={`${styles.serverRows} grid gap-2`}>
                {displayedServers.map((server) => {
                  const supportsCredentials = protocolSupportsCredentials(server.protocol);
                  const serverIndexInAll = servers.findIndex((s) => s.id === server.id);
                  const isFirst = serverIndexInAll <= 0;
                  const isLast = serverIndexInAll === -1 || serverIndexInAll >= servers.length - 1;
                  const protoBadgeColor = (() => {
                    const p = server.protocol.toLowerCase();
                    if (p.startsWith("v2ray") || p.startsWith("vless") || p.startsWith("vmess") || p.startsWith("trojan") || p.startsWith("ss:") || p.startsWith("hysteria")) return "bg-cyan-500/15 text-cyan-300";
                    if (p.startsWith("ssh")) return "bg-purple-500/15 text-purple-300";
                    if (p.startsWith("openvpn")) return "bg-orange-500/15 text-orange-300";
                    if (p.startsWith("wireguard") || p === "wg") return "bg-blue-500/15 text-blue-300";
                    if (p.startsWith("l2tp")) return "bg-emerald-500/15 text-emerald-300";
                    if (p === "http") return "bg-rose-500/15 text-rose-300";
                    return "bg-zinc-800 text-zinc-400";
                  })();
                  return (
                  <div key={server.id}
                    role="group"
                    tabIndex={0}
                    aria-label={`Server ${server.name}; press Enter or Space to select`}
                    onClick={event => {
                      if (event.target instanceof Element && event.target.closest('button,input,select,textarea,a,[role="button"]')) return;
                      toggleServerSelection(server.id, !selectedServerIds.has(server.id));
                    }}
                    onKeyDown={event => {
                      if (event.target !== event.currentTarget || (event.key !== "Enter" && event.key !== " ")) return;
                      event.preventDefault();
                      toggleServerSelection(server.id, !selectedServerIds.has(server.id));
                    }}
                    className={`${styles.serverRow} group relative min-w-0 max-w-full cursor-pointer overflow-hidden rounded-xl border py-3 pl-4 pr-3 transition focus-visible:outline focus-visible:outline-2 focus-visible:outline-cyan-400 ${
                    selectedServerIds.has(server.id)
                      ? "border-cyan-500/40 bg-cyan-500/[0.06]"
                      : "border-white/5 bg-white/[0.025] hover:border-white/10 hover:bg-white/[0.045]"
                  } ${server.isEnabled ? "" : "opacity-60 hover:opacity-100"}`}>
                    <span className={`absolute inset-y-0 left-0 w-1 ${server.isEnabled ? "bg-gradient-to-b from-emerald-400 to-emerald-600" : "bg-zinc-700"}`} />
                    <div className="flex flex-col gap-2 md:flex-row md:items-center md:justify-between min-w-0">
                      <div className="flex min-w-0 items-center gap-3">
                        <input
                          type="checkbox"
                          checked={selectedServerIds.has(server.id)}
                          onChange={(e) => toggleServerSelection(server.id, e.target.checked, (e.nativeEvent as MouseEvent).shiftKey)}
                          className="rounded border-zinc-700 bg-zinc-900 accent-cyan-400 cursor-pointer"
                          aria-label={`Select ${server.name}`}
                        />
                        <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border border-white/8 bg-black/30 text-xl leading-none">
                          {getCountryMeta(normalizeLocationCode(server.country || server.name)).flag}
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <p className="truncate text-sm font-semibold text-zinc-100">{server.name}</p>
                            {server.isPremium && <span className="rounded bg-amber-400/15 px-2 text-xs font-semibold text-amber-300">★ Premium</span>}
                            {adminCategories[server.id] && <span className="rounded bg-white/10 px-2 text-xs">{adminCategories[server.id]}</span>}
                            <span className={`rounded-full px-2 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${protoBadgeColor}`}>
                              {server.protocol.toUpperCase()}
                            </span>
                            {server.accountCount && server.accountCount > 1 ? (
                              <span className="rounded-full bg-cyan-500/15 px-2 py-0.5 text-[9px] font-semibold text-cyan-300 uppercase tracking-wide">
                                {server.accountCount} AUTHS
                              </span>
                            ) : null}
                            <span className={`rounded-full px-2 py-0.5 text-[9px] uppercase tracking-[0.16em] ${server.isEnabled ? "bg-emerald-500/12 text-emerald-400" : "bg-zinc-800 text-zinc-500"}`}>
                              {server.isEnabled ? "Live" : "Off"}
                            </span>
                            {server.notice ? (
                              <span className="rounded-full bg-amber-500/15 border border-amber-500/30 px-2 py-0.5 text-[9px] font-semibold text-amber-300">
                                ⚡ {server.notice}
                              </span>
                            ) : null}
                          </div>
                          {(() => {
                            const locCode = normalizeLocationCode(server.country || server.name);
                            const meta = getCountryMeta(locCode);
                            return (
                              <p className="mt-0.5 flex flex-wrap items-center gap-1.5 text-xs text-zinc-400">
                                {meta.code !== "GLOBAL" ? (
                                  <span className="font-medium text-zinc-300">
                                    {meta.name} <span className="font-mono text-zinc-500">({meta.code})</span> ·
                                  </span>
                                ) : null}
                                <span className="font-mono text-zinc-400 truncate max-w-[220px] sm:max-w-none">{server.host}:{server.port}</span>
                              </p>
                            );
                          })()}
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1 sm:gap-1.5 justify-start md:justify-end shrink-0 min-w-0 md:opacity-60 md:transition md:group-hover:opacity-100">
                        <button
                          type="button"
                          onClick={() => void moveServer(server.id, 'up')}
                          disabled={isFirst || busy}
                          className="rounded-lg border border-white/8 px-1.5 py-0.5 text-xs text-zinc-500 transition hover:bg-white/6 hover:text-zinc-200 disabled:opacity-30 disabled:cursor-not-allowed"
                          title="Move up"
                        >
                          ↑
                        </button>
                        <button
                          type="button"
                          onClick={() => void moveServer(server.id, 'down')}
                          disabled={isLast || busy}
                          className="rounded-lg border border-white/8 px-1.5 py-0.5 text-xs text-zinc-500 transition hover:bg-white/6 hover:text-zinc-200 disabled:opacity-30 disabled:cursor-not-allowed"
                          title="Move down"
                        >
                          ↓
                        </button>
                        <button
                          type="button"
                          onClick={() => void editServer(server.id)}
                          disabled={pendingServerId === server.id}
                          className="rounded-lg border border-white/8 px-2 py-0.5 text-xs text-zinc-400 transition hover:bg-white/6 hover:text-zinc-100"
                        >
                          Edit
                        </button>
                        <button
                          type="button"
                          onClick={() => void duplicateServer(server.id)}
                          disabled={pendingServerId === server.id}
                          className="rounded-lg border border-white/8 px-2 py-0.5 text-xs text-zinc-400 transition hover:bg-white/6 hover:text-zinc-100"
                          title="Duplicate server"
                        >
                          {pendingServerId === server.id ? "..." : "Duplicate"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void toggle(server.id, !server.isEnabled)}
                          disabled={pendingServerId === server.id}
                          className={`rounded-lg border px-2 py-0.5 text-xs font-medium transition ${
                            server.isEnabled
                              ? "border-emerald-700/40 text-emerald-400 hover:bg-emerald-500/10"
                              : "border-white/8 text-zinc-400 hover:bg-white/6 hover:text-zinc-100"
                          }`}
                        >
                          {pendingServerId === server.id ? "..." : server.isEnabled ? "Disable" : "Enable"}
                        </button>
                        <button
                          type="button"
                          onClick={() => void remove(server.id)}
                          disabled={pendingServerId === server.id}
                          className="rounded-lg border border-rose-700/30 px-2 py-0.5 text-xs text-rose-400/80 transition hover:bg-rose-500/10 hover:text-rose-300"
                        >
                          {pendingServerId === server.id ? "..." : "Delete"}
                        </button>
                      </div>
                    </div>
                  </div>
                )})}
                {filteredServers.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-white/8 px-4 py-10 text-center text-sm text-zinc-600">
                    {servers.length > 0 && !showPremium && servers.every(server => server.isPremium)
                      ? "All stored servers are Premium and hidden. Enable Show Premium to display them."
                      : servers.length === 0
                      ? "No servers yet. Use one of the builders above to create the first profile."
                      : serverSearch.trim()
                        ? `No servers match "${serverSearch.trim()}".`
                        : `No servers found matching the "${protocolFilter.toUpperCase()}" filter.`}
                  </div>
                ) : null}
              </div>

              {filteredServers.length > PAGE_SIZE ? (
                <div className="mt-3 flex items-center justify-between gap-3">
                  <button
                    type="button"
                    className="rounded-lg border border-zinc-800 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40 disabled:cursor-not-allowed"
                    onClick={() => setServersPage(Math.max(0, currentServersPage - 1))}
                    disabled={currentServersPage === 0}
                  >
                    Prev
                  </button>
                  <div className="text-xs text-zinc-500">
                    Page {currentServersPage + 1} / {totalFilteredPages} <span className="ml-2">· {filteredServers.length} results</span>
                  </div>
                  <button
                    type="button"
                    className="rounded-2xl border border-zinc-800 bg-zinc-950 px-4 py-2 text-xs text-zinc-400 transition hover:border-zinc-700 hover:text-zinc-100 disabled:opacity-40 disabled:cursor-not-allowed"
                    onClick={() => setServersPage(Math.min(totalFilteredPages - 1, currentServersPage + 1))}
                    disabled={currentServersPage >= totalFilteredPages - 1}
                  >
                    Next
                  </button>
                </div>
              ) : null}
            </div>
          </section>

          {tab !== "users" && tab !== "routing" && tab !== "safety" && tab !== "premium" && (
          <aside className="space-y-4 min-w-0 xl:sticky xl:top-36 xl:self-start">
            <div className="rounded-2xl border border-white/6 bg-white/3 p-4">
              <div className="flex items-center justify-between">
                <p className="text-xs font-medium text-zinc-400">Config preview</p>
                {tab === "wireguard" ? (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setWgPreviewMode("json")}
                      className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
                        wgPreviewMode === "json"
                          ? "bg-white/10 text-cyan-300 ring-1 ring-white/15"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      JSON
                    </button>
                    <button
                      type="button"
                      onClick={() => setWgPreviewMode("conf")}
                      className={`rounded-lg px-2 py-0.5 text-[11px] font-medium transition ${
                        wgPreviewMode === "conf"
                          ? "bg-white/10 text-cyan-300 ring-1 ring-white/15"
                          : "text-zinc-500 hover:text-zinc-300"
                      }`}
                    >
                      .CONF
                    </button>
                  </div>
                ) : null}
              </div>
              {tab !== "bulk" ? (
                <div className="mt-3">
                  <TextArea
                    label=""
                    value={tab === "wireguard" && wgPreviewMode === "conf" ? previewWgConf : deferredEffectiveRawConfig}
                    onChange={() => undefined}
                    rows={18}
                    readOnly
                  />
                </div>
              ) : (
                <p className="mt-2 text-xs text-zinc-600">Bulk mode: no preview.</p>
              )}
            </div>
          </aside>
        )}
        </div>
      </main>

      <DbSyncModal
        isOpen={syncModalOpen}
        onClose={() => setSyncModalOpen(false)}
        dbStatus={dbStatus}
        onSuccess={load}
        api={api}
      />
      {renamePreview ? (
        <AutoNameModal
          plan={renamePreview.plan}
          scope={renamePreview.ids ? `${renamePreview.ids.length} selected server${renamePreview.ids.length === 1 ? "" : "s"}` : "all catalog servers"}
          busy={renameBusy}
          onClose={() => { if (!renameBusy) setRenamePreview(null); }}
          onConfirm={async () => {
            setRenameBusy(true);
            try {
              const result = await api<{ renamed?: number; unchanged?: number; skipped?: number }>("/api/admin/servers", {
                method: "PATCH",
                body: JSON.stringify({ action: "auto-name", revision: renamePreview.plan.revision, ...(renamePreview.ids ? { ids: renamePreview.ids } : {}) }),
              });
              const renamed = result.renamed ?? 0;
              const skipped = result.skipped ?? 0;
              setMsg({
                ok: true,
                text: renamed > 0
                  ? `Renamed ${renamed} server${renamed === 1 ? "" : "s"} to their location${skipped > 0 ? ` · ${skipped} skipped` : ""}`
                  : "All servers already follow the location naming",
              });
              setRenamePreview(null);
              await load();
            } catch (error) {
              setRenamePreview(null);
              setMsg({ ok: false, text: error instanceof Error ? error.message : "Auto naming failed" });
            } finally {
              setRenameBusy(false);
            }
          }}
        />
      ) : null}
      <BulkReplaceModal
        isOpen={bulkReplaceOpen}
        onClose={() => setBulkReplaceOpen(false)}
        selectedServers={selectedServersList}
        allServers={servers}
        onSuccess={async () => {
          setSelectedServerIds(new Set());
          await load();
          setMsg({ ok: true, text: "Servers replaced successfully in place" });
        }}
        api={api}
      />
    </div>
  );
}
