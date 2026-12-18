import { createHash, createPublicKey, verify } from "node:crypto";
import { premiumDb, ensurePremiumSchema } from "@/lib/premium-db";

export const PREMIUM_MARKER = "astro-premium-v1";
export class PremiumError extends Error {
  public status: number;
  public code: string;
  constructor(message: string, status = 400, code = "premium_error") {
    super(message);
    this.status = status;
    this.code = code;
  }
}
export const digest = (value: string) => createHash("sha256").update(value).digest("base64url");

export function premiumProofMessage(request: Request, body: string) {
  const device = request.headers.get("x-astro-device") || "";
  const platform = request.headers.get("x-astro-platform") || "";
  const marker = request.headers.get("x-astro-premium") || "";
  const time = request.headers.get("x-astro-time") || "";
  const nonce = request.headers.get("x-astro-nonce") || "";
  return [PREMIUM_MARKER, request.method, new URL(request.url).pathname, device, platform, marker, time, nonce, digest(body)].join("\n");
}

export async function premiumRateLimit(bucket: string, max: number) {
  const sql = premiumDb();
  const [row] = await sql`INSERT INTO premium_request_limits(bucket) VALUES(${bucket})
    ON CONFLICT(bucket) DO UPDATE SET
      hits = CASE WHEN premium_request_limits.window_start < NOW() - INTERVAL '1 minute' THEN 1 ELSE premium_request_limits.hits + 1 END,
      window_start = CASE WHEN premium_request_limits.window_start < NOW() - INTERVAL '1 minute' THEN NOW() ELSE premium_request_limits.window_start END
    RETURNING hits`;
  if (row.hits > max) throw new PremiumError("Too many requests. Try again shortly.", 429, "rate_limited");
}

export async function authenticatePremium(request: Request, body: string, options?: { recover?: boolean; settleUsage?: boolean }) {
  await ensurePremiumSchema();
  const sql = premiumDb();
  const device = request.headers.get("x-astro-device") || "";
  const time = request.headers.get("x-astro-time") || "";
  const nonce = request.headers.get("x-astro-nonce") || "";
  const key = request.headers.get("x-astro-key") || "";
  const signature = request.headers.get("x-astro-signature") || "";
  const platform = request.headers.get("x-astro-platform") || "";
  const version = request.headers.get("x-astro-version") || "";
  const marker = request.headers.get("x-astro-premium") || "";
  // Historical settlement is not enrollment, recovery or credential access.
  const settleUsage = options?.settleUsage === true && request.method === "POST" && new URL(request.url).pathname === "/api/premium/usage";
  if (!/^[\w.:-]{8,128}$/.test(device) || !/^\d{13}$/.test(time) || Math.abs(Date.now() - Number(time)) > 60_000 ||
    !/^[A-Za-z0-9_-]{24,64}$/.test(nonce) || key.length > 1024 || !/^[A-Za-z0-9_-]{86}$/.test(signature) ||
    (settleUsage && platform === "android" && !/^and_[a-f0-9]{16}$/.test(device))) {
    throw new PremiumError("Invalid device proof", 401, "bad_proof");
  }
  const deviceHash = digest(device);
  let canonicalKey: string;
  try {
    const jwk = JSON.parse(Buffer.from(key, "base64url").toString());
    if (jwk.kty !== "EC" || jwk.crv !== "P-256" || typeof jwk.x !== "string" || typeof jwk.y !== "string" || jwk.d) throw new Error();
    canonicalKey = JSON.stringify({ kty: "EC", crv: "P-256", x: jwk.x, y: jwk.y });
    const message = premiumProofMessage(request, body);
    // Transition: older clients sign the app version into the proof; accept both shapes.
    const legacy = ["astro-premium-v1", request.method, new URL(request.url).pathname, device, platform, version, marker, time, nonce, digest(body)].join("\n");
    const verifyKey = { key: createPublicKey({ key: JSON.parse(canonicalKey), format: "jwk" }), dsaEncoding: "ieee-p1363" } as const;
    const sig = Buffer.from(signature, "base64url");
    if (!verify("sha256", Buffer.from(message), verifyKey, sig) && !verify("sha256", Buffer.from(legacy), verifyKey, sig)) throw new Error();
  } catch { throw new PremiumError("Invalid device proof", 401, "bad_proof"); }
  // Only enrolled identities with the pinned key may trigger a punitive action.
  const [existing] = await sql`SELECT * FROM premium_devices WHERE device_hash = ${deviceHash}`;
  const keyChanged = existing && existing.public_key !== canonicalKey;
  if (settleUsage && !existing) throw new PremiumError("Enrolled device required for usage settlement", 403, "identity_rejected");
  if (keyChanged) {
    // Reinstall preserves Android ID, but destroys app/Keystore keys. An ID
    // alone cannot authorize replacement; require a valid paid key and a slot.
    const changed = () => new PremiumError("Enter your existing subscription key in Account to restore access after reinstalling. For a trial or a lost subscription key, contact Astro VPN support.", 403, "device_changed");
    if (platform !== "android" || existing.platform !== platform || !/^and_[a-f0-9]{16}$/.test(device) ||
        marker !== PREMIUM_MARKER || request.method !== "POST" ||
        new URL(request.url).pathname !== "/api/premium/redeem") throw changed();
    let subscriptionKey: string;
    try {
      const data = JSON.parse(body);
      subscriptionKey = typeof data?.key === "string" ? data.key.trim().toUpperCase() : "";
    } catch { throw changed(); }
    if (!/^ASTRO-[A-F0-9]{48}$/.test(subscriptionKey)) throw changed();
    await premiumRateLimit(`key-recovery:${deviceHash}`, 8);
    await sql.begin(async tx => {
      const [current] = await tx`SELECT * FROM premium_devices WHERE device_hash = ${deviceHash} FOR UPDATE`;
      if (!current || current.blocked_at || current.platform !== platform || current.public_key !== existing.public_key) throw changed();
      const [subscription] = await tx`SELECT s.* FROM premium_subscriptions s
        WHERE s.key_hash = ${digest(subscriptionKey)} AND s.kind = 'paid' AND s.revoked_at IS NULL
        AND (s.expires_at IS NULL OR s.expires_at > NOW()) AND s.used_bytes < s.traffic_limit
        FOR UPDATE OF s`;
      if (!subscription) throw new PremiumError("Key is invalid, expired or exhausted", 403, "subscription_invalid");
      const [claimed] = await tx`SELECT 1 FROM premium_redemptions WHERE subscription_id = ${subscription.id} AND device_hash = ${deviceHash}`;
      if (!claimed) {
        const [count] = await tx`SELECT COUNT(*)::int AS count FROM premium_redemptions WHERE subscription_id = ${subscription.id}`;
        if (count.count >= subscription.device_limit) throw new PremiumError("Subscription device limit reached", 403, "device_limit");
      }
      const inserted = await tx`INSERT INTO premium_nonces(device_hash, nonce, expires_at)
        VALUES(${deviceHash}, ${nonce}, NOW() + INTERVAL '2 minutes') ON CONFLICT DO NOTHING RETURNING nonce`;
      if (!inserted.length) throw new PremiumError("Replayed request", 409, "replayed");
      if (!claimed) await tx`INSERT INTO premium_redemptions(subscription_id, device_hash) VALUES(${subscription.id}, ${deviceHash})`;
      await tx`UPDATE premium_subscriptions SET activated_at = COALESCE(activated_at, NOW()), expires_at = COALESCE(expires_at, NOW() + days * INTERVAL '1 day') WHERE id = ${subscription.id}`;
      await tx`INSERT INTO premium_redemptions(subscription_id, device_hash)
        SELECT id, ${deviceHash} FROM premium_subscriptions WHERE id = ${current.active_subscription} AND kind = 'trial'
        ON CONFLICT (subscription_id, device_hash) DO NOTHING`;
      await tx`UPDATE premium_devices SET active_subscription = ${subscription.id} WHERE device_hash = ${deviceHash}`;
      await tx`UPDATE premium_devices SET public_key = ${canonicalKey}, device_id = ${device} WHERE device_hash = ${deviceHash}`;
      await tx`INSERT INTO premium_security_logs(device_hash, subscription_id, event, detail)
        VALUES(${deviceHash}, ${subscription.id}, 'android_key_recovered', 'Paid key redeemed and signing key restored atomically; identity and accounting history preserved')`;
    });
    return { deviceHash, platform, blocked: false, redeemed: true };
  }
  if (existing?.blocked_at && !settleUsage) throw new PremiumError("Device blocked. DM @AstroVPN_Help and send your subscription key privately. Never post it publicly.", 403, "device_blocked");
  await premiumRateLimit(`device:${deviceHash}`, 90);
  // Reject captured proofs before any punitive side effects.
  const inserted = await sql`INSERT INTO premium_nonces(device_hash, nonce, expires_at) VALUES(${deviceHash}, ${nonce}, NOW() + INTERVAL '2 minutes') ON CONFLICT DO NOTHING RETURNING nonce`;
  if (!inserted.length) throw new PremiumError("Replayed request", 409, "replayed");
  if (marker !== PREMIUM_MARKER || !["android", "windows"].includes(platform)) {
    if (existing && !keyChanged) {
      await sql.begin(async tx => {
        const [current] = await tx`SELECT active_subscription FROM premium_devices WHERE device_hash = ${deviceHash} FOR UPDATE`;
        await tx`UPDATE premium_devices SET blocked_at = NOW() WHERE device_hash = ${deviceHash}`;
        if (current?.active_subscription) await tx`UPDATE premium_subscriptions SET revoked_at = NOW() WHERE id = ${current.active_subscription}`;
        await tx`INSERT INTO premium_security_logs(device_hash, subscription_id, event, detail)
          VALUES(${deviceHash}, ${current?.active_subscription ?? null}, 'authenticated_protocol_violation', 'Signed request used invalid marker or platform; device blocked and subscription revoked')`;
      });
    }
    throw new PremiumError("Invalid client protocol. DM @AstroVPN_Help and send your subscription key privately. Never post it publicly.", 403, "bad_protocol");
  }
  if (existing && existing.platform !== platform) throw new PremiumError("Device platform does not match enrollment", 403, "identity_rejected");
  if (!settleUsage) await sql`INSERT INTO premium_devices(device_hash, public_key, platform) VALUES(${deviceHash}, ${canonicalKey}, ${platform}) ON CONFLICT DO NOTHING`;
  // Recheck after concurrent enrollment: INSERT ON CONFLICT must not authorize a different key.
  // A key mismatch is rejected without a device or IP ban. A block that landed
  // during enrollment still uses the punitive device_blocked code, except for
  // receipt-only settlement, whose response cannot authorize a blocked device.
  const [pinned] = await sql`SELECT * FROM premium_devices WHERE device_hash = ${deviceHash}`;
  if (!pinned) throw new PremiumError("Device identity rejected", 403, "identity_rejected");
  if (pinned.public_key !== canonicalKey) throw new PremiumError("Device identity rejected", 403, "identity_rejected");
  if (pinned.platform !== platform) throw new PremiumError("Device platform does not match enrollment", 403, "identity_rejected");
  if (pinned.blocked_at) {
    if (!settleUsage) throw new PremiumError("Device blocked. DM @AstroVPN_Help and send your subscription key privately. Never post it publicly.", 403, "device_blocked");
  }
  await sql`UPDATE premium_devices SET device_id = ${device} WHERE device_hash = ${deviceHash}`;
  await sql`DELETE FROM premium_nonces WHERE expires_at < NOW()`;
  return { deviceHash, platform: pinned.platform, blocked: Boolean(pinned.blocked_at) };
}
