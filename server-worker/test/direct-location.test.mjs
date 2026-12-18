import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHmac, timingSafeEqual } from "node:crypto";
import { handlePremiumProxy } from "../../download-worker/src/premium-proxy.mjs";

const proxySource = await readFile(new URL("../../src/lib/premium-proxy.ts", import.meta.url), "utf8");
const { premiumProxyIp } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(proxySource)).toString("base64")}`);
const locationSource = await readFile(new URL("../../src/lib/direct-location.ts", import.meta.url), "utf8");
const directLocation = new Function("createHmac", "timingSafeEqual", "premiumProxyIp", stripTypeScriptTypes(locationSource.replace(/^import .*;\n/gm, "").replace("export function", "function")) + "\nreturn directLocation;")(createHmac, timingSafeEqual, premiumProxyIp);
const route = await readFile(new URL("../../src/app/api/client/heartbeat/route.ts", import.meta.url), "utf8");
const secret = "test-only-direct-location-secret";
process.env.DOWNLOAD_SIGNING_SECRET = secret;
const loadPost = record => new Function("NextResponse", "premiumProxyIp", "directLocation", "limitRequest", "recordClientHeartbeat", "queryDeviceRead", "corsHeaders",
  stripTypeScriptTypes(route.slice(route.indexOf("export async function POST"))).replace("export async", "return async"))(
  Response, premiumProxyIp, directLocation, () => true, record, async () => [{}], {});

async function forwarded({ country = "IR", headers = {}, body = {} } = {}) {
  const request = new Request("https://worker.test/api/client/heartbeat", { method: "POST", body: JSON.stringify({ deviceId: "and_0123456789abcdef", platform: "android", ...body }), headers: {
    "cf-connecting-ip": "203.0.113.7", "x-astro-proxy-country": "US", "x-astro-location-signature": "A".repeat(43), ...headers,
  } });
  Object.defineProperty(request, "cf", { value: { country } });
  let result;
  await handlePremiumProxy(request, { SIGNING_SECRET: secret }, async (url, init) => { result = new Request(url, init); return Response.json({}); });
  return result;
}

test("country proof trusts edge metadata and binds country, IP, path and timestamp", async () => {
  const request = await forwarded();
  assert.deepEqual(directLocation(request), { ip: "203.0.113.7", country: "IR" });
  for (const [name, value] of [["x-astro-proxy-country", "US"], ["x-astro-proxy-ip", "198.51.100.1"], ["x-astro-proxy-time", "1000000000000"], ["x-astro-location-signature", "A".repeat(43)]]) {
    const headers = new Headers(request.headers); headers.set(name, value);
    assert.equal(directLocation(new Request(request.url, { method: "POST", headers })), null);
  }
  assert.equal(directLocation(new Request(request.url + "-changed", { method: "POST", headers: request.headers })), null);
  for (const country of [null, "XX", "T1", "", "<script>"]) assert.equal(directLocation(await forwarded({ country })), null);
});

test("only an explicit direct-network capture records geo; ordinary VPN heartbeats preserve it", async () => {
  const records = [];
  const post = loadPost(async data => { records.push(data); return true; });
  const response = await post(await forwarded({ body: { directLocation: true } }));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).directLocationSaved, true);
  assert.deepEqual(records[0].directLocation, { ip: "203.0.113.7", country: "IR" });
  await post(await forwarded());
  assert.equal(records[1].directLocation, undefined);
  const untrusted = await post(new Request("https://origin.test/api/client/heartbeat", { method: "POST", body: JSON.stringify({ deviceId: "and_0123456789abcdef", platform: "android", directLocation: true, ip: "198.51.100.1", country: "US" }) }));
  assert.equal(records[2].directLocation, undefined);
  assert.equal((await untrusted.json()).directLocationSaved, false);
  const failed = await loadPost(async () => false)(await forwarded({ body: { directLocation: true } }));
  assert.equal((await failed.json()).directLocationSaved, false);
});
