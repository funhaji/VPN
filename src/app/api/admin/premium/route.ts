import { NextRequest } from "next/server";
import { isAuthorized, limitRequest } from "@/lib/auth";
import { ensurePremiumSchema, premiumDb } from "@/lib/premium-db";
import { deletePremiumSubscription, editPremiumSubscription, issuePremium, removePremiumDevice, resetDeviceTrial, rotatePremiumKey, savePremiumServer, savePremiumServers, unblockDevice } from "@/lib/premium-service";
import { getServer, listServers, updateServerEnabled } from "@/lib/db";
import { decryptConfig } from "@/lib/crypto";
import { PremiumError } from "@/lib/premium-proof";
import { z } from "zod";
import { BodyLimitError, readBoundedBody } from "@/lib/bounded-body";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
const headers = { "Cache-Control": "no-store, private" };
function allowed(request: NextRequest) { return limitRequest(request) && isAuthorized(request); }
export async function GET(request: NextRequest) {
  if (!allowed(request)) return Response.json({ error: "Unauthorized or rate limited" }, { status: 403, headers });
  try {
    await ensurePremiumSchema();
    const sql = premiumDb();
    if (request.nextUrl.searchParams.get("serversOnly") === "1") {
      const servers = await sql`SELECT id, name, country FROM premium_servers ORDER BY name, id`;
      return Response.json({ servers }, { headers });
    }
    const [subscriptions, servers, logs, devices, enrolledDevices, bindings] = await Promise.all([
      sql`SELECT id, reference, kind, days, device_limit, traffic_limit, used_bytes, activated_at, expires_at, revoked_at,
        (SELECT COUNT(*)::int FROM premium_redemptions WHERE subscription_id = s.id) AS devices FROM premium_subscriptions s ORDER BY created_at DESC LIMIT 200`,
      sql`SELECT id, name, country, controller_node, enabled FROM premium_servers ORDER BY name`,
      sql`SELECT l.id, l.device_hash, d.device_id, l.subscription_id, l.event, l.detail, l.created_at
        FROM premium_security_logs l LEFT JOIN premium_devices d ON d.device_hash = l.device_hash ORDER BY l.id DESC LIMIT 200`,
      sql`SELECT device_hash, device_id, platform, blocked_at FROM (
        SELECT device_hash, device_id, platform, blocked_at FROM premium_devices WHERE blocked_at IS NOT NULL
        UNION ALL
        SELECT b.device_hash, MAX(b.device_id) AS device_id, NULL AS platform, MIN(b.created_at) AS blocked_at
        FROM premium_access_blocks b WHERE b.device_hash IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM premium_devices d WHERE d.device_hash = b.device_hash AND d.blocked_at IS NOT NULL)
        GROUP BY b.device_hash
      ) blocked ORDER BY blocked_at DESC LIMIT 100`,
      sql`SELECT d.device_hash, d.device_id, d.platform, d.blocked_at, d.trial_claimed_at,
        s.reference AS active_reference,
        EXISTS (SELECT 1 FROM premium_subscriptions t WHERE t.kind = 'trial' AND
          (t.id = d.active_subscription OR EXISTS (SELECT 1 FROM premium_redemptions r
            WHERE r.subscription_id = t.id AND r.device_hash = d.device_hash))) AS linked_trial
        FROM premium_devices d
        LEFT JOIN premium_subscriptions s ON s.id = d.active_subscription
        ORDER BY d.created_at DESC LIMIT 500`,
      sql`SELECT r.subscription_id, r.device_hash, d.device_id, d.platform, d.blocked_at, r.redeemed_at
        FROM premium_redemptions r JOIN premium_devices d ON d.device_hash = r.device_hash
        UNION ALL
        SELECT d.active_subscription AS subscription_id, d.device_hash, d.device_id, d.platform, d.blocked_at, d.created_at AS redeemed_at
        FROM premium_devices d WHERE d.active_subscription IS NOT NULL AND NOT EXISTS
          (SELECT 1 FROM premium_redemptions r WHERE r.subscription_id = d.active_subscription AND r.device_hash = d.device_hash)
        ORDER BY redeemed_at DESC LIMIT 1000`,
    ]);
    const [settings] = await sql`SELECT trials_enabled FROM premium_settings WHERE id = 1`;
    return Response.json({ subscriptions, servers, logs, devices, enrolledDevices, bindings, trialsEnabled: settings?.trials_enabled !== false, credentialMode: "imported" }, { headers });
  } catch { return Response.json({ error: "Premium database unavailable. Connect the main Neon database (NEON_DATABASE_URL) in Vercel env vars, or set PREMIUM_DATABASE_URL." }, { status: 503, headers }); }
}
const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("lookup-key"), keyHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({ action: z.literal("trial-settings"), enabled: z.boolean() }),
  z.object({ action: z.literal("delete-subscription"), id: z.string().uuid() }),
  z.object({ action: z.literal("issue"), days: z.number().int().min(1).max(3650), devices: z.number().int().min(1).max(100), bytes: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) }),
  z.object({ action: z.literal("server"), name: z.string().trim().min(1).max(70), country: z.string().trim().min(1).max(80), node: z.string().regex(/^[\w.-]{1,128}$/).default("imported"), rawConfig: z.string().min(2).max(262144) }),
  z.object({ action: z.literal("revoke"), id: z.string().uuid() }),
  z.object({ action: z.literal("unrevoke"), id: z.string().uuid() }),
  z.object({ action: z.literal("edit-key"), id: z.string().uuid(), days: z.number().int().min(1).max(3650), devices: z.number().int().min(1).max(100), trafficLimit: z.number().int().positive().max(Number.MAX_SAFE_INTEGER), usedBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), expiresAt: z.string().datetime().nullable() }),
  z.object({ action: z.literal("rotate-key"), id: z.string().uuid() }),
  z.object({ action: z.literal("remove-device"), id: z.string().uuid(), deviceHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({ action: z.literal("reset-trial"), deviceHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
  z.object({ action: z.literal("toggle-server"), id: z.string().uuid(), enabled: z.boolean() }),
  z.object({ action: z.literal("sync-servers") }),
  z.object({ action: z.literal("unblock-device"), deviceHash: z.string().regex(/^[A-Za-z0-9_-]{43}$/) }),
]);
export async function POST(request: NextRequest) {
  if (!allowed(request)) return Response.json({ error: "Unauthorized or rate limited" }, { status: 403, headers });
  try {
    const data = schema.safeParse(JSON.parse(await readBoundedBody(request, 300_000)));
    if (!data.success) return Response.json({ error: "Invalid premium input" }, { status: 400, headers });
    await ensurePremiumSchema();
    const input = data.data;
    if (input.action === "lookup-key") {
      const sql = premiumDb();
      const [subscription] = await sql`SELECT id, reference, kind, days, device_limit, traffic_limit, used_bytes, activated_at, expires_at, revoked_at,
        (SELECT COUNT(*)::int FROM premium_redemptions WHERE subscription_id = s.id) AS devices
        FROM premium_subscriptions s WHERE s.key_hash = ${input.keyHash}`;
      if (!subscription) return Response.json({ subscription: null, bindings: [] }, { headers });
      const bindings = await sql`SELECT ${subscription.id}::uuid AS subscription_id, d.device_hash, d.device_id, d.platform, d.blocked_at,
        COALESCE(r.redeemed_at, d.created_at) AS redeemed_at
        FROM premium_devices d LEFT JOIN premium_redemptions r
          ON r.device_hash = d.device_hash AND r.subscription_id = ${subscription.id}
        WHERE r.subscription_id IS NOT NULL OR d.active_subscription = ${subscription.id}
        ORDER BY redeemed_at DESC`;
      return Response.json({ subscription, bindings }, { headers });
    }
    if (input.action === "delete-subscription") return Response.json(await deletePremiumSubscription(input.id), { headers });
    if (input.action === "trial-settings") await premiumDb().begin(async tx => {
      await tx`UPDATE premium_settings SET trials_enabled = ${input.enabled} WHERE id = 1`;
      await tx`INSERT INTO premium_security_logs(event, detail)
        VALUES('admin_trial_settings', ${input.enabled ? "Trial activation enabled" : "Trial activation paused; existing subscriptions unchanged"})`;
    });
    if (input.action === "issue") return Response.json(await issuePremium(input.days, input.devices, input.bytes), { headers });
    if (input.action === "unblock-device") return Response.json(await unblockDevice(input.deviceHash), { headers });
    if (input.action === "edit-key") return Response.json(await editPremiumSubscription(input), { headers });
    if (input.action === "rotate-key") return Response.json(await rotatePremiumKey(input.id), { headers });
    if (input.action === "remove-device") return Response.json(await removePremiumDevice(input.id, input.deviceHash), { headers });
    if (input.action === "reset-trial") return Response.json(await resetDeviceTrial(input.deviceHash), { headers });
    if (input.action === "server") await savePremiumServer(input);
    if (input.action === "sync-servers") {
      const catalog = (await listServers(false)).filter(server => server.isPremium);
      // A missing catalog ID can also be a legitimate private-only import.
      // Preserve those rows and any prior explicit disables in the Premium panel.
      const disabled = new Set((await premiumDb()`SELECT id FROM premium_servers WHERE enabled = FALSE`).map(row => row.id));
      await savePremiumServers(catalog.map(server => ({ id: server.id, name: server.name, country: server.country,
        node: "default", enabled: server.isEnabled && !disabled.has(server.id), rawConfig: decryptConfig(server.encryptedConfig) })));
      return Response.json({ ok: true, synced: catalog.length }, { headers });
    }
    if (input.action === "toggle-server") {
      const catalogServer = await getServer(input.id);
      if (catalogServer?.isPremium) await updateServerEnabled(input.id, input.enabled);
      await premiumDb().begin(async tx => {
        await tx`UPDATE premium_servers SET enabled = ${input.enabled} WHERE id = ${input.id}`;
        await tx`INSERT INTO premium_security_logs(event, detail)
          VALUES('admin_server_toggled', ${`Private server ${input.id} ${input.enabled ? "enabled" : "disabled"}`})`;
      });
    }
    if (input.action === "revoke") await premiumDb().begin(async tx => {
      await tx`UPDATE premium_subscriptions SET revoked_at = NOW() WHERE id = ${input.id}`;
      await tx`INSERT INTO premium_security_logs(subscription_id, event, detail) VALUES(${input.id}, 'admin_revoked', 'Revoked from the admin panel')`;
    });
    if (input.action === "unrevoke") await premiumDb().begin(async tx => {
      const [subscription] = await tx`UPDATE premium_subscriptions SET revoked_at = NULL WHERE id = ${input.id} RETURNING id`;
      if (!subscription) throw new PremiumError("Subscription not found", 404);
      await tx`INSERT INTO premium_security_logs(subscription_id, event, detail)
        VALUES(${input.id}, 'admin_unrevoked', 'Revocation removed from the admin panel; expiry, usage and device blocks unchanged')`;
    });
    return Response.json({ ok: true }, { headers });
  } catch (error) {
    if (error instanceof BodyLimitError) return Response.json({ error: "Request too large" }, { status: 413, headers });
    if (error instanceof SyntaxError) return Response.json({ error: "Invalid JSON" }, { status: 400, headers });
    if (error instanceof PremiumError) return Response.json({ error: error.message }, { status: error.status, headers });
    return Response.json({ error: "Premium operation failed" }, { status: 503, headers });
  }
}
