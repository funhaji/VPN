import { createHmac, timingSafeEqual } from "node:crypto";
import { premiumProxyIp } from "@/lib/premium-proxy";

/** Country comes only from authenticated edge metadata, never a claimed client IP. */
export function directLocation(request: Request): { ip: string; country: string } | null {
  const ip = premiumProxyIp(request);
  const country = request.headers.get("x-astro-proxy-country") || "";
  const signature = request.headers.get("x-astro-location-signature") || "";
  if (!ip || !/^[A-Z]{2}$/.test(country) || country === "XX" || !/^[A-Za-z0-9_-]{43}$/.test(signature)) return null;
  const message = ["astro-direct-location-v1", request.headers.get("x-astro-proxy-time"), request.method, new URL(request.url).pathname, ip, country].join("\n");
  const expected = createHmac("sha256", process.env.DOWNLOAD_SIGNING_SECRET!.trim()).update(message).digest();
  const supplied = Buffer.from(signature, "base64url");
  return supplied.length === expected.length && timingSafeEqual(supplied, expected) ? { ip, country } : null;
}
