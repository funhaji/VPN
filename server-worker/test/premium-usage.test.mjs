import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { randomUUID } from "node:crypto";

const source = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const body = source.match(/export async function reportPremiumUsage\(deviceHash: string, sessionId: string, totalBytes: number\) \{([\s\S]*?)\n\}/)[1];
const js = stripTypeScriptTypes(`async function run() {${body}\n}`).replace(/^async function run\(\) \{/, "").replace(/\}\s*$/, "");
const run = new (Object.getPrototypeOf(async function(){}).constructor)("premiumDb", "premiumAccount", "PremiumError", "deviceHash", "sessionId", "totalBytes", js);
const id = "12345678-1234-1234-1234-123456789abc";
class PremiumError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
function harness({ binding = "sub", blocked = false, expired = false, revoked = false, used = 0n, serverEnabled = true,
  highWater = 0n, missingSubscription = false, missingReference = false, failSessionWrite = false } = {}) {
  const subscriptions = new Map([
    ["sub", { reference: "SUB-original", used, limit: 1000n, expired, revoked }],
    ["other", { reference: "SUB-current", used: 0n, limit: 2000n, expired: false, revoked: false }],
  ]);
  const marks = new Map([[id, highWater], [id.replace("abc", "abd"), 0n]]);
  const sessionDevices = new Map([[id, "device"], [id.replace("abc", "abd"), "device"]]);
  const queries = [];
  let committed = 0;
  let failCommit = false;
  let failAccount = false;
  let tail = Promise.resolve();
  const db = async (strings, ...args) => {
    const q = strings.join("?");
    queries.push(q);
    if (q.includes("premium_usage_sessions") && q.includes("FOR UPDATE")) return marks.has(args[0]) && sessionDevices.get(args[0]) === args[1] ? [{ subscription_id: "sub", reported_bytes: marks.get(args[0]), server_id: "server" }] : [];
    if (q.includes("premium_devices")) return blocked && q.includes("blocked_at IS NULL") ? [] : [{ active_subscription: binding, blocked_at: blocked ? "blocked" : null }];
    if (q.includes("UPDATE premium_subscriptions")) {
      assert.match(q, /used_bytes = LEAST\(traffic_limit, used_bytes \+/);
      assert.equal(args[2], "sub", "billing must target the session's original subscription");
      if (missingSubscription) return [];
      const sub = subscriptions.get(args[2]);
      if (!sub) return [];
      sub.used = sub.used + BigInt(args[0]) > sub.limit ? sub.limit : sub.used + BigInt(args[0]);
      if (sub.used >= sub.limit) sub.expired = true;
      return [{ reference: missingReference ? null : sub.reference }];
    }
    if (q.includes("UPDATE premium_usage_sessions")) {
      if (failSessionWrite) throw new Error("session write failed");
      marks.set(args[1], marks.get(args[1]) > BigInt(args[0]) ? marks.get(args[1]) : BigInt(args[0]));
      return [{ reported_bytes: marks.get(args[1]) }];
    }
    if (q.includes("premium_usage_sessions")) return [{ subscription_id: "sub", server_id: "server" }];
    if (q.includes("premium_servers")) return serverEnabled ? [{ id: "server" }] : [];
    throw new Error(q);
  };
  // Deterministic transaction simulation, not a live PostgreSQL concurrency test.
  db.begin = fn => {
    const next = tail.then(async () => {
      const before = new Map([...subscriptions].map(([key, value]) => [key, { ...value }]));
      const beforeMarks = new Map(marks);
      try {
        const result = await fn(db);
        if (failCommit) throw new Error("commit failed");
        committed++;
        return result;
      } catch (error) {
        for (const [key, value] of before) subscriptions.set(key, value);
        for (const [key, value] of beforeMarks) marks.set(key, value);
        throw error;
      }
    });
    tail = next.catch(() => {});
    return next;
  };
  return {
    bind: (session, device) => sessionDevices.set(session, device),
    report: (total, session = id, device = "device") => run(() => db, async () => {
      assert.ok(committed > 0, "account/receipt publication must follow commit");
      if (failAccount) throw new Error("account unavailable");
      const sub = subscriptions.get(binding);
      const active = Boolean(sub && !blocked && !sub.expired && !sub.revoked && sub.used < sub.limit);
      return { active, blocked, reference: active ? sub.reference : null, remainingMs: active ? 3600000 : 0,
        trafficLimit: active ? Number(sub.limit) : 0, usedBytes: active ? Number(sub.used) : 0,
        expiresAt: active ? "2099-01-01T00:00:00.000Z" : null };
    }, PremiumError, device, session, total),
    set failCommit(value) { failCommit = value; },
    set failAccount(value) { failAccount = value; },
    get used() { return subscriptions.get("sub").used; },
    get currentUsed() { return subscriptions.get("other").used; },
    get highWater() { return marks.get(id); },
    queries,
  };
}
test("cumulative usage retries and out-of-order reports never double-charge", async () => {
  const h = harness();
  for (const [bytes, stored] of [[100, 100], [100, 100], [50, 100], [350, 350]]) {
    const receipt = await h.report(bytes);
    assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: stored, subscriptionReference: "SUB-original" });
  }
  assert.equal(h.used, 350n);
});
test("bound active usage returns accounting identity separately from renewal", async () => {
  const h = harness();
  const receipt = await h.report(100);
  assert.equal(receipt.account.reference, "SUB-original");
  assert.equal(receipt.remainingBytes, 900);
  assert.ok(receipt.expiresAt);
  assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 100, subscriptionReference: "SUB-original" });
  const locks = h.queries.filter(query => query.includes("FOR UPDATE") || query.includes("UPDATE premium_subscriptions"));
  assert.match(locks[0], /premium_usage_sessions/);
  assert.match(locks[1], /premium_devices/);
  assert.match(locks[2], /UPDATE premium_subscriptions[\s\S]*RETURNING reference/);
});
test("rebound or logged-out usage bills only the original subscription and cannot renew it", async () => {
  for (const binding of ["other", null]) {
    const h = harness({ binding });
    const receipt = await h.report(250);
    assert.equal(h.used, 250n);
    assert.equal(h.currentUsed, 0n);
    assert.equal(receipt.account.reference, binding ? "SUB-current" : null);
    assert.equal(receipt.account.active, Boolean(binding));
    assert.equal(receipt.remainingBytes, 0);
    assert.equal(receipt.expiresAt, null);
    assert.equal(receipt.subscriptionRemainingMs, 0);
    assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 250, subscriptionReference: "SUB-original" });
  }
});
test("expiry, revocation, block and exhaustion do not discard original-session accounting", async () => {
  for (const options of [{ expired: true }, { revoked: true }, { blocked: true }, { used: 950n }, { used: 1000n }]) {
    const h = harness(options);
    const receipt = await h.report(100);
    assert.equal(h.used, (options.used ?? 0n) >= 900n ? 1000n : 100n);
    assert.equal(h.highWater, 100n, "session total is not truncated to remaining subscription quota");
    assert.equal(receipt.account.reference, null);
    assert.equal(receipt.remainingBytes, 0);
    assert.equal(receipt.expiresAt, null);
    assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 100, subscriptionReference: "SUB-original" });
  }
});
test("concurrent accounting sessions aggregate and exhausted quota denies renewal", async () => {
  const h = harness();
  h.bind(id, "device-a");
  h.bind(id.replace("abc", "abd"), "device-b");
  await Promise.all([h.report(400, id, "device-a"), h.report(400, id.replace("abc", "abd"), "device-b")]);
  assert.equal(h.used, 800n);
  const receipt = await h.report(900, id, "device-a");
  assert.equal(h.used, 1000n);
  assert.equal(receipt.remainingBytes, 0);
  assert.equal(receipt.expiresAt, null);
  assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 900, subscriptionReference: "SUB-original" });
});
test("concurrent same-session reports acknowledge their locked high-water marks", async () => {
  const h = harness();
  const replies = await Promise.all([h.report(400), h.report(100), h.report(650), h.report(650)]);
  assert.deepEqual(replies.map(reply => reply.usageAcknowledgement.totalBytes), [400, 400, 650, 650]);
  assert.equal(h.used, 650n);
  assert.equal(h.highWater, 650n);
});
test("commit failure publishes no receipt and retry after a lost response is idempotent", async () => {
  const h = harness();
  h.failCommit = true;
  await assert.rejects(h.report(100), /commit failed/);
  assert.equal(h.used, 0n);
  assert.equal(h.highWater, 0n);
  h.failCommit = false;
  h.failAccount = true;
  await assert.rejects(h.report(100), /account unavailable/);
  assert.equal(h.used, 100n);
  h.failAccount = false;
  const receipt = await h.report(100);
  assert.equal(h.used, 100n);
  assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 100, subscriptionReference: "SUB-original" });
});
test("invalid totals and another device's session cannot change usage", async () => {
  const h = harness();
  for (const total of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, "100", null]) await assert.rejects(h.report(total), error => error.code === "invalid_usage");
  for (const session of [null, {}, "bad", id.toUpperCase(), "../" + id]) await assert.rejects(h.report(0, session), error => error.code === "invalid_usage");
  assert.equal(h.queries.length, 0, "invalid input must be rejected before touching SQL");
  await assert.rejects(h.report(100, id, "other"));
  await assert.rejects(h.report(100, "00000000-0000-0000-0000-000000000000"), error => error.status === 404 && error.code === "unknown_session");
  assert.equal(h.used, 0n);
  assert.match(body, /expires_at = CASE WHEN used_bytes/);
  assert.match(body, /FOR UPDATE/);
});

test("disabled server stops renewal but cannot discard billed usage or its receipt", async () => {
  const h = harness({ serverEnabled: false });
  const receipt = await h.report(100);
  assert.equal(h.used, 100n);
  assert.equal(receipt.account.active, true);
  assert.equal(receipt.remainingBytes, 0);
  assert.equal(receipt.expiresAt, null);
  assert.deepEqual(receipt.usageAcknowledgement, { sessionId: id, totalBytes: 100, subscriptionReference: "SUB-original" });
});

test("missing accounting rows, bad stored totals and failed session writes roll back without receipts", async () => {
  for (const options of [{ missingSubscription: true }, { missingReference: true }, { failSessionWrite: true },
    { highWater: -1n }, { highWater: BigInt(Number.MAX_SAFE_INTEGER) + 1n }]) {
    const h = harness(options);
    await assert.rejects(h.report(100));
    assert.equal(h.used, 0n);
    assert.equal(h.highWater, options.highWater ?? 0n);
  }
});

test("zero and maximum safe cumulative totals retain exact session high-water marks", async () => {
  const h = harness();
  assert.equal((await h.report(0)).usageAcknowledgement.totalBytes, 0);
  const receipt = await h.report(Number.MAX_SAFE_INTEGER);
  assert.equal(receipt.usageAcknowledgement.totalBytes, Number.MAX_SAFE_INTEGER);
  assert.equal(h.highWater, BigInt(Number.MAX_SAFE_INTEGER));
  assert.equal(h.used, 1000n, "existing subscription quota saturation is preserved");
  assert.equal((await h.report(1)).usageAcknowledgement.totalBytes, Number.MAX_SAFE_INTEGER);
});

// Exercise the actual issuance bodies too: accounting receipts are only useful
// if new sessions retain the same stable reference and cannot bypass zero quota.
const issuance = stripTypeScriptTypes(source.slice(source.indexOf("export async function premiumLease("),
  source.indexOf("// Cumulative app-reported tunnel bytes"))).replaceAll("export ", "");
function leaseHarness({ used = 10n, limit = 1000n, rebind = false, blocked = false, expired = false, revoked = false,
  changed = false, disabled = false, failCommit = false } = {}) {
  const queries = [];
  const pending = [];
  const sessions = [];
  let inTransaction = false;
  const config = '"encrypted-fixture"';
  const db = (strings, ...args) => {
    if (!strings.raw) return strings;
    const q = strings.join("?");
    queries.push(q);
    if (q.includes("AS subscription_id")) return [{ subscription_id: "sub" }];
    if (q.includes("premium_devices")) return inTransaction && blocked ? [] : [{ active_subscription: inTransaction && rebind ? "other" : "sub" }];
    if (q.includes("premium_subscriptions")) {
      assert.ok(inTransaction && q.includes("FOR SHARE"));
      assert.match(q, /revoked_at IS NULL/);
      assert.match(q, /used_bytes < traffic_limit/);
      return expired || revoked || used >= limit ? [] : [{ reference: "SUB-original", expires_at: "2099-01-01T00:00:00Z", traffic_limit: limit, used_bytes: used }];
    }
    if (q.includes("premium_servers")) return inTransaction && disabled ? [] : [{ id, config_json: inTransaction && changed ? '"changed"' : config }];
    if (q.includes("INSERT INTO premium_usage_sessions")) {
      assert.ok(inTransaction, "lease insertion must remain under authorization locks");
      pending.push(args);
      return [];
    }
    throw new Error(q);
  };
  db.json = rows => rows;
  db.begin = async fn => {
    inTransaction = true;
    try {
      const result = await fn(db);
      if (failCommit) throw new Error("commit failed");
      sessions.push(...pending);
      return result;
    } finally {
      inTransaction = false;
      pending.length = 0;
    }
  };
  const api = new Function("premiumDb", "premiumAccount", "PremiumError", "decryptConfig", "detectProfileMetadata", "buildRuntimeProfile", "randomUUID", "digest",
    `${issuance}; return { premiumLease, premiumPingLeases, premiumAutoSession };`)(
    () => db, async () => ({ active: true, reference: "SUB-original" }), PremiumError, value => value,
    rawConfig => ({ rawConfig, protocol: "vless" }), () => ({ supported: true, engine: "xray", outbound: { type: "vless" } }), randomUUID, value => (value === config ? "a" : "b").repeat(43));
  return { api, queries, sessions };
}

test("ordinary, batch and auto leases bind accountingReference to their locked original subscription", async () => {
  for (const operation of ["premiumLease", "premiumPingLeases", "premiumAutoSession"]) {
    const h = leaseHarness();
    const response = await h.api[operation]("device", operation === "premiumPingLeases" ? [id] : id, "a".repeat(43));
    const lease = operation === "premiumPingLeases" ? response.results[0].lease : response;
    assert.equal(lease.accountingReference, "SUB-original");
    assert.equal(lease.remainingBytes, 990);
    assert.ok(lease.leaseRemainingMs > 0 && lease.leaseRemainingMs <= 300_000);
    assert.equal(h.sessions.length, 1);
    const locks = h.queries.filter(q => q.includes("FOR SHARE"));
    assert.match(locks[0], /premium_devices/);
    assert.match(locks[1], /premium_subscriptions/);
    assert.match(locks[2], /premium_servers/);
    assert.equal(JSON.stringify(lease).includes("encrypted-fixture"), operation !== "premiumAutoSession");
  }
});

test("stale active account cannot issue a usable lease after exhaustion, expiry, block or rebind", async () => {
  for (const operation of ["premiumLease", "premiumPingLeases", "premiumAutoSession"]) {
    for (const options of [{ used: 1000n }, { used: 1100n }, { limit: 0n, used: 0n }, { blocked: true },
      { expired: true }, { revoked: true }, { changed: true }, { disabled: true }, { failCommit: true }]) {
      const h = leaseHarness(options);
      await assert.rejects(h.api[operation]("device", operation === "premiumPingLeases" ? [id] : id, "a".repeat(43)), `${operation}: ${Object.keys(options).join(",")}`);
      assert.equal(h.sessions.length, 0, `${operation} must not commit a usable session on denial`);
    }
  }
  for (const operation of ["premiumLease", "premiumPingLeases"]) {
    const h = leaseHarness({ rebind: true });
    await assert.rejects(h.api[operation]("device", operation === "premiumPingLeases" ? [id] : id));
    assert.equal(h.sessions.length, 0);
  }
});
