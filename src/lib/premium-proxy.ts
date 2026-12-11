import { createHmac, timingSafeEqual } from "node:crypto";
import { isIP } from "node:net";

/** Only trust the visitor IP when authenticated by our Cloudflare gateway. */
export function premiumProxyIp(request: Request): string | null {
  const secret = process.env.DOWNLOAD_SIGNING_SECRET?.trim();
  const ip = request.headers.get("x-astro-proxy-ip") || "";
  const time = request.headers.get("x-astro-proxy-time") || "";
  const signature = request.headers.get("x-astro-proxy-signature") || "";
  if (!secret || !isIP(ip) || !/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 60_000 || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const message = ["astro-premium-proxy-v1", time, request.method, new URL(request.url).pathname, ip,
    request.headers.get("x-astro-device") || "", request.headers.get("x-astro-nonce") || ""].join("\n");
  const expected = createHmac("sha256", secret).update(message).digest();
  const supplied = Buffer.from(signature, "base64url");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? ip : null;
}
