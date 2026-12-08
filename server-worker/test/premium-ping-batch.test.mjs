import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const source = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const body = source.match(/export async function premiumPingLeases\(deviceHash: string, serverIds: string\[\]\) \{([\s\S]*?)\n\}/)?.[1];
assert.ok(body);
const js = stripTypeScriptTypes(`async function run() {${body}\n}`).replace(/^async function run\(\) \{/, "").replace(/\}\s*$/, "");
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const run = new AsyncFunction("premiumAccount", "premiumLease", "PremiumError", "deviceHash", "serverIds", js);
class PremiumError extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } }
const ids = n => Array.from({ length: n }, (_, i) => `12345678-1234-1234-1234-${String(i).padStart(12, "0")}`);
const account = async () => ({ active: true, reference: "sub" });

test("batch rejects oversized, duplicate and malformed IDs before credential work", async () => {
  for (const input of [[], ids(65), [ids(1)[0], ids(1)[0]], ["bad"], null]) {
    await assert.rejects(run(assert.fail, assert.fail, PremiumError, "device", input), e => e.status === 400);
  }
});
test("batch bounds concurrent lease work and isolates invalid profiles", async () => {
  let active = 0, peak = 0;
  const input = ids(12);
  const result = await run(account, async (device, id) => {
    assert.equal(device, "device");
    peak = Math.max(peak, ++active);
    await new Promise(resolve => setImmediate(resolve));
    active--;
    if (id === input[0]) throw new PremiumError("unsupported", 422, "unsupported_profile");
    return { id: "lease", secret: "synthetic" };
  }, PremiumError, "device", input);
  assert.equal(peak, 4);
  assert.equal(result.results.length, 12);
  assert.equal(result.results.find(row => row.serverId === input[0]).status, 422);
  assert.equal(result.results.filter(row => row.lease).length, 11);
});
test("entitlement expiry, rebinding and fatal preparation failures never return credentials", async () => {
  await assert.rejects(run(async () => ({ active: false }), assert.fail, PremiumError, "device", ids(1)), e => e.status === 403);
  let checks = 0;
  await assert.rejects(run(async () => ({ active: true, reference: ++checks === 1 ? "old" : "new" }), async () => ({ id: "lease" }), PremiumError, "device", ids(3)), e => e.status === 403);
  let pending = 0;
  await assert.rejects(run(account, async () => {
    pending++;
    await new Promise(resolve => setImmediate(resolve));
    pending--;
    throw new PremiumError("revoked", 403);
  }, PremiumError, "device", ids(12)), e => e.status === 403);
  assert.equal(pending, 0, "drain outstanding preparation before returning");
});
test("batch endpoint retains signed authentication, entitlement and dedicated request limiting", async () => {
  const route = await readFile(new URL("../../src/app/api/premium/[operation]/route.ts", import.meta.url), "utf8");
  assert.ok(route.indexOf("authenticatePremium(request") < route.indexOf('if (operation === "ping-leases")'));
  assert.match(route, /premiumRateLimit\(`ping-leases:\$\{deviceHash\}`, 8\)/);
  assert.match(route, /premiumPingLeases\(deviceHash, data.serverIds\)/);
  assert.match(route, /"Cache-Control": "no-store, private"/);
});
