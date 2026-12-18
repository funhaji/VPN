import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import ts from "typescript";

const source = await readFile(new URL("../../src/lib/db.ts", import.meta.url), "utf8");
function load({ supabase = true, neon = true, failDevice = false, failCatalogProvider, resultFor } = {}) {
  const calls = [];
  const client = provider => Object.assign(async (strings) => {
    const sql = strings.join("?"); calls.push({ provider, sql });
    if (provider === failCatalogProvider && sql.includes("vpn_servers")) throw new Error("catalog authority offline");
    if (failDevice && sql.includes("INSERT INTO client_devices")) throw new Error("offline");
    if (resultFor) return resultFor(sql);
    if (sql.includes("COUNT(*)")) return [{ count: provider === "neon" ? 0 : 1, max_updated: null }];
    return [];
  }, { unsafe: async () => { calls.push({ provider, sql: "DDL" }); } });
  const exports = {};
  const env = { getSupabaseUrl: () => supabase ? "postgres://supabase" : null, getNeonUrl: () => neon ? "postgres://neon" : null };
  const require = name => {
    if (name === "@neondatabase/serverless") return { neon: () => client("neon") };
    if (name === "postgres") return { default: () => client("supabase") };
    if (name === "@/lib/env") return env;
    if (name === "@/lib/premium-catalog-sync") return { mutatePremiumCatalog: mutation => mutation() };
    if (name === "next/cache") return { revalidateTag() {} };
    return {};
  };
  const js = ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  new Function("require", "exports", "process", "console", js)(require, exports, { env: {} }, { warn() {} });
  return { db: exports, calls };
}
const payload = { deviceId: "and_0123456789abcdef", platform: "android", appVersion: "1.3.0" };

test("heartbeats write only Supabase and registration reads the same authority", async () => {
  const { db, calls } = load();
  await db.recordClientHeartbeat(payload);
  await db.queryDeviceRead`SELECT 1 FROM client_devices`;
  assert.deepEqual(calls.map(c => c.provider), ["supabase", "supabase"]);
  await db.recordClientHeartbeat(payload);
  assert.equal(calls.length, 2, "successful heartbeat remains debounced");
});
test("a failed heartbeat is retryable, and registration never reads a stale replica", async () => {
  const { db, calls } = load({ failDevice: true });
  assert.equal(await db.recordClientHeartbeat(payload), false);
  assert.equal(await db.recordClientHeartbeat(payload), false);
  assert.deepEqual(calls.map(c => c.provider), ["supabase", "supabase"]);
});
test("Neon-only installations retain device support", async () => {
  const { db, calls } = load({ supabase: false });
  await db.recordClientHeartbeat(payload);
  await db.queryDeviceRead`SELECT 1 FROM client_devices`;
  assert.deepEqual(calls.map(c => c.provider), ["neon", "neon"]);
});

test("a direct observation bypasses heartbeat debounce without clearing saved geo on ordinary updates", async () => {
  const { db, calls } = load();
  await db.recordClientHeartbeat(payload);
  await db.recordClientHeartbeat({ ...payload, directLocation: { ip: "203.0.113.7", country: "IR" } });
  assert.equal(calls.length, 2);
  assert.match(calls[1].sql, /last_direct_ip = COALESCE\(EXCLUDED.last_direct_ip, client_devices.last_direct_ip\)/);
  assert.match(calls[1].sql, /OR EXCLUDED.location_at IS NOT NULL/);
});

test("analytics returns the last direct address and counts countries within the active observation window", async () => {
  const at = "2026-12-18T12:00:00.000Z";
  const { db, calls } = load({ resultFor: sql => {
    if (sql.includes("last_direct_country AS country")) return [{ country: "IR", devices: 7 }];
    if (sql.includes("SELECT device_id, platform")) return [{ device_id: payload.deviceId, platform: "android", app_version: "1.3.4", first_seen: at, last_seen: at, last_direct_ip: "203.0.113.7", last_direct_country: "IR", location_at: at }];
    if (sql.includes("AS total")) return [{ platform: "android", total: 7, active_24h: 7, active_7d: 7, active_30d: 7 }];
    return [];
  } });
  const report = await db.getClientAnalytics({ platform: "android" });
  assert.deepEqual(report.countries, [{ country: "IR", devices: 7 }]);
  assert.equal(report.recentDevices[0].directIp, "203.0.113.7");
  assert.equal(report.recentDevices[0].country, "IR");
  assert.equal(report.recentDevices[0].locationAt, at);
  const countryQuery = calls.find(call => call.sql.includes("last_direct_country AS country")).sql;
  assert.match(countryQuery, /last_seen >= NOW\(\) - INTERVAL '30 days' AND location_at >= NOW\(\) - INTERVAL '30 days'/);
  assert.match(countryQuery, /LOWER\(platform\)/);
  assert.match(countryQuery, /GROUP BY last_direct_country ORDER BY devices DESC, country LIMIT 10/);
});
test("status checks do not mutate databases even when catalog counts differ", async () => {
  const { db, calls } = load();
  const status = await db.getDatabaseStatus();
  assert.notEqual(status.neon.serverCount, status.supabase.serverCount);
  assert.equal(calls.length, 4);
  assert.ok(calls.every(c => /^\s*SELECT/.test(c.sql)));
});
test("catalog edits still mirror to both providers", async () => {
  const { db, calls } = load();
  await db.queryWrite`UPDATE vpn_servers SET name = ${"changed"}`;
  assert.deepEqual(calls.map(c => c.provider).sort(), ["neon", "supabase"]);
});

test("catalog writes require the authority; replica failure cannot roll back an authoritative write", async () => {
  const unavailable = load({ failCatalogProvider: "supabase" });
  await assert.rejects(unavailable.db.queryWrite`UPDATE vpn_servers SET name = ${"changed"}`, /catalog authority offline/);
  assert.deepEqual(unavailable.calls.map(c => c.provider), ["supabase"]);
  const replicaOffline = load({ failCatalogProvider: "neon" });
  await replicaOffline.db.queryWrite`UPDATE vpn_servers SET name = ${"changed"}`;
  assert.deepEqual(replicaOffline.calls.map(c => c.provider), ["supabase", "neon"]);
});

test("Premium reconciliation never substitutes a stale replica for its catalog authority", async () => {
  const { db, calls } = load({ failCatalogProvider: "supabase" });
  await assert.rejects(db.listPremiumCatalogSource(), /catalog authority offline/);
  assert.deepEqual(calls.map(c => c.provider), ["supabase"]);
});
