import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHash, createPublicKey, verify, generateKeyPairSync, sign, randomBytes, webcrypto } from "node:crypto";

// Real route/access/proof code and real signatures. The serialized SQL simulation
// verifies transaction boundaries/rollback, not PostgreSQL's lock implementation.
const read = path => readFile(new URL(`../../src/${path}`, import.meta.url), "utf8");
const js = source => stripTypeScriptTypes(source.replace(/^import .*;\r?\n/gm, "").replaceAll("export ", ""));
const proof = js(await read("lib/premium-proof.ts"));
const migration = js(await read("lib/premium-migration.ts"));
const route = js(await read("app/api/premium/[operation]/route.ts"));
const bounded = js(await read("lib/bounded-body.ts"));
const accessSource = await read("lib/premium-access.ts");
const access = js(accessSource.slice(accessSource.indexOf("export async function enforcePremiumAccess(")));
const service = await read("lib/premium-service.ts");
const accounting = js(service.slice(service.indexOf("export async function reportPremiumUsage(")));
const pair = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const old = pair(), native = pair(), other = pair();
const jwk = key => {
  const { kty, crv, x, y } = key.publicKey.export({ format: "jwk" });
  return { kty, crv, x, y };
};
const canonical = key => JSON.stringify(jwk(key));
const hash = text => createHash("sha256").update(text).digest("base64url");
const b64 = text => Buffer.from(text).toString("base64url");
const signature = (key, text) => sign("sha256", Buffer.from(text), { key: key.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
const path = "/api/premium/migrate-native";
const owner = "and_0123456789abcdef";
const sessionId = "12345678-1234-1234-1234-123456789abc";
const oldMessage = proposal => ["astro-premium-native-migration-v1", "authorize-old-key", "https://astrovpn.vercel.app", "POST", path, hash(Buffer.from(proposal, "base64url"))].join("\n");

function proposal({ from = old, to = native, fields = {} } = {}) {
  const issuedAt = String(Date.now() - 1000);
  return b64(JSON.stringify({ version: 1, migrationId: randomBytes(24).toString("base64url"), deviceId: owner,
    platform: "android", oldKeyFingerprint: hash(canonical(from)), newKeyFingerprint: hash(canonical(to)),
    issuedAt, expiresAt: String(Number(issuedAt) + 120_000), ...fields }));
}

function wire({ from = old, to = native, encoded = proposal({ from, to }), data = {}, headers = {}, body: override,
  operation = "migrate-native", method = "POST", signedBody } = {}) {
  const body = override ?? JSON.stringify({ proposal: encoded, oldPublicKey: jwk(from), oldSignature: signature(from, oldMessage(encoded)), ...data });
  const h = new Headers({ "x-astro-device": owner, "x-astro-platform": "android", "x-astro-premium": "astro-premium-v1",
    "x-astro-time": String(Date.now()), "x-astro-nonce": randomBytes(24).toString("base64url"), "x-astro-key": b64(canonical(to)), ...headers });
  const message = ["astro-premium-v1", method, `/api/premium/${operation}`, h.get("x-astro-device"), h.get("x-astro-platform"),
    h.get("x-astro-premium"), h.get("x-astro-time"), h.get("x-astro-nonce"), hash(signedBody ?? body)].join("\n");
  if (!h.has("x-astro-signature")) h.set("x-astro-signature", signature(to, message));
  return new Request(`https://example.test/api/premium/${operation}`, { method, headers: h, ...(method === "POST" ? { body } : {}) });
}

function harness({ enrolled = true, platform = "android", blocked = false, accessBlocked = false, registered = true, accessOutage = false,
  active = null, failAt = null, casMiss = false } = {}) {
  const state = { device: enrolled ? { device_hash: hash(owner), device_id: owner, public_key: canonical(old), platform,
    blocked_at: blocked ? "blocked" : null, active_subscription: active, trial_claimed_at: "original-trial", created_at: "original-date" } : null,
    redemptions: [{ subscription_id: "original", device_hash: hash(owner) }],
    subscription: { id: "original", used_bytes: 17n, activated_at: "activation", expires_at: "expiry", revoked_at: "revoked" },
    session: { id: sessionId, device_hash: hash(owner), subscription_id: "original", reported_bytes: 17n, server_id: "server" },
    locks: [], nonces: new Set(), bans: 0, queries: [], failAt, credentialCalls: 0 };
  const sql = async (strings, ...values) => {
    const q = strings.join("?").replace(/\s+/g, " ").trim();
    state.queries.push(q);
    if (q.startsWith("SELECT 1 FROM premium_access_blocks")) {
      if (accessOutage) throw new Error("access unavailable");
      return accessBlocked ? [{}] : [];
    }
    if (q.startsWith("INSERT INTO premium_request_limits")) return [{ hits: 1 }];
    if (q.startsWith("SELECT * FROM premium_devices")) return state.device ? [{ ...state.device }] : [];
    if (q.startsWith("SELECT detail FROM premium_security_logs")) {
      if (state.failAt === "marker-read") throw new Error("marker unavailable");
      return state.locks.map(detail => ({ detail }));
    }
    if (q.startsWith("INSERT INTO premium_nonces")) {
      const key = values.slice(0, 2).join(":");
      if (state.nonces.has(key)) return [];
      state.nonces.add(key);
      if (state.failAt === "nonce") throw new Error("nonce failure");
      return [{ nonce: values[1] }];
    }
    if (q.startsWith("UPDATE premium_devices SET public_key")) {
      assert.match(q, /AND public_key = \? AND platform = 'android' AND blocked_at IS NULL RETURNING public_key$/);
      if (casMiss || values[2] !== state.device.public_key) return [];
      state.device.public_key = values[0];
      if (state.failAt === "update") throw new Error("update failure");
      return [{ public_key: values[0] }];
    }
    if (q.startsWith("INSERT INTO premium_security_logs")) {
      assert.equal(values[1], "android_native_proof_locked_v1");
      state.locks.push(values[2]);
      if (state.failAt === "marker") throw new Error("marker failure");
      return [];
    }
    if (q.startsWith("INSERT INTO premium_devices") || q.startsWith("DELETE FROM premium_nonces")) return [];
    if (q.startsWith("UPDATE premium_devices SET device_id")) { state.device.device_id = values[0]; return []; }
    if (q.startsWith("SELECT * FROM premium_usage_sessions")) return values[0] === sessionId && values[1] === state.session.device_hash ? [{ ...state.session }] : [];
    if (q.startsWith("SELECT active_subscription")) return [{ ...state.device }];
    if (q.startsWith("SELECT subscription_id, server_id")) return [{ ...state.session }];
    if (q.startsWith("SELECT id FROM premium_servers")) return [{ id: "server" }];
    if (q.startsWith("UPDATE premium_subscriptions")) {
      assert.equal(values[2], "original");
      state.subscription.used_bytes += BigInt(values[0]);
      return [{ reference: "SUB-original" }];
    }
    if (q.startsWith("UPDATE premium_usage_sessions")) { state.session.reported_bytes = BigInt(values[0]); return [{ reported_bytes: state.session.reported_bytes }]; }
    throw new Error(`Unexpected SQL: ${q}`);
  };
  let tail = Promise.resolve();
  sql.begin = async fn => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    const before = structuredClone({ device: state.device, locks: state.locks, nonces: state.nonces, subscription: state.subscription, session: state.session });
    try {
      const result = await fn(sql);
      if (state.failAt === "commit") throw new Error("commit failure");
      return result;
    }
    catch (error) { Object.assign(state, before); throw error; }
    finally { release(); }
  };
  const account = async () => ({ active: false, reference: null, remainingMs: 0, trialAvailable: false, blocked: Boolean(state.device?.blocked_at) });
  const forbidden = async () => { state.credentialCalls++; throw new Error("unexpected entitlement operation"); };
  const api = new Function("createHash", "createPublicKey", "verify", "premiumDb", "ensurePremiumSchema", "queryDeviceRead", "premiumSourceIp", "blockPremiumRequest",
    "premiumAccount", "logoutPremium", "premiumLease", "premiumAutoSession", "premiumPingCatalog", "premiumPingLeases", "premiumPreviews", "recoverPremium", "redeemPremium",
    `${proof}\n${migration}\n${access}\n${bounded}\n${accounting}\n${route}\nreturn { POST, authenticatePremium };`)(
    createHash, createPublicKey, verify, () => sql, async () => {}, async () => registered ? [{}] : [], () => "203.0.113.1",
    async () => { state.bans++; }, account, ...Array(8).fill(forbidden));
  const post = req => api.POST(req, { params: Promise.resolve({ operation: new URL(req.url).pathname.split("/").at(-1) }) });
  return { state, post, api };
}

test("real WebCrypto old authorization plus new P1363 request migrates without touching account/history/usage", async () => {
  const h = harness();
  const before = structuredClone(h.state);
  const encoded = proposal();
  const key = await webcrypto.subtle.importKey("jwk", old.privateKey.export({ format: "jwk" }), { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
  const oldSignature = Buffer.from(await webcrypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, Buffer.from(oldMessage(encoded)))).toString("base64url");
  const response = await h.post(wire({ encoded, data: { oldSignature } }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { migrationId: JSON.parse(Buffer.from(encoded, "base64url")).migrationId, newKeyFingerprint: hash(canonical(native)), status: "migrated" });
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  assert.deepEqual(h.state.device, { ...before.device, public_key: canonical(native) });
  for (const field of ["redemptions", "subscription", "session"]) assert.deepEqual(h.state[field], before[field]);
  assert.equal(h.state.locks.length, 1);
  assert.equal(h.state.bans, 0);
  assert.equal(h.state.credentialCalls, 0);
  const mutations = h.state.queries.filter(q => /^(UPDATE|INSERT|DELETE)/.test(q));
  assert.ok(mutations.every(q => /^(INSERT INTO premium_(request_limits|nonces|security_logs)|UPDATE premium_devices SET public_key)/.test(q)));
  assert.ok(h.state.queries.some(q => q.endsWith("FOR UPDATE")));
});

test("same nonce replay fails; fresh retry of exact committed proposal acknowledges without second update", async () => {
  const h = harness();
  const encoded = proposal();
  const req = wire({ encoded }), replay = req.clone();
  assert.equal((await h.post(req)).status, 200);
  const denied = await h.post(replay);
  assert.equal(denied.status, 409);
  assert.equal((await denied.json()).code, "migration_replayed");
  const retry = await h.post(wire({ encoded }));
  assert.equal(retry.status, 200);
  assert.equal((await retry.json()).status, "already_committed");
  assert.equal(h.state.locks.length, 1);
  assert.equal(h.state.nonces.size, 2);
  assert.equal(h.state.queries.filter(q => q.startsWith("UPDATE premium_devices SET public_key")).length, 1);
  assert.equal(h.state.bans, 0);
});

test("permanent marker denies second migration even with the current pinned private key or reused migration ID", async () => {
  const h = harness();
  const encoded = proposal();
  await h.post(wire({ encoded }));
  h.state.nonces.clear(); // expiry/cleanup must not restore rotation authority
  for (const req of [wire({ from: native, to: other }), wire({ to: other }), wire(),
    wire({ encoded: proposal({ to: other, fields: { migrationId: JSON.parse(Buffer.from(encoded, "base64url")).migrationId } }), to: other })]) {
    assert.equal((await h.post(req)).status, 403);
    assert.equal(h.state.device.public_key, canonical(native));
  }
  h.state.device.active_subscription = "rebound";
  assert.equal((await h.post(wire({ from: native, to: other }))).status, 403);
  assert.equal(h.state.locks.length, 1);
});

test("concurrent competing keys have exactly one winner; concurrent matching retry only acknowledges", async () => {
  for (const same of [false, true]) {
    const h = harness();
    const encoded = proposal();
    const responses = await Promise.all([h.post(wire({ encoded })), h.post(same ? wire({ encoded }) : wire({ to: other }))]);
    assert.deepEqual(responses.map(r => r.status).sort(), same ? [200, 200] : [200, 403]);
    if (same) assert.deepEqual((await Promise.all(responses.map(r => r.json()))).map(r => r.status).sort(), ["already_committed", "migrated"]);
    assert.equal(h.state.locks.length, 1);
    assert.equal(h.state.device.public_key, canonical(native));
  }
});

for (const failAt of ["marker-read", "nonce", "update", "marker", "commit"]) {
  test(`transaction ${failAt} failure rolls back key, nonce and marker; identical request can retry`, async () => {
    const h = harness({ failAt });
    const req = wire(), retry = req.clone();
    assert.equal((await h.post(req)).status, 503);
    assert.equal(h.state.device.public_key, canonical(old));
    assert.equal(h.state.locks.length, 0);
    assert.equal(h.state.nonces.size, 0);
    h.state.failAt = null;
    assert.equal((await h.post(retry)).status, 200);
  });
}

test("retry requires the exact proposal and current committed new key; corrupt/duplicate markers fail closed", async () => {
  const h = harness();
  const encoded = proposal();
  await h.post(wire({ encoded }));
  const original = h.state.locks[0];
  for (const locks of [["corrupt"], [original, original]]) {
    h.state.locks = locks;
    assert.equal((await h.post(wire({ encoded }))).status, 403);
  }
  h.state.locks = [original];
  h.state.device.public_key = canonical(other);
  assert.equal((await h.post(wire({ encoded }))).status, 403);
});

test("CAS miss rolls back nonce and cannot mark migration consumed", async () => {
  const h = harness({ casMiss: true });
  assert.equal((await h.post(wire())).status, 403);
  assert.equal(h.state.device.public_key, canonical(old));
  assert.equal(h.state.nonces.size, 0);
  assert.equal(h.state.locks.length, 0);
});

test("stored Android enrollment, exact identity, pinned old key and no blocks are required; entitlement is not", async () => {
  for (const options of [{ enrolled: false }, { platform: "windows" }, { blocked: true }, { accessBlocked: true }, { registered: false }, { accessOutage: true }]) {
    const h = harness(options);
    const response = await h.post(wire());
    assert.equal(response.status, options.accessOutage ? 503 : 403, JSON.stringify(options));
    assert.equal(h.state.locks.length, 0);
    assert.equal(h.state.nonces.size, 0);
  }
  const mismatch = harness();
  mismatch.state.device.device_id = "and_1111111111111111";
  assert.equal((await mismatch.post(wire())).status, 403);
  const wrongOld = harness();
  assert.equal((await wrongOld.post(wire({ from: other }))).status, 403);
  for (const active of [null, "expired-trial", "active-paid"]) {
    const h = harness({ active });
    assert.equal((await h.post(wire())).status, 200);
    assert.equal(h.state.device.active_subscription, active);
  }
});

const malformed = [
  ["missing old signature", () => ({ data: { oldSignature: undefined } })],
  ["wrong old signature", () => ({ data: { oldSignature: signature(other, "not-authorized") } })],
  ["wrong new signature", () => ({ headers: { "x-astro-signature": "A".repeat(86) } })],
  ["full-body substitution", () => ({ signedBody: "{}" })],
  ["unknown body field", () => ({ data: { endpoint: "https://evil.test" } })],
  ["bad JSON", () => ({ body: "{" })],
  ["bounded body", () => ({ body: " ".repeat(4097) })],
  ["oversized proposal", () => ({ encoded: b64(" ".repeat(2049)) })],
  ["noncanonical base64url", () => ({ encoded: proposal() + "=" })],
  ["private old key", () => ({ data: { oldPublicKey: old.privateKey.export({ format: "jwk" }) } })],
  ["unknown old key field", () => ({ data: { oldPublicKey: { ...jwk(old), use: "sig" } } })],
  ["private new key", () => ({ headers: { "x-astro-key": b64(JSON.stringify(native.privateKey.export({ format: "jwk" }))) } })],
  ["off-curve old key", () => ({ data: { oldPublicKey: { ...jwk(old), x: "A".repeat(43), y: "A".repeat(43) } } })],
  ["off-curve new key", () => ({ headers: { "x-astro-key": b64(JSON.stringify({ ...jwk(native), x: "A".repeat(43), y: "A".repeat(43) })) } })],
  ["same key", () => ({ to: old })],
  ["spoofed platform", () => ({ headers: { "x-astro-platform": "windows" } })],
  ["expired request", () => ({ headers: { "x-astro-time": String(Date.now() - 61_000) } })],
  ["short nonce", () => ({ headers: { "x-astro-nonce": "short" } })],
];
for (const [name, fields] of [
  ["wrong version", { version: "1" }], ["wrong proposal device", { deviceId: "and_1111111111111111" }],
  ["wrong proposal platform", { platform: "windows" }], ["extra proposal field", { endpoint: "https://evil.test" }],
  ["short migration ID", { migrationId: randomBytes(23).toString("base64url") }],
  ["long migration ID", { migrationId: randomBytes(25).toString("base64url") }],
  ["wrong old fingerprint", { oldKeyFingerprint: hash("wrong") }], ["wrong new fingerprint", { newKeyFingerprint: hash("wrong") }],
  ["numeric time", { issuedAt: Date.now() }], ["future proposal", { issuedAt: String(Date.now() + 60_000), expiresAt: String(Date.now() + 180_000) }],
  ["expired proposal", { issuedAt: String(Date.now() - 121_000), expiresAt: String(Date.now() - 1000) }],
  ["extended lifetime", { expiresAt: String(Date.now() + 240_000) }],
]) malformed.push([name, () => ({ encoded: proposal({ fields }) })]);
for (const [name, options] of malformed) {
  test(`${name} fails closed without key/nonce/marker mutation or punitive ban`, async () => {
    const h = harness();
    const response = await h.post(wire(options()));
    assert.equal(response.status, 401);
    assert.equal((await response.json()).code, "migration_bad_proof");
    assert.equal(h.state.device.public_key, canonical(old));
    assert.equal(h.state.locks.length, 0);
    assert.equal(h.state.nonces.size, 0);
    assert.equal(h.state.bans, 0);
  });
}

test("existing access guard still rejects malformed IDs/missing protocol headers before migration", async () => {
  for (const headers of [{ "x-astro-device": "and_0123456789abcdeF" }, { "x-astro-premium": "" }]) {
    const h = harness();
    const response = await h.post(wire({ headers }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "access_blocked");
    assert.equal(h.state.bans, 1);
    assert.equal(h.state.device.public_key, canonical(old));
    assert.equal(h.state.locks.length, 0);
    assert.equal(h.state.nonces.size, 0);
  }
});

test("old authorization is domain/origin/method/path/hash specific with no trailing newline", async () => {
  const encoded = proposal(), message = oldMessage(encoded);
  for (const changed of [message.replace("authorize-old-key", "authorize-new-key"), message.replace("https://astrovpn.vercel.app", "https://evil.test"),
    message.replace("POST", "GET"), message.replace(path, "/api/premium/recover"), message + "\n", message.replace(hash(Buffer.from(encoded, "base64url")), hash("wrong"))]) {
    const h = harness();
    assert.equal((await h.post(wire({ encoded, data: { oldSignature: signature(old, changed) } }))).status, 401);
  }
});

test("ordinary account/recover cannot rotate keys; migrated key authenticates and settles original historical usage", async () => {
  const h = harness();
  for (const operation of ["account", "recover"]) {
    const response = await h.post(wire({ operation, body: "{}" }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "device_changed");
  }
  assert.equal((await h.post(wire())).status, 200);
  for (const operation of ["account", "recover"]) {
    const response = await h.post(wire({ to: old, operation, body: "{}" }));
    assert.equal(response.status, 403);
    assert.equal((await response.json()).code, "device_changed");
  }
  assert.equal((await h.post(wire({ operation: "account", body: "{}" }))).status, 200);
  const usage = await h.post(wire({ operation: "usage", body: JSON.stringify({ sessionId, totalBytes: 91 }) }));
  assert.equal(usage.status, 200);
  const receipt = await usage.json();
  assert.deepEqual(receipt.usageAcknowledgement, { sessionId, totalBytes: 91, subscriptionReference: "SUB-original" });
  assert.equal(receipt.account.active, false);
  assert.equal(receipt.remainingBytes, 0);
  assert.equal(h.state.subscription.used_bytes, 91n);
  assert.equal(h.state.session.reported_bytes, 91n);
  assert.equal(h.state.credentialCalls, 0);
});
