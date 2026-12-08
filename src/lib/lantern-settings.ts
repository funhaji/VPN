import { getSetting, setSetting, invalidateServerCatalogCache } from "@/lib/db";

export function isLanternServer(server: { protocol?: string; runtimeProfile?: { engine?: unknown } }): boolean {
  return server.protocol?.toLowerCase().startsWith("lantern:") === true || server.runtimeProfile?.engine === "lantern";
}
export async function lanternEnabled(): Promise<boolean> {
  return (await getSetting("lantern_enabled")) !== "false";
}
export async function setLanternEnabled(enabled: boolean) {
  await setSetting("lantern_enabled", String(enabled));
  invalidateServerCatalogCache();
}
