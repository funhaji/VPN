import { createPublicKey, verify } from "node:crypto";
import { premiumDb, ensurePremiumSchema } from "@/lib/premium-db";
import { digest, PREMIUM_MARKER, premiumProofMessage, premiumRateLimit, PremiumError } from "@/lib/premium-proof";

const MIGRATION_PATH = "/api/premium/migrate-native";
const LOCK_EVENT = "android_native_proof_locked_v1";
const badMigration = () => new PremiumError("Invalid migration proof", 401, "migration_bad_proof");
const rejectedMigration = () => new PremiumError("Device signing key migration rejected", 403, "migration_rejected");

function exactFields(value: unknown, fields: string[]): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every(field => Object.hasOwn(value, field));
}

function decodeMigration(value: unknown, maxBytes: number, size?: number): Buffer {
  if (typeof value !== "string" || !/^[A-Za-z0-9_-]+$/.test(value) || value.length > Math.ceil(maxBytes * 4 / 3)) throw badMigration();
  const bytes = Buffer.from(value, "base64url");
  if (bytes.length > maxBytes || (size !== undefined && bytes.length !== size) || bytes.toString("base64url") !== value) throw badMigration();
  return bytes;
}

function migrationJson(bytes: Buffer): unknown {
  const text = bytes.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(bytes)) throw badMigration();
  return JSON.parse(text);
}

function migrationKey(value: unknown): string {
  if (!exactFields(value, ["kty", "crv", "x", "y"]) || value.kty !== "EC" || value.crv !== "P-256") throw badMigration();
  decodeMigration(value.x, 32, 32);
  decodeMigration(value.y, 32, 32);
  const canonical = JSON.stringify({ kty: "EC", crv: "P-256", x: value.x, y: value.y });
  // Import validates the actual curve point, not just the JWK's shape.
  createPublicKey({ key: JSON.parse(canonical), format: "jwk" });
  return canonical;
}

/** Continuity proof only: this neither attests hardware nor repairs a stolen old key. */
export async function migratePremiumNative(request: Request, body: string) {
  let proof;
  try {
    const now = Date.now();
    const device = request.headers.get("x-astro-device") || "";
    const time = request.headers.get("x-astro-time") || "";
    const nonce = request.headers.get("x-astro-nonce") || "";
    if (request.method !== "POST" || new URL(request.url).pathname !== MIGRATION_PATH ||
      request.headers.get("x-astro-premium") !== PREMIUM_MARKER || request.headers.get("x-astro-platform") !== "android" ||
      !/^and_[a-f0-9]{16}$/.test(device) || !/^\d{13}$/.test(time) || Math.abs(now - Number(time)) > 60_000 ||
      !/^[A-Za-z0-9_-]{24,64}$/.test(nonce) || Buffer.byteLength(body, "utf8") > 4096) throw badMigration();
    const data: unknown = JSON.parse(body);
    if (!exactFields(data, ["proposal", "oldPublicKey", "oldSignature"])) throw badMigration();
    const proposalBytes = decodeMigration(data.proposal, 2048);
    const proposal = migrationJson(proposalBytes);
    if (!exactFields(proposal, ["version", "migrationId", "deviceId", "platform", "oldKeyFingerprint", "newKeyFingerprint", "issuedAt", "expiresAt"]) ||
      proposal.version !== 1 || proposal.deviceId !== device || proposal.platform !== "android" ||
      typeof proposal.issuedAt !== "string" || !/^\d{13}$/.test(proposal.issuedAt) ||
      typeof proposal.expiresAt !== "string" || !/^\d{13}$/.test(proposal.expiresAt) ||
      Number(proposal.issuedAt) > now || now >= Number(proposal.expiresAt) ||
      Number(proposal.expiresAt) !== Number(proposal.issuedAt) + 120_000) throw badMigration();
    decodeMigration(proposal.migrationId, 24, 24);
    decodeMigration(proposal.oldKeyFingerprint, 32, 32);
    decodeMigration(proposal.newKeyFingerprint, 32, 32);
    const oldKey = migrationKey(data.oldPublicKey);
    const newKey = migrationKey(migrationJson(decodeMigration(request.headers.get("x-astro-key"), 768)));
    if (oldKey === newKey || digest(oldKey) !== proposal.oldKeyFingerprint || digest(newKey) !== proposal.newKeyFingerprint) throw badMigration();
    const proposalHash = digest(proposalBytes.toString("utf8"));
    const authorization = ["astro-premium-native-migration-v1", "authorize-old-key", "https://astrovpn.vercel.app", "POST", MIGRATION_PATH, proposalHash].join("\n");
    const oldSignature = decodeMigration(data.oldSignature, 64, 64);
    const newSignature = decodeMigration(request.headers.get("x-astro-signature"), 64, 64);
    const valid = (key: string, message: string, signature: Buffer) => verify("sha256", Buffer.from(message, "utf8"),
      { key: createPublicKey({ key: JSON.parse(key), format: "jwk" }), dsaEncoding: "ieee-p1363" }, signature);
    if (!valid(oldKey, authorization, oldSignature) || !valid(newKey, premiumProofMessage(request, body), newSignature)) throw badMigration();
    proof = { device, deviceHash: digest(device), nonce, oldKey, newKey, expiresAt: Number(proposal.expiresAt), migrationId: proposal.migrationId as string,
      newKeyFingerprint: proposal.newKeyFingerprint as string,
      detail: JSON.stringify({ migrationId: proposal.migrationId, oldKeyFingerprint: proposal.oldKeyFingerprint, newKeyFingerprint: proposal.newKeyFingerprint, proposalHash }) };
  } catch { throw badMigration(); }

  await ensurePremiumSchema();
  await premiumRateLimit(`migration:${proof.deviceHash}`, 12);
  const sql = premiumDb();
  return sql.begin(async tx => {
    const [device] = await tx`SELECT * FROM premium_devices WHERE device_hash = ${proof.deviceHash} FOR UPDATE`;
    if (Date.now() >= proof.expiresAt) throw badMigration();
    if (!device || device.platform !== "android" || device.blocked_at || (device.device_id && device.device_id !== proof.device)) throw rejectedMigration();
    // This log is permanent authorization state, NOT an expiring audit/nonce record.
    // All migration writers must hold the device lock; logout/recovery must not clear it.
    const locks = await tx`SELECT detail FROM premium_security_logs WHERE device_hash = ${proof.deviceHash} AND event = ${LOCK_EVENT}`;
    const alreadyCommitted = locks.length === 1 && locks[0].detail === proof.detail && device.public_key === proof.newKey;
    if (locks.length ? !alreadyCommitted : device.public_key !== proof.oldKey) throw rejectedMigration();
    const inserted = await tx`INSERT INTO premium_nonces(device_hash, nonce, expires_at)
      VALUES(${proof.deviceHash}, ${proof.nonce}, NOW() + INTERVAL '2 minutes') ON CONFLICT DO NOTHING RETURNING nonce`;
    if (!inserted.length) throw new PremiumError("Replayed migration request", 409, "migration_replayed");
    if (!alreadyCommitted) {
      // CAS is defense in depth; never change identity, entitlement or accounting fields.
      const changed = await tx`UPDATE premium_devices SET public_key = ${proof.newKey}
        WHERE device_hash = ${proof.deviceHash} AND public_key = ${proof.oldKey} AND platform = 'android' AND blocked_at IS NULL RETURNING public_key`;
      if (changed.length !== 1) throw rejectedMigration();
      await tx`INSERT INTO premium_security_logs(device_hash, event, detail) VALUES(${proof.deviceHash}, ${LOCK_EVENT}, ${proof.detail})`;
    }
    return { migrationId: proof.migrationId, newKeyFingerprint: proof.newKeyFingerprint, status: alreadyCommitted ? "already_committed" : "migrated" };
  });
}
