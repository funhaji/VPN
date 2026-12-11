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

function harness({ blocked = false, replay = false, concurrent = false, platform = "android", enrolled = true, concurrentPlatform = false } = {}) {
  const identity = platform === "windows" ? "win_0123456789abcdef0123456789abcdef" : "and_0123456789abcdef";
  const device = { public_key: canonical, platform, blocked_at: blocked ? new Date() : null,
    active_subscription: "expired-trial", trial_claimed_at: "history" };
  const queries = [];
  const revoked = [];
  const events = [];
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
    if (query.startsWith("INSERT INTO premium_request_limits")) return [{ hits: 1 }];
    if (query.startsWith("INSERT INTO premium_nonces")) return replay ? [] : [{ nonce: "accepted" }];
    if (query.startsWith("SELECT active_subscription FROM premium_devices")) return [{ active_subscription: device.active_subscription }];
    if (query.startsWith("UPDATE premium_devices SET blocked_at")) { device.blocked_at = "blocked"; return []; }
    if (query.startsWith("UPDATE premium_subscriptions SET revoked_at")) { revoked.push(values[0]); return []; }
    if (query.startsWith("INSERT INTO premium_security_logs")) { events.push(values); return []; }
    if (query.startsWith("INSERT INTO premium_devices")) {
      if (!enrolled) { device.public_key = values[1]; device.platform = values[2]; enrolled = true; }
      return [];
    }
    if (/^(UPDATE premium_devices SET device_id|DELETE FROM premium_nonces)/.test(query)) return [];
    throw new Error(`Unexpected SQL: ${query}`);
  };
  sql.begin = callback => callback(sql);
  const api = load(createHash, createPublicKey, verify, () => sql, async () => {});
  function request({ marker = "astro-premium-v1", corrupt = false, pair = keys, claimedPlatform = platform, operation = "recover" } = {}) {
    const time = String(Date.now());
    const nonce = randomBytes(24).toString("base64url");
    const body = "{}";
    const message = ["astro-premium-v1", "POST", `/api/premium/${operation}`, identity, claimedPlatform, marker, time, nonce, api.digest(body)].join("\n");
    const signature = sign("sha256", Buffer.from(message), { key: pair.privateKey, dsaEncoding: "ieee-p1363" }).toString("base64url");
    return new Request(`https://example.test/api/premium/${operation}`, { method: "POST", headers: {
      "x-astro-device": identity, "x-astro-platform": claimedPlatform, "x-astro-premium": marker,
      "x-astro-time": time, "x-astro-nonce": nonce, "x-astro-key": Buffer.from(JSON.stringify(pair.publicKey.export({ format: "jwk" }))).toString("base64url"),
      "x-astro-signature": corrupt ? "A".repeat(86) : signature,
    } });
  }
  return { ...api, device, queries, revoked, events, request };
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
          error => error.status === 403 && error.code === "device_changed" && /original device signing key/.test(error.message));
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
