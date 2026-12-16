import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { revalidatePath } from "next/cache";
import { listServers, replaceServers } from "@/lib/db";
import { encryptConfig } from "@/lib/crypto";
import { isAuthorized, limitRequest } from "@/lib/auth";
import { detectProfileMetadata } from "@/lib/profile-import";
import { serverInputSchema } from "@/lib/validation";
import { normalizeLocationCode } from "@/lib/countries";
import { z } from "zod";
import { checkServerDuplicates } from "@/lib/duplicate-check";
import { savePremiumServers } from "@/lib/premium-service";

export const dynamic = "force-dynamic";

const revalidateServerCatalog = (): void => {
  revalidatePath("/api/servers");
};

const normalizeEndpoint = (
  input: { host?: string; port?: number; rawConfig: string },
): { host: string; port: number } => {
  if (input.host && input.port) {
    return { host: input.host, port: input.port };
  }

  const detected = detectProfileMetadata(input.rawConfig, "custom:tcp");
  const host = input.host ?? detected.host ?? "embedded-config";
  const portValue = input.port ?? detected.port ?? 443;
  const port = Number.isFinite(portValue) && portValue > 0 ? portValue : 443;
  return { host, port };
};

const bulkReplaceSchema = z.object({
  oldIds: z.array(z.string().uuid()).min(1),
  servers: z.array(serverInputSchema).min(1),
});

export async function POST(request: NextRequest) {
  if (!limitRequest(request)) {
    return NextResponse.json({ error: "Too many requests" }, { status: 429 });
  }
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }

  try {
    const json = await request.json();
    const parsed = bulkReplaceSchema.safeParse(json);
    if (!parsed.success) {
      return NextResponse.json(
        { error: "Invalid payload", details: parsed.error.issues },
        { status: 400 },
      );
    }

    const oldIds = parsed.data.oldIds.map(id => id.toLowerCase());
    const catalog = new Map((await listServers(false)).map(server => [server.id, server]));
    if (new Set(oldIds).size !== oldIds.length || oldIds.some(id => !catalog.has(id))) {
      return NextResponse.json({ error: "Selection changed. Reload the catalog before replacing servers." }, { status: 409 });
    }
    // Older editors omit the tier, and the create schema defaults it to Free.
    // Replace in selection order, including when one slot expands to many.
    const servers = parsed.data.servers.map((data, i) => ({ ...data,
      isPremium: catalog.get(oldIds[i] ?? oldIds[0])!.isPremium,
    }));
    const duplicates = await checkServerDuplicates(servers, oldIds);
    const duplicate = duplicates.find(match => match.kind === "duplicate");
    if (duplicate) return NextResponse.json({ error: `Duplicate server: ${duplicate.incoming} matches ${duplicate.existing}`, duplicates }, { status: 409 });

    const itemsToInsert = servers.map(data => {
      const endpoint = normalizeEndpoint(data);
      const rawCountry = (data.country && data.country !== "XX" && data.country !== "GLOBAL")
        ? data.country
        : data.name;
      const safeCountry = normalizeLocationCode(rawCountry);
      return {
        id: randomUUID(),
        name: data.name,
        protocol: data.protocol,
        host: endpoint.host,
        port: endpoint.port,
        country: safeCountry,
        isEnabled: data.isEnabled,
        isPremium: data.isPremium,
        options: data.options,
        encryptedConfig: encryptConfig(data.rawConfig),
      };
    });

    const result = await replaceServers(oldIds, itemsToInsert);
    const premiumRecords = itemsToInsert.flatMap((item, index) => item.isPremium ? [{
      id: item.id, name: item.name, country: item.country, enabled: item.isEnabled,
      node: servers[index].premiumNode ?? "default", rawConfig: servers[index].rawConfig,
    }] : []);
    revalidateServerCatalog();
    try { await savePremiumServers(premiumRecords, oldIds.filter(id => catalog.get(id)!.isPremium)); }
    catch (error) {
      console.error("Failed to refresh replacement premium mirrors:", error);
      return NextResponse.json({ error: "Catalog replaced, but Premium sync failed. Reload and sync in Premium → Servers." }, { status: 503 });
    }
    return NextResponse.json({ ok: true, ...result });
  } catch (error) {
    return NextResponse.json(
      { error: error instanceof Error ? error.message : "Bulk replace failed" },
      { status: 500 },
    );
  }
}
