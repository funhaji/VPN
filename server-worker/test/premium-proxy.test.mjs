import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";
import { handlePremiumProxy } from "../../download-worker/src/premium-proxy.mjs";

const source = await readFile(new URL("../../src/lib/premium-proxy.ts", import.meta.url), "utf8");
const premiumProxyIp = new Function("createHmac", "timingSafeEqual", "isIP", stripTypeScriptTypes(source.replace(/^import .*;\n/gm, "")).replace("export function", "function") + "\nreturn premiumProxyIp;")(createHmac, timingSafeEqual, isIP);
const env = { SIGNING_SECRET: "test-only-proxy-secret" };
process.env.DOWNLOAD_SIGNING_SECRET = env.SIGNING_SECRET;
const request = (path = "/api/premium/lease", extra = {}) => new Request("https://worker.test" + path, {
  method: "POST", body: '{"serverId":"fixture"}', headers: {
    "cf-connecting-ip": "203.0.113.7", "x-forwarded-for": "198.51.100.1", cookie: "admin=never-forward", authorization: "never-forward",
    "x-astro-device": "and_0123456789abcdef", "x-astro-nonce": "fixture-nonce", "x-astro-signature": "original-proof", ...extra,
  },
});

test("Cloudflare forwards exact premium body/proof to fixed origin without cookies or caller-supplied forwarding headers", async () => {
  let forwarded;
  const response = await handlePremiumProxy(request(), env, async (url, init) => {
    forwarded = new Request(url, init);
    assert.equal(url, "https://astrovpn.vercel.app/api/premium/lease");
    assert.equal(init.redirect, "manual");
    return Response.json({ id: "lease" }, { headers: { "set-cookie": "private", "cache-control": "public" } });
  });
  assert.equal(await forwarded.text(), '{"serverId":"fixture"}');
  assert.equal(forwarded.headers.get("x-astro-signature"), "original-proof");
  for (const header of ["cookie", "authorization", "x-forwarded-for"]) assert.equal(forwarded.headers.get(header), null);
  assert.equal(premiumProxyIp(forwarded), "203.0.113.7");
  assert.equal(response.headers.get("cache-control"), "no-store, private");
  assert.equal(response.headers.get("set-cookie"), null);
  assert.deepEqual(await response.json(), { id: "lease" });
});

test("heartbeat uses the gateway and signed original IP too", async () => {
  await handlePremiumProxy(request("/api/client/heartbeat"), env, async (url, init) => {
    assert.equal(url, "https://astrovpn.vercel.app/api/client/heartbeat");
    assert.equal(premiumProxyIp(new Request(url, init)), "203.0.113.7");
    return Response.json({ ok: true });
  });
});

test("native migration forwards exact dual-proof payload and headers only to the fixed origin", async () => {
  const body = '{"proposal":"exact-bytes","oldPublicKey":{},"oldSignature":"old-proof"}';
  const req = new Request("https://worker.test/api/premium/migrate-native", { method: "POST", body, headers: {
    "cf-connecting-ip": "203.0.113.7", "x-astro-device": "and_0123456789abcdef", "x-astro-platform": "android",
    "x-astro-premium": "astro-premium-v1", "x-astro-time": String(Date.now()), "x-astro-nonce": "migration-nonce",
    "x-astro-key": "new-public-key", "x-astro-signature": "new-proof",
  } });
  const response = await handlePremiumProxy(req, env, async (url, init) => {
    assert.equal(url, "https://astrovpn.vercel.app/api/premium/migrate-native");
    const forwarded = new Request(url, init);
    assert.equal(await forwarded.text(), body);
    for (const [key, value] of req.headers) if (key.startsWith("x-astro-")) assert.equal(forwarded.headers.get(key), value);
    assert.equal(premiumProxyIp(forwarded), "203.0.113.7");
    return Response.json({ status: "migrated" });
  });
  assert.equal(response.status, 200);
});

test("forged, changed, stale or missing proxy proofs never override backend ingress IP", async () => {
  assert.equal(premiumProxyIp(request()), null);
  await handlePremiumProxy(request(), env, async (url, init) => {
    for (const [name, value] of [["x-astro-proxy-ip", "198.51.100.2"], ["x-astro-proxy-time", "1000000000000"], ["x-astro-nonce", "changed"], ["x-astro-proxy-signature", "A".repeat(43)]]) {
      const headers = new Headers(init.headers); headers.set(name, value);
      assert.equal(premiumProxyIp(new Request(url, { ...init, headers })), null);
    }
    assert.equal(premiumProxyIp(new Request(url + "-changed", init)), null);
    return Response.json({});
  });
});

test("gateway does not retry or follow upstream redirects and preserves denials", async () => {
  for (const status of [403, 409, 429, 503, 307]) {
    let calls = 0;
    const response = await handlePremiumProxy(request(), env, async () => { calls++; return new Response("upstream", { status, headers: { location: "https://other.test" } }); });
    assert.equal(calls, 1);
    assert.equal(response.status, status === 307 ? 502 : status);
    assert.equal(response.headers.get("location"), null);
  }
  assert.equal((await handlePremiumProxy(request(), env, async () => { throw new Error("down"); })).status, 502);
});

test("gateway handles preflight locally and rejects unknown routes, methods and oversized bodies", async () => {
  const never = () => { throw new Error("must not reach backend"); };
  assert.equal((await handlePremiumProxy(new Request("https://worker.test/api/premium/lease", { method: "OPTIONS" }), env, never)).status, 204);
  assert.equal((await handlePremiumProxy(request("/api/premium/arbitrary"), env, never)).status, 404);
  assert.equal((await handlePremiumProxy(new Request("https://worker.test/api/premium/lease"), env, never)).status, 405);
  assert.equal((await handlePremiumProxy(new Request("https://worker.test/api/premium/lease", { method: "POST", body: "x".repeat(16_385) }), env, never)).status, 413);
});
