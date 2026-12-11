import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { randomUUID } from "node:crypto";

const source = async file => readFile(new URL(`../../src/lib/${file}.ts`, import.meta.url), "utf8");
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(code)).toString("base64")}`;
const countries = moduleUrl(await source("countries"));
const profileImport = moduleUrl((await source("profile-import")).replace('"@/lib/countries"', JSON.stringify(countries)));
const imports = await import(profileImport);
// Exercise the real catalog converters without loading Next's request/cache or DB runtime.
const converters = (await source("server-catalog")).split("type CatalogEntry =")[0].replace(/^import .*\r?\n/gm, "");
const { buildRuntimeProfile } = await import(moduleUrl(`import { jumpJumpProfile } from ${JSON.stringify(moduleUrl(await source("jumpjump")))};\nimport { parseWireGuardConf } from ${JSON.stringify(profileImport)};\n${converters}`));
const service = await source("premium-service");
const leaseBody = service.match(/export async function premiumLease\(deviceHash: string, serverId: string\) \{([\s\S]*?)\n\}/)?.[1];
assert.ok(leaseBody);
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const jsBody = stripTypeScriptTypes(`async function lease() {${leaseBody}\n}`).replace(/^async function lease\(\) \{/, "").replace(/\}\s*$/, "");
const leaseFor = new AsyncFunction("premiumDb", "premiumAccount", "PremiumError", "decryptConfig", "detectProfileMetadata", "buildRuntimeProfile", "randomUUID", "deviceHash", "serverId", jsBody);
class PremiumError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
const raw = "vless://12345678-1234-1234-1234-123456789abc@provider.example:443?security=tls&sni=provider.example&type=ws&path=%2Fvpn#Germany";
function harness({ config = raw, active = true, revoke = false, rebind = false, disabled = false, missing = false,
  changed = false, blocked = false, used = 100n, limit = 10000n, failCommit = false, expiry = Date.now() + 3600_000 } = {}) {
  let decrypts = 0;
  let inTransaction = false;
  const queries = [];
  const sessions = [];
  const encrypted = JSON.stringify({ encrypted: true });
  const db = async (strings, ...values) => {
    const query = strings.join("?");
    queries.push(query);
    if (query.includes("FOR SHARE")) assert.ok(inTransaction, "authorization locks must be inside the transaction");
    if (query.includes("premium_devices")) {
      assert.match(query, /blocked_at IS NULL/);
      return inTransaction && blocked ? [] : [{ active_subscription: inTransaction && rebind ? "other" : "sub" }];
    }
    if (query.includes("premium_subscriptions")) {
      assert.ok(inTransaction);
      assert.match(query, /revoked_at IS NULL[\s\S]*expires_at > NOW\(\)[\s\S]*used_bytes < traffic_limit FOR SHARE/);
      assert.equal(values[0], "sub");
      return revoke || expiry <= Date.now() || used >= limit ? [] : [{ reference: "SUB-test", expires_at: new Date(expiry), traffic_limit: limit, used_bytes: used }];
    }
    if (query.includes("SELECT * FROM premium_servers")) return missing ? [] : [{ config_json: encrypted }];
    if (query.includes("SELECT id, config_json FROM premium_servers")) {
      assert.ok(inTransaction);
      assert.match(query, /enabled = TRUE FOR SHARE/);
      return disabled ? [] : [{ id: "server", config_json: changed ? "changed-config" : encrypted }];
    }
    if (query.includes("INSERT INTO premium_usage_sessions")) {
      assert.ok(inTransaction, "session insertion must remain under authorization locks");
      assert.deepEqual(values.slice(1), ["device", "sub", "server"]);
      sessions.push(values);
      return [];
    }
    throw new Error(`Unexpected query: ${query}`);
  };
  db.begin = async fn => {
    assert.equal(inTransaction, false);
    inTransaction = true;
    try {
      const result = await fn(db);
      if (failCommit) throw new Error("commit failed");
      return result;
    } catch (error) {
      sessions.length = 0;
      throw error;
    } finally { inTransaction = false; }
  };
  return {
    run: () => leaseFor(() => db, async () => ({ active, reference: "SUB-test", trafficLimit: Number(limit), usedBytes: Number(used), expiresAt: new Date(expiry).toISOString() }), PremiumError,
      () => { decrypts++; return config; }, imports.detectProfileMetadata, buildRuntimeProfile, randomUUID, "device", "server"),
    queries, sessions,
    get decrypts() { return decrypts; },
  };
}

test("imported provider lease needs no controller and converts share links into a real outbound", async () => {
  const before = Date.now();
  const h = harness();
  const lease = await h.run();
  assert.equal(lease.rawConfig, raw);
  assert.equal(lease.runtimeProfile.supported, true);
  assert.equal(lease.runtimeProfile.outbound.server, "provider.example");
  assert.equal(lease.runtimeProfile.outbound.uuid, "12345678-1234-1234-1234-123456789abc");
  assert.ok(Date.parse(lease.expiresAt) > before);
  // Imported credentials have a five-minute app lease, bounded by the plan.
  assert.ok(Date.parse(lease.expiresAt) <= Date.now() + 5 * 60_000);
  assert.equal(lease.accountingReference, "SUB-test");
  assert.equal(lease.remainingBytes, 9900);
  assert.equal(h.sessions.length, 1);
  assert.equal(h.sessions[0][0], lease.id);
  const locks = h.queries.filter(query => query.includes("FOR SHARE"));
  assert.equal(locks.length, 3);
  for (const [index, table] of ["premium_devices", "premium_subscriptions", "premium_servers"].entries()) assert.ok(locks[index].includes(table));
  assert.doesNotMatch(service, /PREMIUM_CONTROLLER_|\/v1\/leases/);
});
test("imported sing-box JSON retains provider credentials in the authorized lease", async () => {
  const config = JSON.stringify({ type: "trojan", server: "provider.example", server_port: 443, password: "provider-secret", tls: { enabled: true } });
  const lease = await harness({ config }).run();
  assert.equal(lease.runtimeProfile.outbound.password, "provider-secret");
  assert.equal(lease.runtimeProfile.outbound.tag, "proxy");
});
test("imported Xray JSON is converted and JumpJump retains its isolated runtime", async () => {
  const xray = JSON.stringify({ outbounds: [{ protocol: "vless", settings: { vnext: [{ address: "provider.example", port: 443, users: [{ id: "12345678-1234-1234-1234-123456789abc", encryption: "none" }] }] } }] });
  assert.equal((await harness({ config: xray }).run()).runtimeProfile.outbound.server, "provider.example");
  const jumpjump = JSON.stringify({ provider: "jumpjump", version: 1, outbound: { tag: "primary", protocol: "vless", settings: {}, proxySettings: { tag: "detour" } }, extra_outbounds: [{ tag: "detour", protocol: "freedom", settings: {} }] });
  assert.equal((await harness({ config: jumpjump }).run()).runtimeProfile.engine, "xray-jumpjump");
});
test("imported lease expires no later than the subscription", async () => {
  const expiry = Date.now() + 5000;
  assert.equal(Date.parse((await harness({ expiry }).run()).expiresAt), expiry);
});
test("inactive subscribers and missing servers never decrypt provider credentials", async () => {
  for (const options of [{ active: false }, { missing: true }]) {
    const h = harness(options);
    await assert.rejects(h.run(), error => [403, 404].includes(error.status));
    assert.equal(h.decrypts, 0);
  }
});
test("revocation, rebinding and server disable during preparation prevent credential release", async () => {
  for (const [options, status, code] of [[{ revoke: true }, 403], [{ rebind: true }, 403], [{ blocked: true }, 403],
    [{ disabled: true }, 409, "server_changed"], [{ changed: true }, 409, "server_changed"],
    [{ used: 10000n }, 403], [{ used: 0n, limit: 0n }, 403], [{ expiry: Date.now() - 1 }, 403]]) {
    const h = harness(options);
    await assert.rejects(h.run(), error => error.status === status && (!code || error.code === code));
    assert.equal(h.sessions.length, 0);
    assert.equal(h.decrypts, 1, "stale initial authorization must be rechecked after preparation");
  }
});
test("failed lease transaction cannot publish credentials or retain its session", async () => {
  const h = harness({ failCommit: true });
  await assert.rejects(h.run(), /commit failed/);
  assert.equal(h.sessions.length, 0);
});
test("unsupported imported profiles fail clearly instead of returning unusable credentials", async () => {
  await assert.rejects(harness({ config: "not a supported provider config" }).run(), error => error.status === 422 && error.code === "unsupported_profile");
});
