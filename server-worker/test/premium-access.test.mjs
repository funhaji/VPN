import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { stripTypeScriptTypes } from "node:module";
import { handlePremiumProxy } from "../../download-worker/src/premium-proxy.mjs";

const proxySource = await readFile(new URL("../../src/lib/premium-proxy.ts", import.meta.url), "utf8");
const { premiumProxyIp } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(proxySource)).toString("base64")}`);

const digest = value => createHash("sha256").update(value).digest("base64url");
const state = { blocks: [], logs: [], registered: true, unavailable: false };
globalThis.__premiumAccessTest = {
  digest,
  premiumProxyIp,
  PremiumError: class extends Error { constructor(message, status, code) { super(message); this.status = status; this.code = code; } },
  premiumDb: () => Object.assign(async (strings, ...values) => {
    const sql = strings.join("?");
    if (sql.includes("SELECT 1 FROM premium_access_blocks")) return state.blocks.some(b => b.hash === values[0] || b.hash === values[1]) ? [{}] : [];
    if (sql.includes("INSERT INTO premium_access_blocks")) state.blocks.push({ kind: sql.includes("VALUES('device'") ? "device" : "ip", hash: values[0] });
    if (sql.includes("INSERT INTO premium_security_logs")) state.logs.push(values);
    return [];
  }, { begin: async fn => fn(globalThis.__premiumAccessTest.premiumDb()) }),
  queryDeviceRead: async () => { if (state.unavailable) throw new Error("database unavailable"); return state.registered ? [{}] : []; },
};
let source = await readFile(new URL("../../src/lib/premium-access.ts", import.meta.url), "utf8");
source = source.replace(/import \{ digest, PremiumError, PREMIUM_MARKER \} from "@\/lib\/premium-proof";/,
  'const { digest, PremiumError } = globalThis.__premiumAccessTest; const PREMIUM_MARKER = "astro-premium-v1";')
  .replace(/import \{ premiumDb \} from "@\/lib\/premium-db";/, 'const { premiumDb } = globalThis.__premiumAccessTest;')
  .replace(/import \{ queryDeviceRead \} from "@\/lib\/db";/, 'const { queryDeviceRead } = globalThis.__premiumAccessTest;')
  .replace(/import \{ premiumProxyIp \} from "@\/lib\/premium-proxy";/, 'const { premiumProxyIp } = globalThis.__premiumAccessTest;');
const guard = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(source)).toString("base64")}`);
const headers = () => ({ "x-astro-device": "and_0123456789abcdef", "x-astro-platform": "android", "x-astro-premium": "astro-premium-v1",
  "x-astro-time": String(Date.now()), "x-astro-nonce": "nonce", "x-astro-key": "key", "x-astro-signature": "signature", "x-vercel-forwarded-for": "203.0.113.1" });
const request = h => new Request("https://example.com/api/premium/previews", { headers: h });
function reset() { state.blocks = []; state.logs = []; state.registered = true; state.unavailable = false; process.env.VERCEL = "1"; }

test("registered Android identity with required headers passes without bans", async () => {
  reset(); await guard.enforcePremiumAccess(request(headers())); assert.equal(state.blocks.length, 0);
});
test("missing required fields and invalid ID/marker persist both IP and device bans", async () => {
  for (const field of ["x-astro-platform", "x-astro-premium", "x-astro-time", "x-astro-nonce", "x-astro-key", "x-astro-signature"]) {
    reset(); const h = headers(); delete h[field];
    await assert.rejects(guard.enforcePremiumAccess(request(h)), error => error.code === "access_blocked");
    assert.deepEqual(state.blocks.map(b => b.kind), ["device", "ip"]);
  }
  for (const change of [{ "x-astro-device": "dev_0123456789abcdef" }, { "x-astro-premium": "wrong" }]) {
    reset(); await assert.rejects(guard.enforcePremiumAccess(request({ ...headers(), ...change })));
    assert.equal(state.blocks.length, 2);
  }
});
test("absent device still bans the source IP; unknown registered identity is banned", async () => {
  reset(); const h = headers(); delete h["x-astro-device"];
  await assert.rejects(guard.enforcePremiumAccess(request(h)));
  assert.deepEqual(state.blocks.map(b => b.kind), ["ip"]);
  reset(); state.registered = false;
  await assert.rejects(guard.enforcePremiumAccess(request(headers())));
  assert.equal(state.blocks.length, 2);
});
test("banned IP cannot bypass the guard by changing device IDs", async () => {
  reset(); await guard.blockPremiumRequest(request(headers()), "test");
  await assert.rejects(guard.enforcePremiumAccess(request({ ...headers(), "x-astro-device": "and_1111111111111111" })), error => error.code === "access_blocked");
});
test("database outages deny access without poisoning the block list", async () => {
  reset(); state.unavailable = true;
  await assert.rejects(guard.enforcePremiumAccess(request(headers())), /database unavailable/);
  assert.equal(state.blocks.length, 0);
});
test("untrusted forwarded headers cannot select an IP to ban", () => {
  reset(); delete process.env.VERCEL; delete process.env.PREMIUM_TRUSTED_IP_HEADER;
  assert.equal(guard.premiumSourceIp(request(headers())), null);
});

test("proxied visitors sharing an edge retain separate source IPs and IP blocks", async () => {
  reset();
  const secret = "test-only-access-proxy-secret";
  process.env.DOWNLOAD_SIGNING_SECRET = secret;
  const proxied = async (ip, device = "and_0123456789abcdef") => {
    let forwarded;
    await handlePremiumProxy(new Request("https://worker.test/api/premium/previews", {
      method: "POST", body: "{}", headers: { ...headers(), "x-astro-device": device, "cf-connecting-ip": ip },
    }), { SIGNING_SECRET: secret }, async (url, init) => {
      forwarded = new Request(url, { ...init, headers: { ...Object.fromEntries(init.headers), "x-vercel-forwarded-for": "198.51.100.5" } });
      return Response.json({});
    });
    return forwarded;
  };
  const first = await proxied("203.0.113.7");
  const second = await proxied("203.0.113.8", "and_1111111111111111");
  assert.equal(guard.premiumSourceIp(first), "203.0.113.7");
  assert.equal(guard.premiumSourceIp(second), "203.0.113.8");
  await guard.blockPremiumRequest(first, "fixture");
  await assert.rejects(guard.enforcePremiumAccess(await proxied("203.0.113.7")), error => error.code === "access_blocked");
  await guard.enforcePremiumAccess(second);
  assert.deepEqual(state.blocks.filter(block => block.kind === "ip"), [{ kind: "ip", hash: digest("203.0.113.7") }]);
});
