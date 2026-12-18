import { decryptConfig } from "@/lib/crypto";
import { listPremiumCatalogSource } from "@/lib/db";
import { ensurePremiumSchema, premiumDb } from "@/lib/premium-db";
import { savePremiumServers } from "@/lib/premium-service";
import type { TransactionSql } from "postgres";
import { PremiumError } from "@/lib/premium-proof";

async function lock(sql: TransactionSql) {
  const [row] = await sql`SELECT pg_try_advisory_xact_lock(1735289201) AS acquired`;
  if (!row?.acquired) throw new PremiumError("Premium catalog is updating. Please retry.", 503, "catalog_updating");
}

async function reconcile(sql: TransactionSql) {
  const source = await listPremiumCatalogSource();
  const catalog = source.filter(server => server.isPremium);
  await sql`UPDATE premium_servers SET controller_node = 'default'
    WHERE id = ANY(${source.map(server => server.id)}::uuid[]) AND controller_node <> 'default'`;
  const mirrors = await sql`SELECT id, name, country, config_json, enabled FROM premium_servers`;
  const byId = new Map(mirrors.map(row => [String(row.id), row]));
  const changed = [];
  for (const server of catalog) {
    const current = byId.get(server.id);
    const rawConfig = decryptConfig(server.encryptedConfig);
    let sameConfig = false;
    try { sameConfig = current !== undefined && decryptConfig(JSON.parse(current.config_json)) === rawConfig; } catch {}
    if (current && sameConfig) {
      if (current.name !== server.name || current.country !== server.country || current.enabled !== server.isEnabled) {
        await sql`UPDATE premium_servers SET name = ${server.name}, country = ${server.country}, enabled = ${server.isEnabled}
          WHERE id = ${server.id}`;
      }
    } else {
      changed.push({ id: server.id, name: server.name, country: server.country, node: "default", rawConfig, enabled: server.isEnabled });
    }
  }
  await savePremiumServers(changed, [], catalog.map(server => server.id), sql);
  await sql`UPDATE premium_settings SET catalog_pending = FALSE WHERE id = 1`;
  return { synced: catalog.length };
}

/** The advisory lock serializes catalog writes and repair across server instances.
 * The pending flag commits on a separate connection before the catalog write:
 * a crash or a failed mirror transaction therefore cannot acknowledge stale data. */
export async function mutatePremiumCatalog<T>(mutation: () => Promise<T>): Promise<T> {
  await ensurePremiumSchema();
  const sql = premiumDb();
  return sql.begin(async tx => {
    await lock(tx);
    await sql`UPDATE premium_settings SET catalog_pending = TRUE WHERE id = 1`;
    const result = await mutation();
    await reconcile(tx);
    return result;
  }) as Promise<T>;
}

export async function ensurePremiumCatalogSynchronized(force = false) {
  await ensurePremiumSchema();
  return premiumDb().begin(async tx => {
    await lock(tx);
    const [settings] = await tx`SELECT catalog_pending FROM premium_settings WHERE id = 1`;
    if (!force && settings?.catalog_pending === false) return { synced: 0 };
    return reconcile(tx);
  });
}
