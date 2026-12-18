import { NextRequest } from "next/server";
import { authenticatePremium, digest, premiumRateLimit, PremiumError } from "@/lib/premium-proof";
import { migratePremiumNative } from "@/lib/premium-migration";
import { ensurePremiumSchema } from "@/lib/premium-db";
import { logoutPremium, premiumAccount, premiumLease, premiumAutoSession, premiumPingCatalog, premiumPingLeases, premiumPreviews, recoverPremium, redeemPremium, reportPremiumUsage } from "@/lib/premium-service";
import { BodyLimitError, readBoundedBody } from "@/lib/bounded-body";
import { blockPremiumRequest, enforcePremiumAccess, premiumSourceIp } from "@/lib/premium-access";
import { ensurePremiumCatalogSynchronized } from "@/lib/premium-catalog-sync";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = {
  "Cache-Control": "no-store, private", "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type,x-astro-premium,x-astro-device,x-astro-time,x-astro-nonce,x-astro-key,x-astro-signature,x-astro-platform,x-astro-version",
};
export function OPTIONS() { return new Response(null, { status: 204, headers }); }
export async function GET(request: NextRequest) {
  // Premium endpoints never answer anonymous requests: no proof, no data.
  return POST(request, { params: Promise.resolve({ operation: "invalid-method" }) });
}
export async function POST(request: NextRequest, context: { params: Promise<{ operation: string }> }) {
  try {
    await ensurePremiumSchema();
    const { operation } = await context.params;
    let settlementOnly = false;
    try { await enforcePremiumAccess(request); }
    catch (error) {
      // A denylist blocks entitlement access, not authenticated historical debt.
      // Only this operation may proceed, and proof still requires its pinned key.
      if (request.method !== "POST" || operation !== "usage" || !(error instanceof PremiumError) || error.code !== "access_blocked") throw error;
      settlementOnly = true;
    }
    if (request.method !== "POST") {
      await blockPremiumRequest(request, "Invalid premium request method");
      throw new PremiumError("Premium access blocked", 403, "access_blocked");
    }
    // Deployment must trust only the platform's overwritten ingress IP header.
    const ip = premiumSourceIp(request) || "unknown";
    await premiumRateLimit(`ip:${digest(ip)}`, 120);
    const body = await readBoundedBody(request, 16_384);
    // Continuity migration verifies both keys; reinstall redemption additionally
    // requires a valid paid key and atomically reserves its device slot.
    if (operation === "migrate-native") return Response.json(await migratePremiumNative(request, body), { headers });
    const identity = await authenticatePremium(request, body, { recover: operation === "recover", settleUsage: operation === "usage" });
    const { deviceHash, blocked } = identity;
    let data;
    try { data = JSON.parse(body); } catch { throw new PremiumError("Invalid JSON", 400, "bad_payload"); }
    if (!data || typeof data !== "object" || Array.isArray(data)) throw new PremiumError("Invalid body", 400, "bad_payload");
    if (["previews", "ping-catalog", "ping-leases", "lease", "auto-session"].includes(operation)) {
      await ensurePremiumCatalogSynchronized();
    }
    if (operation === "account") return Response.json(await premiumAccount(deviceHash), { headers });
    if (operation === "usage") {
      if (typeof data.sessionId !== "string" || !/^[a-f0-9-]{36}$/.test(data.sessionId) || !Number.isSafeInteger(data.totalBytes) || data.totalBytes < 0) throw new PremiumError("Invalid usage report", 400, "invalid_usage");
      const result = await reportPremiumUsage(deviceHash, data.sessionId, data.totalBytes);
      if (settlementOnly || blocked) {
        // An IP/device access ban must never turn a receipt into authorization,
        // even if the current subscription is active or the block just cleared.
        return Response.json({ ...result, account: { ...result.account, active: false, remainingMs: 0, trialAvailable: false, blocked: true },
          expiresAt: null, subscriptionExpiresAt: null, subscriptionRemainingMs: 0, remainingBytes: 0 }, { headers });
      }
      return Response.json(result, { headers });
    }
    if (operation === "previews") {
      await premiumRateLimit(`previews:${deviceHash}`, 30);
      return Response.json(await premiumPreviews(deviceHash), { headers });
    }
    if (operation === "trial" || operation === "redeem") {
      if (operation === "redeem" && "redeemed" in identity && identity.redeemed) return Response.json(await premiumAccount(deviceHash), { headers });
      if (operation === "redeem" && (typeof data.key !== "string" || !data.key.trim())) throw new PremiumError("Missing subscription key", 403, "bad_payload");
      await premiumRateLimit(`redeem:${deviceHash}`, 8);
      return Response.json(await redeemPremium(deviceHash, typeof data.key === "string" ? data.key.trim().toUpperCase() : "", operation === "trial"), { headers });
    }
    if (operation === "ping-catalog") {
      await premiumRateLimit(`ping-leases:${deviceHash}`, 8);
      try { return Response.json(await premiumPingCatalog(deviceHash, data.after, data.autoConnect === true), { headers }); }
      catch (error) {
        if (!(error instanceof PremiumError) || error.code !== "inactive_binding") throw error;
        await blockPremiumRequest(request, "Premium credential request without an active bound subscription");
        throw new PremiumError("Premium access blocked", 403, "access_blocked");
      }
    }
    if (operation === "auto-session") {
      await premiumRateLimit(`auto-session:${deviceHash}`, 30);
      if (typeof data.serverId !== "string" || typeof data.configRevision !== "string") throw new PremiumError("Invalid auto selection", 400);
      try { return Response.json(await premiumAutoSession(deviceHash, data.serverId, data.configRevision), { headers }); }
      catch (error) {
        if (!(error instanceof PremiumError) || error.code !== "inactive_binding") throw error;
        await blockPremiumRequest(request, "Premium credential request without an active bound subscription");
        throw new PremiumError("Premium access blocked", 403, "access_blocked");
      }
    }
    if (operation === "lease" || operation === "ping-leases") {
      if (!(await premiumAccount(deviceHash)).active) {
        await blockPremiumRequest(request, "Premium credential request without an active bound subscription");
        throw new PremiumError("Premium access blocked", 403, "access_blocked");
      }
      if (operation === "ping-leases") {
        await premiumRateLimit(`ping-leases:${deviceHash}`, 8);
        return Response.json(await premiumPingLeases(deviceHash, data.serverIds), { headers });
      }
      if (typeof data.serverId !== "string" || !/^[a-f0-9-]{36}$/.test(data.serverId)) throw new PremiumError("Invalid server", 400, "bad_payload");
      return Response.json(await premiumLease(deviceHash, data.serverId), { headers });
    }
    if (operation === "recover") {
      await premiumRateLimit(`recover:${deviceHash}`, 8);
      return Response.json(await recoverPremium(deviceHash), { headers });
    }
    if (operation === "logout") {
      return Response.json(await logoutPremium(deviceHash), { headers });
    }
    throw new PremiumError("Not found", 404);
  } catch (error) {
    // device_changed and identity_rejected are signing-key mismatches (overlapping
    // startup enrollment, or a reinstall). Reject them without a device/IP ban.
    if (error instanceof PremiumError && ["bad_payload", "bad_proof", "device_blocked", "replayed", "bad_protocol"].includes(error.code)) {
      try { await blockPremiumRequest(request, `Invalid premium authentication: ${error.code}`); }
      catch { return Response.json({ error: "Premium service unavailable" }, { status: 503, headers }); }
    }
    if (error instanceof BodyLimitError) return Response.json({ error: "Request too large", code: "body_too_large" }, { status: 413, headers });
    const known = error instanceof PremiumError;
    return Response.json({ error: known ? error.message : "Premium service unavailable", code: known ? error.code : "service_unavailable", supportUrl: "https://t.me/AstroVPN_Help" }, { status: known ? error.status : 503, headers });
  }
}
