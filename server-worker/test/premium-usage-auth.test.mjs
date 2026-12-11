import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHash, createPublicKey, verify, generateKeyPairSync, sign, randomBytes } from "node:crypto";

// Execute the real route, access guard, proof verification and accounting body.
// SQL is a deterministic simulation; this does not verify real DB concurrency.
const read = file => readFile(new URL(`../../src/${file}`, import.meta.url), "utf8");
const js = source => stripTypeScriptTypes(source.replace(/^import .*;\r?\n/gm, "").replaceAll("export ", ""));
const proof = js(await read("lib/premium-proof.ts"));
const accessSource = await read("lib/premium-access.ts");
const access = js(accessSource.slice(accessSource.indexOf("export async function enforcePremiumAccess(")));
const route = js(await read("app/api/premium/[operation]/route.ts"));
const bounded = js(await read("lib/bounded-body.ts"));
const service = await read("lib/premium-service.ts");
const accounting = js(service.slice(service.indexOf("export async function reportPremiumUsage(")));
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const otherKeys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const canonical = pair => {
  const { kty, crv, x, y } = pair.publicKey.export({ format: "jwk" });
  return JSON.stringify({ kty, crv, x, y });
};
const id = "12345678-1234-1234-1234-123456789abc";

function harness({ blocked = false, accessBlocked = false, registered = true, enrolled = true, revoked = false,
  expired = false, binding = "sub", concurrentBlock = false, concurrentKey = false, accessOutage = false, rateLimited = false, platform = "android" } = {}) {
  const state = { blocked, accessBlocked, registered, enrolled, binding, used: 0n, highWater: 0n,
    proofReads: 0, credentialCalls: 0, recoveryCalls: 0, queries: [], nonces: new Set(),
    owner: platform === "windows" ? "win_0123456789abcdef0123456789abcdef" : "and_0123456789abcdef" };
  let api;
  const sql = async (strings, ...values) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    state.queries.push(q);
    if (q.startsWith("SELECT 1 FROM premium_access_blocks")) {
      if (accessOutage) throw new Error("access database unavailable");
      return state.accessBlocked ? [{}] : [];
    }
    if (q.startsWith("SELECT * FROM premium_devices")) {
      state.proofReads++;
      if (state.proofReads === 2 && concurrentBlock) state.blocked = true;
      return state.enrolled ? [{ public_key: state.proofReads === 2 && concurrentKey ? "changed-key" : canonical(keys),
        platform, blocked_at: state.blocked ? "blocked" : null, active_subscription: binding }] : [];
    }
    if (q.startsWith("INSERT INTO premium_request_limits")) return [{ hits: rateLimited ? 1000 : 1 }];
    if (q.startsWith("INSERT INTO premium_nonces")) {
      const nonceKey = values.slice(0, 2).join(":");
      if (state.nonces.has(nonceKey)) return [];
      state.nonces.add(nonceKey);
      return [{ nonce: values[1] }];
    }
    if (q.startsWith("INSERT INTO premium_devices")) { state.enrolled = true; return []; }
    if (q.startsWith("UPDATE premium_devices SET blocked_at")) { state.blocked = true; return []; }
    if (q.startsWith("UPDATE premium_subscriptions SET revoked_at") || q.startsWith("INSERT INTO premium_security_logs")) return [];
    if (q.startsWith("UPDATE premium_devices SET device_id") || q.startsWith("DELETE FROM premium_nonces")) return [];
    if (q.startsWith("SELECT * FROM premium_usage_sessions")) {
      return values[0] === id && values[1] === api.digest(state.owner) ? [{ subscription_id: "sub", server_id: "server", reported_bytes: state.highWater }] : [];
    }
    if (q.startsWith("SELECT active_subscription")) return state.blocked && q.includes("blocked_at IS NULL") ? [] : [{ active_subscription: binding, blocked_at: state.blocked ? "blocked" : null }];
    if (q.startsWith("UPDATE premium_subscriptions")) {
      assert.equal(values[2], "sub", "settlement may only charge the original subscription");
      state.used += BigInt(values[0]);
      return [{ reference: "SUB-original" }];
    }
    if (q.startsWith("UPDATE premium_usage_sessions")) {
      state.highWater = state.highWater > BigInt(values[0]) ? state.highWater : BigInt(values[0]);
      return [{ reported_bytes: state.highWater }];
    }
    if (q.startsWith("SELECT subscription_id, server_id")) return [{ subscription_id: "sub", server_id: "server" }];
    if (q.startsWith("SELECT id FROM premium_servers")) return [{ id: "server" }];
    throw new Error(`Unexpected SQL: ${q}`);
  };
  sql.begin = async fn => {
    const before = { used: state.used, highWater: state.highWater };
    try { return await fn(sql); }
    catch (error) { Object.assign(state, before); throw error; }
  };
  const account = async () => {
    const active = Boolean(binding && !state.blocked && !revoked && !expired);
    return { active, blocked: state.blocked, reference: active ? binding === "sub" ? "SUB-original" : "SUB-current" : null,
      remainingMs: active ? 3600_000 : 0, trialAvailable: false, trafficLimit: 1000, usedBytes: Number(state.used),
      expiresAt: active ? new Date(Date.now() + 3600_000).toISOString() : null };
  };
  const denyCredential = async () => { state.credentialCalls++; throw new Error("Unexpected credential issuance"); };
  const recover = async () => { state.recoveryCalls++; return account(); };
  const block = async () => { state.blocked = true; state.accessBlocked = true; };
  api = new Function("createHash", "createPublicKey", "verify", "premiumDb", "ensurePremiumSchema", "queryDeviceRead", "premiumSourceIp",
    "blockPremiumRequest", "premiumAccount", "logoutPremium", "premiumLease", "premiumAutoSession", "premiumPingCatalog", "premiumPingLeases", "premiumPreviews", "recoverPremium", "redeemPremium",
    `${proof}\n${access}\n${bounded}\n${accounting}\n${route}\nreturn { POST, GET, digest, authenticatePremium };`)(
    createHash, createPublicKey, verify, () => sql, async () => {}, async () => state.registered ? [{}] : [],
    () => "203.0.113.1", block, account, ...Array(6).fill(denyCredential), recover, denyCredential);
  const enrolledPlatform = platform;
  function request({ operation = "usage", pair = keys, device = state.owner, marker = "astro-premium-v1", platform = enrolledPlatform,
    body = JSON.stringify({ sessionId: id, totalBytes: 100 }), signedBody = body, time = String(Date.now()),
    nonce = randomBytes(24).toString("base64url"), corrupt = false, legacy = false, method = "POST" } = {}) {
    const fields = ["astro-premium-v1", method, `/api/premium/${operation}`, device, platform];
    if (legacy) fields.push("1.3.4");
    fields.push(marker, time, nonce, api.digest(signedBody));
    const signature = sign("sha256", Buffer.from(fields.join("\n")), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return new Request(`https://example.test/api/premium/${operation}`, { method, ...(method === "POST" ? { body } : {}), headers: {
      "x-astro-device": device, "x-astro-platform": platform, "x-astro-premium": marker, "x-astro-version": "1.3.4",
      "x-astro-time": time, "x-astro-nonce": nonce, "x-astro-key": Buffer.from(canonical(pair)).toString("base64url"),
      "x-astro-signature": corrupt ? "A".repeat(86) : signature,
    } });
  }
  const post = request => api.POST(request, { params: Promise.resolve({ operation: new URL(request.url).pathname.split("/").at(-1) }) });
  return { ...api, state, request, post };
}

test("HTTP recovery rejects replacement keys for enrolled Android and Windows identities without unlocking credentials or banning the device", async () => {
  for (const platform of ["android", "windows"]) {
    for (const claimedPlatform of ["android", "windows"]) {
      const h = harness({ platform });
      // Windows enrollment accepts this ID format too. Let either header pass
      // the format guard so authentication must use the stored enrollment.
      h.state.owner = "and_0123456789abcdef";
      const response = await h.post(h.request({ operation: "recover", body: "{}", pair: otherKeys, platform: claimedPlatform }));
      assert.equal(response.status, 403);
      assert.equal((await response.json()).code, "device_changed");
      assert.equal(h.state.recoveryCalls, 0);
      assert.equal(h.state.blocked, false);
      assert.equal(h.state.accessBlocked, false);
      assert.ok(!h.state.queries.some(q => /^(UPDATE|INSERT INTO premium_devices)/.test(q)));
      const lease = await h.post(h.request({ operation: "lease", pair: otherKeys, platform: claimedPlatform }));
      assert.equal(lease.status, 403);
      assert.equal((await lease.json()).code, "device_changed");
      assert.equal(h.state.credentialCalls, 0);
      assert.equal((await h.post(h.request({ operation: "account", body: "{}" }))).status, 200, "the original pinned key remains usable");
    }
  }
});

test("HTTP recovery still reaches binding recovery with the original pinned key", async () => {
  for (const platform of ["android", "windows"]) {
    const h = harness({ platform, binding: null });
    const response = await h.post(h.request({ operation: "recover", body: "{}" }));
    assert.equal(response.status, 200);
    assert.equal(h.state.recoveryCalls, 1);
    assert.equal(h.state.credentialCalls, 0);
    assert.equal(h.state.blocked, false);
    assert.ok(!h.state.queries.some(q => q.startsWith("UPDATE premium_devices SET public_key")));
  }
});

test("HTTP historical usage settles after block, revoke, expiry, logout or rebind without renewal", async () => {
  for (const options of [{ blocked: true }, { accessBlocked: true }, { blocked: true, accessBlocked: true },
    { registered: false }, { revoked: true }, { expired: true }, { binding: null }, { binding: "other" }, { concurrentBlock: true }]) {
    const h = harness(options);
    const response = await h.post(h.request());
    assert.equal(response.status, 200, JSON.stringify(options));
    assert.equal(response.headers.get("cache-control"), "no-store, private");
    const result = await response.json();
    assert.deepEqual(result.usageAcknowledgement, { sessionId: id, totalBytes: 100, subscriptionReference: "SUB-original" });
    assert.equal(h.state.used, 100n);
    assert.equal(result.expiresAt, null);
    assert.equal(result.subscriptionExpiresAt, null);
    assert.equal(result.subscriptionRemainingMs, 0);
    assert.equal(result.remainingBytes, 0);
    assert.equal(result.account.active, options.binding === "other");
    assert.equal(h.state.credentialCalls, 0);
    assert.ok(!h.state.queries.some(q => q.startsWith("INSERT INTO premium_devices") || q.startsWith("UPDATE premium_devices SET public_key")));
  }
});

test("ordinary active HTTP usage retains bounded renewal and accepts legacy proofs", async () => {
  for (const legacy of [false, true]) {
    const h = harness();
    const result = await (await h.post(h.request({ legacy }))).json();
    assert.equal(result.usageAcknowledgement.totalBytes, 100);
    assert.equal(result.account.active, true);
    assert.equal(result.remainingBytes, 900);
    assert.ok(Date.parse(result.expiresAt) > Date.now());
    assert.ok(Date.parse(result.expiresAt) <= Date.now() + 20 * 60_000);
  }
});

test("usage exception retains pinned-key, signature, body, timestamp, protocol and same-device enforcement", async () => {
  for (const [options, requestOptions, status, code] of [
    [{ enrolled: false }, {}, 403, "identity_rejected"], [{}, { pair: otherKeys }, 403, "device_changed"],
    [{ concurrentKey: true }, {}, 403, "identity_rejected"], [{}, { corrupt: true }, 401, "bad_proof"],
    [{}, { signedBody: "{}" }, 401, "bad_proof"], [{}, { time: String(Date.now() - 120_000) }, 401, "bad_proof"],
    [{}, { marker: "invalid" }, 403, "bad_protocol"], [{}, { platform: "linux" }, 403, "bad_protocol"],
    [{}, { device: "not-an-android-id" }, 401, "bad_proof"],
    [{}, { body: JSON.stringify({ sessionId: "00000000-0000-0000-0000-000000000000", totalBytes: 100 }) }, 404, "unknown_session"],
    [{}, { body: JSON.stringify({ sessionId: id, totalBytes: -1 }) }, 400, "invalid_usage"],
  ]) {
    const h = harness({ ...options, accessBlocked: true });
    const response = await h.post(h.request(requestOptions));
    assert.equal(response.status, status, JSON.stringify(requestOptions));
    const result = await response.json();
    assert.equal(result.code, code);
    assert.equal(result.usageAcknowledgement, undefined);
    assert.equal(h.state.used, 0n);
  }
  const h = harness({ accessBlocked: true });
  h.state.owner = "and_1111111111111111";
  const response = await h.post(h.request({ device: "and_0123456789abcdef" }));
  assert.equal(response.status, 404, "a valid key cannot submit another device's session");
  assert.equal(h.state.used, 0n);
});

test("blocked usage rejects proof replay; a fresh idempotent retry can recover its receipt", async () => {
  const h = harness({ accessBlocked: true });
  const request = h.request();
  const replay = request.clone();
  assert.equal((await h.post(request)).status, 200);
  const response = await h.post(replay);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "replayed");
  assert.equal((await h.post(h.request())).status, 200);
  assert.equal(h.state.used, 100n);
});

test("usage-only exception cannot enroll, recover keys, issue credentials or bypass access failures", async () => {
  for (const options of [{ accessBlocked: true }, { blocked: true }]) {
    for (const operation of ["lease", "ping-leases", "auto-session", "ping-catalog", "previews", "trial", "redeem", "recover", "account", "logout"]) {
      const h = harness(options);
      const response = await h.post(h.request({ operation }));
      assert.equal(response.status, 403, `${JSON.stringify(options)} ${operation}`);
      assert.equal(h.state.credentialCalls, 0);
      assert.equal(h.state.used, 0n);
    }
  }
  const h = harness({ accessOutage: true });
  assert.equal((await h.post(h.request())).status, 503);
  assert.equal(h.state.used, 0n);
  assert.equal(h.state.blocked, false);
  const get = harness({ accessBlocked: true });
  assert.equal((await get.GET(get.request({ method: "GET" }))).status, 403);
  assert.equal(get.state.used, 0n);
  const limited = harness({ accessBlocked: true, rateLimited: true });
  assert.equal((await limited.post(limited.request())).status, 429);
  assert.equal(limited.state.used, 0n);
  const oversized = harness({ accessBlocked: true });
  assert.equal((await oversized.post(oversized.request({ body: " ".repeat(16_385) }))).status, 413);
  assert.equal(oversized.state.used, 0n);
  const wrongRoute = harness({ blocked: true });
  await assert.rejects(wrongRoute.authenticatePremium(wrongRoute.request({ operation: "lease" }), JSON.stringify({ sessionId: id, totalBytes: 100 }),
    { settleUsage: true }), error => error.code === "device_blocked");
  const changed = harness({ blocked: true });
  await assert.rejects(changed.authenticatePremium(changed.request({ pair: otherKeys }), JSON.stringify({ sessionId: id, totalBytes: 100 }),
    { settleUsage: true, recover: true }), error => error.code === "device_changed");
});
