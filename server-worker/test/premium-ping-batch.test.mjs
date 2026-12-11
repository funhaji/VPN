import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { randomUUID, createHash } from "node:crypto";
const digest = value => createHash("sha256").update(value).digest("base64url");

const source = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const functions = stripTypeScriptTypes(source.slice(source.indexOf("export async function premiumPingLeases"),
  source.indexOf("// Cumulative app-reported tunnel bytes")).replaceAll("export ", ""));
class PremiumError extends Error { constructor(message, status, code) { super(message); Object.assign(this, { status, code }); } }
function fixture(count, failure) {
  const rows = Array.from({ length: count }, () => ({ id: randomUUID(), name: "test", country: "DE", config_json: '"fixture"' })).sort((a, b) => a.id.localeCompare(b.id));
  const queries = [];
  const sql = (strings, ...args) => {
    if (!strings.raw) return strings; // postgres.js IN-list builder
    const query = strings.join("?");
    queries.push(query);
    if (query.includes("AS subscription_id")) return failure === "inactive" ? [] : [{ subscription_id: "sub" }];
    if (query.includes("SELECT active_subscription")) return failure === "inactive" ? [] : [{ active_subscription: failure === "rebound" ? "other" : "sub" }];
    if (query.includes("FROM premium_subscriptions")) return failure === "revoked" ? [] : [{ expires_at: new Date(Date.now() + 60_000), traffic_limit: 10, used_bytes: 1 }];
    if (query.includes("FROM premium_servers")) {
      if (failure === "disabled" && query.includes("FOR SHARE")) return [];
      return query.includes("id >") ? rows.filter(row => row.id > args[0]).slice(0, 2049) : rows;
    }
    if (query.includes("INSERT INTO premium_usage_sessions")) { if (query.includes("jsonb_to_recordset")) assert.equal(args[2].length, rows.length); return []; }
    assert.fail(query);
  };
  sql.begin = fn => fn(sql);
  sql.json = rows => rows;
  const api = new Function("digest", "premiumDb", "PremiumError", "randomUUID", "decryptConfig", "detectProfileMetadata", "buildRuntimeProfile",
    `${functions};return { premiumPingLeases, premiumPingCatalog, premiumAutoSession };`)(digest, () => sql, PremiumError, randomUUID, x => x, rawConfig => ({ rawConfig, protocol: "vless" }),
      () => ({ supported: true, engine: "xray", outbound: { type: "vless" } }));
  return { ...api, rows, queries };
}

test("auto promotion reuses prepared profile with one fresh accounted session and no credential response", async () => {
  const f = fixture(1);
  const ordinary = await f.premiumPingCatalog("device");
  assert.equal(ordinary.servers[0].probe.rawConfig, undefined);
  const auto = await f.premiumPingCatalog("device", undefined, true);
  const probe = auto.servers[0].probe;
  assert.equal(probe.rawConfig, "fixture");
  assert.equal(probe.configRevision, digest(f.rows[0].config_json));
  f.queries.length = 0;
  const first = await f.premiumAutoSession("device", f.rows[0].id, probe.configRevision);
  const second = await f.premiumAutoSession("device", f.rows[0].id, probe.configRevision);
  assert.notEqual(first.id, second.id);
  assert.equal(f.queries.length, 8, "3 authorization SELECTs and 1 session INSERT per connection");
  assert.equal(first.rawConfig, undefined);
  assert.equal(first.runtimeProfile, undefined);
  assert.ok(first.leaseRemainingMs > 0);
  for (const failure of ["inactive", "revoked", "disabled"]) {
    const rejected = fixture(1, failure);
    await assert.rejects(rejected.premiumAutoSession("device", rejected.rows[0].id, probe.configRevision));
    assert.ok(!rejected.queries.some(q => q.includes("INSERT")));
  }
  f.rows[0].config_json = '"changed"';
  f.queries.length = 0;
  await assert.rejects(f.premiumAutoSession("device", f.rows[0].id, probe.configRevision), e => e.code === "server_changed");
  assert.ok(!f.queries.some(q => q.includes("INSERT")));
});

test("legacy batch validates inputs and preserves individual accounted lease responses in six statements", async () => {
  const f = fixture(64);
  const ids = f.rows.map(row => row.id);
  for (const input of [[], [...ids, randomUUID()], [ids[0], ids[0]], ["bad"], null])
    await assert.rejects(f.premiumPingLeases("device", input), e => e.status === 400);
  assert.equal(f.queries.length, 0);
  const { results } = await f.premiumPingLeases("device", ids);
  assert.deepEqual(results.map(row => row.serverId), ids);
  assert.equal(new Set(results.map(row => row.lease.id)).size, 64);
  assert.ok(results.every(row => row.lease.rawConfig === "fixture" && row.lease.leaseRemainingMs > 0));
  assert.equal(f.queries.length, 6);
});
test("legacy issuance rejects rebinding, revocation or disabled prepared targets", async () => {
  for (const failure of ["inactive", "rebound", "revoked", "disabled"]) {
    const f = fixture(3, failure);
    await assert.rejects(f.premiumPingLeases("device", f.rows.map(row => row.id)), PremiumError);
    assert.ok(!f.queries.some(q => q.includes("INSERT")));
  }
});
test("probe catalog has constant query count, compact rows, no session writes, and bounded response", async () => {
  for (const count of [0, 64, 130]) {
    const f = fixture(count);
    if (count) f.rows[0].config_json = "invalid";
    const { servers, remainingMs } = await f.premiumPingCatalog("device");
    assert.equal(servers.length, count);
    assert.ok(remainingMs > 0 && remainingMs <= 60_000);
    if (count) { assert.equal(servers[0].probe, null); assert.deepEqual(Object.keys(servers[1]), ["id", "name", "country", "probe"]); }
    assert.equal(f.queries.length, 3);
    assert.ok(f.queries.every(q => q.includes("FOR SHARE")));
  }
  const oversized = fixture(2049);
  const first = await oversized.premiumPingCatalog("device");
  assert.equal(first.servers.length, 2048);
  assert.equal(first.next, first.servers.at(-1).id);
  const last = await oversized.premiumPingCatalog("device", first.next);
  assert.deepEqual(last.servers.map(row => row.id), [oversized.rows.at(-1).id]);
  assert.equal(last.next, null);
  const wide = fixture(2);
  wide.rows[1].name = "w".repeat(4_000_000);
  assert.equal((await wide.premiumPingCatalog("device")).next, wide.rows[0].id);
  await assert.rejects(wide.premiumPingCatalog("device", wide.rows[0].id), e => e.status === 413);
  for (const failure of ["inactive", "revoked"]) {
    const f = fixture(2, failure);
    await assert.rejects(f.premiumPingCatalog("device"), e => e.status === 403);
    assert.ok(!f.queries.some(q => q.includes("FROM premium_servers")));
  }
});
test("native first-page payload omits the cursor and subsequent pages use the returned cursor", async () => {
  const f = fixture(2049);
  const firstPayload = JSON.parse('{}');
  const first = await f.premiumPingCatalog("device", firstPayload.after);
  assert.equal(first.servers.length, 2048);
  const nextPayload = JSON.parse(JSON.stringify({ after: first.next }));
  const next = await f.premiumPingCatalog("device", nextPayload.after);
  assert.deepEqual(next.servers.map(row => row.id), [f.rows.at(-1).id]);
  assert.equal(next.next, null);
});

test("catalog validates cursors before database access and counts UTF-8 response bytes", async () => {
  const f = fixture(2);
  for (const after of [null, "", "not-a-uuid", {}, 12])
    await assert.rejects(f.premiumPingCatalog("device", after), e => e.status === 400);
  assert.equal(f.queries.length, 0);
  f.rows[0].name = "🌐".repeat(550_000);
  f.rows[1].name = f.rows[0].name;
  const first = await f.premiumPingCatalog("device");
  assert.equal(first.servers.length, 1);
  assert.equal(first.next, f.rows[0].id);
  assert.ok(Buffer.byteLength(JSON.stringify(first)) < 4_000_000);
  const last = await f.premiumPingCatalog("device", first.next);
  assert.equal(last.servers.length, 1);
  assert.equal(last.next, null);
});
test("both batch operations run after authentication with shared rate limiting and no-store responses", async () => {
  const route = await readFile(new URL("../../src/app/api/premium/[operation]/route.ts", import.meta.url), "utf8");
  for (const op of ["ping-catalog", "ping-leases"]) {
    const branch = route.indexOf(`if (operation === "${op}")`);
    assert.ok(branch > route.indexOf("await authenticatePremium(request"));
    assert.match(route.slice(branch, branch + 200), /premiumRateLimit\(`ping-leases:\$\{deviceHash\}`, 8\)/);
  }
  assert.match(route, /"Cache-Control": "no-store, private"/);
});
