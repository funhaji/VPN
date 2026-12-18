import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHash, createPublicKey, verify, generateKeyPairSync, sign, randomBytes } from "node:crypto";

// Actual authentication and real signatures, with no database/environment access.
const raw = await readFile(new URL("../../src/lib/premium-proof.ts", import.meta.url), "utf8");
const source = stripTypeScriptTypes(raw.replace(/^import .*;\r?\n/gm, "").replaceAll("export ", ""));
const load = new Function("createHash", "createPublicKey", "verify", "premiumDb", "ensurePremiumSchema",
  `${source}\nreturn { authenticatePremium, digest };`);
const keys = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const replacement = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = keys.publicKey.export({ format: "jwk" });
const canonical = JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y });

const subscriptionKey = `ASTRO-${"A".repeat(48)}`;
function harness({ blocked = false, replay = false, concurrent = false, platform = "android", enrolled = true, concurrentPlatform = false, linked = true, full = false, expired = false, revoked = false, exhausted = false, failAt = null } = {}) {
  const identity = platform === "windows" ? "win_0123456789abcdef0123456789abcdef" : "and_0123456789abcdef";
  const device = { public_key: canonical, platform, blocked_at: blocked ? new Date() : null,
    active_subscription: "expired-trial", trial_claimed_at: "history" };
  const queries = [];
  const revocations = [];
  const events = [];
  const redemptions = linked ? ["paid"] : [];
  const subscription = { activated: false };
  let reads = 0;
  const sql = async (strings, ...values) => {
    const query = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push(query);
    if (query.startsWith("SELECT * FROM premium_devices")) {
      reads++;
      if (reads === 2 && concurrent) device.public_key = "another-key";
      if (reads === 2 && concurrentPlatform) device.platform = platform === "android" ? "windows" : "android";
      return enrolled ? [{ ...device }] : [];
    }
    if (query.startsWith("SELECT s.* FROM premium_subscriptions")) {
      assert.match(query, /s.kind = 'paid'.*s.revoked_at IS NULL.*s.expires_at IS NULL OR s.expires_at > NOW\(\).*s.used_bytes < s.traffic_limit/);
      assert.match(query, /FOR UPDATE OF s$/);
      return !expired && !revoked && !exhausted && values.includes(createHash("sha256").update(subscriptionKey).digest("base64url")) ? [{ id: "paid", device_limit: 1 }] : [];
    }
    if (query.startsWith("SELECT 1 FROM premium_redemptions")) return redemptions.includes("paid") ? [{}] : [];
    if (query.startsWith("SELECT COUNT(*)")) return [{ count: full ? 1 : 0 }];
    if (query.startsWith("INSERT INTO premium_redemptions")) { redemptions.push(query.includes("SELECT id") ? "expired-trial" : "paid"); return []; }
    if (query.startsWith("UPDATE premium_subscriptions SET activated_at")) { subscription.activated = true; return []; }
    if (query.startsWith("UPDATE premium_devices SET active_subscription")) { device.active_subscription = values[0]; return []; }
    if (query.startsWith("UPDATE premium_devices SET public_key")) {
      device.public_key = values[0];
      if (failAt === "update") throw new Error("update failure");
      return [];
    }
    if (query.startsWith("INSERT INTO premium_request_limits")) return [{ hits: 1 }];
    if (query.startsWith("INSERT INTO premium_nonces")) return replay ? [] : [{ nonce: "accepted" }];
    if (query.startsWith("SELECT active_subscription FROM premium_devices")) return [{ active_subscription: device.active_subscription }];
    if (query.startsWith("UPDATE premium_devices SET blocked_at")) { device.blocked_at = "blocked"; return []; }
    if (query.startsWith("UPDATE premium_subscriptions SET revoked_at")) { revocations.push(values[0]); return []; }
    if (query.startsWith("INSERT INTO premium_security_logs")) {
      events.push(values);
      if (failAt === "audit") throw new Error("audit failure");
      return [];
    }
    if (query.startsWith("INSERT INTO premium_devices")) {
      if (!enrolled) { device.public_key = values[1]; device.platform = values[2]; enrolled = true; }
      return [];
    }
    if (/^(UPDATE premium_devices SET device_id|DELETE FROM premium_nonces)/.test(query)) return [];
    throw new Error(`Unexpected SQL: ${query}`);
  };
  let tail = Promise.resolve();
  sql.begin = async callback => {
    const previous = tail;
    let release;
    tail = new Promise(resolve => { release = resolve; });
    await previous;
    if (reads === 1 && concurrent) device.public_key = "another-key";
    if (reads === 1 && concurrentPlatform) device.platform = platform === "android" ? "windows" : "android";
    const before = structuredClone(device), eventCount = events.length;
    const previousRedemptions = [...redemptions], previousSubscription = { ...subscription };
    try {
      const result = await callback(sql);
      if (failAt === "commit") throw new Error("commit failure");
      return result;
    } catch (error) {
      Object.assign(device, before);
      events.length = eventCount;
      redemptions.splice(0, redemptions.length, ...previousRedemptions);
      Object.assign(subscription, previousSubscription);
      throw error;
    } finally { release(); }
  };
  const api = load(createHash, createPublicKey, verify, () => sql, async () => {});
  function request({ marker = "astro-premium-v1", corrupt = false, pair = keys, claimedPlatform = platform, operation = "recover", body = "{}" } = {}) {
    const time = String(Date.now());
    const nonce = randomBytes(24).toString("base64url");
    const message = ["astro-premium-v1", "POST", `/api/premium/${operation}`, identity, claimedPlatform, marker, time, nonce, api.digest(body)].join("\n");
    const signature = sign("sha256", Buffer.from(message), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return new Request(`https://example.test/api/premium/${operation}`, { method: "POST", headers: {
      "x-astro-device": identity, "x-astro-platform": claimedPlatform, "x-astro-premium": marker,
      "x-astro-time": time, "x-astro-nonce": nonce, "x-astro-key": Buffer.from(JSON.stringify(pair.publicKey.export({ format: "jwk" }))).toString("base64url"),
      "x-astro-signature": corrupt ? "A".repeat(86) : signature,
    } });
  }
  return { ...api, device, queries, revoked: revocations, events, request, redemptions, subscription };
}

for (const platform of ["android", "windows"]) {
  for (const subscription of [null, "expired-trial", "active-paid"]) {
    test(`${platform} pinned-key recovery authenticates without requiring active entitlement: ${subscription}`, async () => {
      const h = harness({ platform });
      h.device.active_subscription = subscription;
      const result = await h.authenticatePremium(h.request(), "{}", { recover: true });
      assert.equal(result.platform, platform);
      assert.equal(h.device.public_key, canonical);
      assert.equal(h.device.active_subscription, subscription);
      assert.equal(h.device.trial_claimed_at, "history");
      assert.ok(!h.queries.some(q => /premium_redemptions|premium_subscriptions/.test(q)));
      assert.ok(!h.queries.some(q => q.startsWith("UPDATE premium_devices SET public_key")));
    });
  }
  test(`${platform} replacement-key recovery fails closed even with a spoofed platform and known device ID`, async () => {
    for (const claimedPlatform of ["android", "windows", "linux"]) {
      for (const subscription of [null, "expired-trial", "active-paid"]) {
        const h = harness({ platform });
        h.device.active_subscription = subscription;
        await assert.rejects(h.authenticatePremium(h.request({ pair: replacement, claimedPlatform }), "{}", { recover: true }),
          error => error.status === 403 && error.code === "device_changed" && /subscription key/.test(error.message));
        assert.equal(h.device.public_key, canonical);
        assert.equal(h.device.platform, platform);
        assert.equal(h.device.active_subscription, subscription);
        assert.equal(h.device.trial_claimed_at, "history");
        assert.equal(h.device.blocked_at, null);
        assert.deepEqual(h.queries.map(q => q.split(" ")[0]), ["SELECT"], "a replacement key cannot mutate enrollment, binding or security history");
      }
    }
  });
  test(`${platform} enrollment platform cannot be changed by a pinned-key request`, async () => {
    const h = harness({ platform });
    await assert.rejects(h.authenticatePremium(h.request({ claimedPlatform: platform === "android" ? "windows" : "android" }), "{}", { recover: true }),
      error => error.code === "identity_rejected");
    assert.equal(h.device.platform, platform);
    assert.ok(!h.queries.some(q => /^(UPDATE|INSERT INTO premium_devices)/.test(q)));
  });
  test(`${platform} first enrollment still pins its key and platform`, async () => {
    const h = harness({ platform, enrolled: false });
    await h.authenticatePremium(h.request({ operation: "account" }), "{}");
    assert.equal(h.device.public_key, canonical);
    assert.equal(h.device.platform, platform);
  });
}

for (const [name, options, requestOptions, code] of [
  ["blocked device", { blocked: true }, {}, "device_blocked"],
  ["replayed proof", { replay: true }, {}, "replayed"],
  ["invalid signature", {}, { corrupt: true }, "bad_proof"],
  ["invalid protocol", {}, { marker: "invalid" }, "bad_protocol"],
  ["concurrent key replacement", { concurrent: true }, {}, "identity_rejected"],
  ["concurrent platform replacement", { concurrentPlatform: true }, {}, "identity_rejected"],
]) {
  test(`${name} cannot replace the signing key`, async () => {
    const h = harness(options);
    await assert.rejects(h.authenticatePremium(h.request(requestOptions), "{}", { recover: true }), error => error.code === code);
    assert.ok(!h.queries.some(q => q.startsWith("UPDATE premium_devices SET public_key")));
    if (code === "bad_protocol") {
      assert.equal(h.device.blocked_at, "blocked");
      assert.deepEqual(h.revoked, ["expired-trial"]);
      assert.equal(h.events.length, 1);
      assert.match(h.queries.find(q => q.startsWith("INSERT INTO premium_security_logs")), /authenticated_protocol_violation/);
    } else {
      assert.deepEqual(h.revoked, []);
      assert.deepEqual(h.events, []);
    }
  });
}

test("ordinary requests cannot silently replace a pinned key", async () => {
  const h = harness();
  await assert.rejects(h.authenticatePremium(h.request({ pair: replacement, operation: "account" }), "{}"), error => error.code === "device_changed");
  assert.equal(h.device.public_key, canonical);
});

test("Android reinstall can repin using its previously redeemed paid key without changing device history", async () => {
  const h = harness();
  const body = JSON.stringify({ key: subscriptionKey });
  const result = await h.authenticatePremium(h.request({ pair: replacement, operation: "redeem", body }), body);
  assert.equal(result.platform, "android");
  assert.notEqual(h.device.public_key, canonical);
  assert.equal(h.device.active_subscription, "paid");
  assert.equal(h.device.trial_claimed_at, "history");
  assert.equal(h.events.length, 1);
  assert.ok(!JSON.stringify(h.events).includes(subscriptionKey));
  assert.ok(!h.queries.some(q => /^DELETE/.test(q)));
  await h.authenticatePremium(h.request({ pair: replacement, operation: "account" }), "{}");
});

for (const [label, options, requestOptions, key = subscriptionKey] of [
  ["full unlinked subscription", { linked: false, full: true }, {}],
  ["expired subscription", { expired: true }, {}],
  ["revoked subscription", { revoked: true }, {}],
  ["exhausted subscription", { exhausted: true }, {}],
  ["wrong subscription key", {}, {}, `ASTRO-${"B".repeat(48)}`],
  ["blocked device", { blocked: true }, {}],
  ["Windows identity", { platform: "windows" }, {}],
  ["spoofed platform", {}, { claimedPlatform: "windows" }],
  ["invalid signature", {}, { corrupt: true }],
  ["invalid protocol", {}, { marker: "invalid" }],
  ["replayed proof", { replay: true }, {}],
  ["concurrent key change", { concurrent: true }, {}],
  ["concurrent platform change", { concurrentPlatform: true }, {}],
]) {
  test(`reinstall recovery rejects ${label} without replacing enrollment`, async () => {
    const h = harness(options);
    const body = JSON.stringify({ key });
    await assert.rejects(h.authenticatePremium(h.request({ pair: replacement, operation: "redeem", body, ...requestOptions }), body));
    assert.equal(h.device.public_key, options.concurrent ? "another-key" : canonical);
    assert.equal(h.device.trial_claimed_at, "history");
    assert.deepEqual(h.revoked, []);
  });
}

for (const failAt of ["update", "audit", "commit"]) {
  test(`reinstall key restoration rolls back on ${failAt} failure`, async () => {
    const h = harness({ failAt, linked: false });
    const body = JSON.stringify({ key: subscriptionKey });
    await assert.rejects(h.authenticatePremium(h.request({ pair: replacement, operation: "redeem", body }), body), /failure/);
    assert.equal(h.device.public_key, canonical);
    assert.equal(h.device.trial_claimed_at, "history");
    assert.equal(h.device.active_subscription, "expired-trial");
    assert.deepEqual(h.redemptions, []);
    assert.equal(h.subscription.activated, false);
    assert.deepEqual(h.events, []);
  });
}

test("competing reinstall keys cannot overwrite each other after waiting for the device lock", async () => {
  const h = harness();
  const other = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const body = JSON.stringify({ key: subscriptionKey });
  const results = await Promise.allSettled([replacement, other].map(pair =>
    h.authenticatePremium(h.request({ pair, operation: "redeem", body }), body)));
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(h.events.length, 1);
});

test("Android reinstall accepts a fresh paid key and reserves its free slot atomically", async () => {
  const h = harness({ linked: false });
  const body = JSON.stringify({ key: subscriptionKey });
  const result = await h.authenticatePremium(h.request({ pair: replacement, operation: "redeem", body }), body);
  assert.equal(result.redeemed, true);
  assert.equal(h.device.active_subscription, "paid");
  assert.equal(h.device.trial_claimed_at, "history");
  assert.deepEqual(h.redemptions, ["paid", "expired-trial"]);
  assert.equal(h.subscription.activated, true);
  assert.ok(h.queries.some(q => q.startsWith("INSERT INTO premium_redemptions(subscription_id, device_hash) VALUES")));
});

test("a previously linked device restores its key even when all subscription slots are occupied", async () => {
  const h = harness({ full: true });
  const body = JSON.stringify({ key: subscriptionKey });
  const result = await h.authenticatePremium(h.request({ pair: replacement, operation: "redeem", body }), body);
  assert.equal(result.redeemed, true);
  assert.equal(h.redemptions.filter(id => id === "paid").length, 1);
  assert.ok(!h.queries.some(q => q.startsWith("SELECT COUNT(*)")));
});
