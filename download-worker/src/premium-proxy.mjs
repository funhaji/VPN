// Fixed upstream and explicit routes: this must never become an open proxy.
const ORIGIN = "https://astrovpn.vercel.app";
const operations = new Set(["account", "usage", "previews", "trial", "redeem", "ping-catalog", "auto-session", "lease", "ping-leases", "recover", "logout", "migrate-native"]);
const proofHeaders = ["x-astro-premium", "x-astro-device", "x-astro-platform", "x-astro-version", "x-astro-time", "x-astro-nonce", "x-astro-key", "x-astro-signature"];
const cors = {
  "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": ["Content-Type", ...proofHeaders].join(","),
  "Cache-Control": "no-store, private",
};

export function isPremiumProxyPath(path) {
  return path === "/api/client/heartbeat" || path.startsWith("/api/premium/");
}

export async function handlePremiumProxy(request, env, upstream = fetch) {
  const path = new URL(request.url).pathname;
  const error = (status, message) => Response.json({ error: message }, { status, headers: cors });
  if (path !== "/api/client/heartbeat" && !operations.has(path.slice("/api/premium/".length))) return error(404, "Not found");
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "POST") return error(405, "Method not allowed");
  if (!env.SIGNING_SECRET) return error(503, "Premium gateway unavailable");

  // Bound the body before forwarding, including requests without Content-Length.
  const reader = request.body?.getReader();
  const chunks = [];
  let size = 0;
  try {
    if (reader) {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 16_384) { await reader.cancel(); return error(413, "Request too large"); }
        chunks.push(value);
      }
    }
  } finally { reader?.releaseLock(); }
  const body = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) { body.set(chunk, offset); offset += chunk.byteLength; }
  const headers = new Headers({ "Content-Type": "application/json", "Cache-Control": "no-store" });
  for (const name of proofHeaders) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  // Cloudflare overwrites CF-Connecting-IP. Authenticate it to the backend
  // rather than trusting caller-controlled forwarding headers or a shared edge IP.
  const ip = request.headers.get("cf-connecting-ip") || "";
  const time = String(Date.now());
  const message = ["astro-premium-proxy-v1", time, "POST", path, ip,
    headers.get("x-astro-device") || "", headers.get("x-astro-nonce") || ""].join("\n");
  const encoder = new TextEncoder();
  const key = await crypto.subtle.importKey("raw", encoder.encode(env.SIGNING_SECRET.trim()), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(message)));
  headers.set("x-astro-proxy-ip", ip);
  headers.set("x-astro-proxy-time", time);
  headers.set("x-astro-proxy-signature", btoa(String.fromCharCode(...signature)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  const country = request.cf?.country;
  if (path === "/api/client/heartbeat" && typeof country === "string" && /^[A-Z]{2}$/.test(country) && country !== "XX") {
    const location = ["astro-direct-location-v1", time, "POST", path, ip, country].join("\n");
    const proof = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(location)));
    headers.set("x-astro-proxy-country", country);
    headers.set("x-astro-location-signature", btoa(String.fromCharCode(...proof)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, ""));
  }
  try {
    // Do not retry here: the app owns failover and creates a new signed nonce.
    const response = await upstream(ORIGIN + path, { method: "POST", headers, body, redirect: "manual" });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel();
      return error(502, "Premium gateway upstream redirected");
    }
    return new Response(response.body, { status: response.status, headers: { ...cors, "Content-Type": response.headers.get("content-type") || "application/json" } });
  } catch { return error(502, "Premium gateway upstream unavailable"); }
}
