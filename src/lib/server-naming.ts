import { getCountryMeta, normalizeLocationCode } from "@/lib/countries";

/**
 * Location-based server naming.
 *
 * Names look like "🇩🇪 Germany", "🇩🇪 Germany 2", "🇩🇪 Germany 3", ...
 * Numbering is per country within each tier, across all protocols. This
 * module is shared by the admin UI (previews) and the API (assignment).
 */

export type NamingServer = {
  id?: string;
  name: string;
  country: string;
  alternateName?: string;
};

export type IdentifiedNamingServer = NamingServer & { id: string };

const storedNames = (server: NamingServer) =>
  server.alternateName === undefined ? [server.name] : [server.name, server.alternateName];

const withPremiumMirror = <T extends NamingServer>(server: T, mirror: NamingServer) => {
  const country = resolveServerCountry(mirror);
  return {
    ...server,
    country: country === "GLOBAL" ? server.country : country,
    alternateName: mirror.name === server.name ? undefined : mirror.name,
  };
};

/** Count each premium ID once, but reserve its names in both stores. */
export const namingServersForTier = (
  catalog: (NamingServer & { isPremium?: boolean })[],
  premium: NamingServer[],
  isPremium: boolean,
): NamingServer[] => {
  if (!isPremium) return catalog.filter(server => !server.isPremium);
  const merged = new Map<string, NamingServer>();
  for (const server of [...catalog.filter(server => server.isPremium), ...premium]) {
    const key = server.id ?? `${server.country}|${server.name}`;
    const previous = merged.get(key);
    merged.set(key, previous ? withPremiumMirror(previous, server) : server);
  }
  return [...merged.values()];
};

const MAX_NAME_LENGTH = 70;

const LEADING_EMOJI = /^(?:[\u{1F1E6}-\u{1F1FF}]{2}|[\p{Emoji_Presentation}\p{Extended_Pictographic}])\s*/u;

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const stripFlag = (value: string) => value.trim().replace(LEADING_EMOJI, "").replace(/^[-–—:\s]+/, "").trim();

const nameKey = (value: string) => stripFlag(value).replace(/\s+/g, " ").toLowerCase();

/** Resolve the country code of a server, falling back to its name. */
export const resolveServerCountry = (server: Pick<NamingServer, "name" | "country">): string => {
  const fromCountry = normalizeLocationCode(server.country);
  if (fromCountry !== "GLOBAL") return fromCountry;
  return normalizeLocationCode(server.name);
};

/** Base name for a country, e.g. "🇩🇪 Germany". Null if the location is unknown. */
export const locationBaseName = (countryCode: string): { flag: string; label: string } | null => {
  const code = normalizeLocationCode(countryCode);
  if (code === "GLOBAL") return null;
  const meta = getCountryMeta(code);
  return { flag: meta.flag, label: meta.name };
};

const formatName = (base: { flag: string; label: string }, index: number | null) => {
  const suffix = index === null ? "" : ` ${index}`;
  const label = base.label.slice(0, MAX_NAME_LENGTH - base.flag.length - 1 - suffix.length).trim();
  return `${base.flag} ${label}${suffix}`;
};

/**
 * Returns the number encoded in a name that follows the location pattern,
 * 1 for the bare base name ("Germany" counts as #1), or null if it doesn't match.
 */
const parseLocationIndex = (name: string, label: string): number | null => {
  const match = stripFlag(name).match(new RegExp(`^${escapeRegExp(label)}(?:\\s*#?\\s*(\\d+))?$`, "i"));
  if (!match) return null;
  const index = Number(match[1] ?? 1);
  return Number.isSafeInteger(index) ? Math.max(1, index) : null;
};

const nextLocationIndex = (index: number) => index === Number.MAX_SAFE_INTEGER ? 1 : index + 1;

/**
 * Allocator for new servers. Each call to `next` returns the next free
 * location name for that country, taking previously allocated names in the
 * same batch into account.
 *
 * - First server of a country: "🇩🇪 Germany"
 * - Following ones: number = max(highest existing number, servers in country) + 1
 */
export const createAutoNamer = (existing: NamingServer[]) => {
  const usedNames = new Set(existing.flatMap(storedNames).map(nameKey));
  const perCountry = new Map<string, { count: number; maxIndex: number }>();

  const stateFor = (code: string, label: string) => {
    let state = perCountry.get(code);
    if (!state) {
      state = { count: 0, maxIndex: 0 };
      for (const server of existing) {
        if (resolveServerCountry(server) !== code) continue;
        state.count += 1;
        for (const name of storedNames(server)) {
          const index = parseLocationIndex(name, label);
          if (index !== null) state.maxIndex = Math.max(state.maxIndex, index);
        }
      }
      perCountry.set(code, state);
    }
    return state;
  };

  return {
    /** Returns the generated name, or null if the country is unknown. */
    next(countryCode: string): string | null {
      const code = normalizeLocationCode(countryCode);
      const base = locationBaseName(code);
      if (!base) return null;
      const state = stateFor(code, base.label);

      let index: number | null = state.count === 0 && state.maxIndex === 0 ? null : nextLocationIndex(Math.max(state.count, state.maxIndex));
      let name = formatName(base, index);
      while (usedNames.has(nameKey(name))) {
        index = nextLocationIndex(index ?? 1);
        name = formatName(base, index);
      }

      usedNames.add(nameKey(name));
      state.count += 1;
      state.maxIndex = Math.max(state.maxIndex, index ?? 1);
      return name;
    },
  };
};

/** Convenience: preview the name the next server in a country would get. */
export const previewAutoName = (existing: NamingServer[], countryCode: string, count = 1): string[] => {
  const namer = createAutoNamer(existing);
  const names: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const name = namer.next(countryCode);
    if (!name) break;
    names.push(name);
  }
  return names;
};

export type RenamePlanItem = {
  id: string;
  country: string;
  oldName: string;
  newName: string;
};

export type RenamePlan = {
  changes: RenamePlanItem[];
  unchanged: number;
  skipped: { id: string; name: string; reason?: "premium-location-mismatch" }[];
};

const planTierLocationRename = (
  servers: IdentifiedNamingServer[],
  targets: ReadonlySet<string> | null,
): RenamePlan => {
  const isTarget = (id: string) => !targets || targets.has(id);

  const groups = new Map<string, IdentifiedNamingServer[]>();
  const skipped: RenamePlan["skipped"] = [];
  const reservedNames = new Set<string>();
  for (const server of servers) {
    const code = resolveServerCountry(server);
    if (!isTarget(server.id) || code === "GLOBAL") {
      for (const name of storedNames(server)) reservedNames.add(nameKey(name));
    }
    if (code === "GLOBAL") {
      if (isTarget(server.id)) skipped.push({ id: server.id, name: server.name });
      continue;
    }
    const group = groups.get(code);
    if (group) group.push(server);
    else groups.set(code, [server]);
  }

  const changes: RenamePlanItem[] = [];
  let unchanged = 0;

  for (const [code, group] of groups) {
    const base = locationBaseName(code);
    if (!base) continue;
    const targeted = group.filter((server) => isTarget(server.id));
    if (targeted.length === 0) continue;

    const assigned: string[] = [];
    if (targeted.length === group.length) {
      if (group.length === 1 && !reservedNames.has(nameKey(formatName(base, null)))) {
        assigned.push(formatName(base, null));
      } else {
        let index = 1;
        for (let i = 0; i < targeted.length; i += 1) {
          while (reservedNames.has(nameKey(formatName(base, index)))) index += 1;
          assigned.push(formatName(base, index));
          index += 1;
        }
      }
    } else {
      const usedIndexes = new Set<number>();
      for (const server of group) {
        if (isTarget(server.id)) continue;
        for (const name of storedNames(server)) {
          const parsed = parseLocationIndex(name, base.label);
          if (parsed !== null) usedIndexes.add(parsed);
        }
      }
      let index = 1;
      for (let i = 0; i < targeted.length; i += 1) {
        while (usedIndexes.has(index) || reservedNames.has(nameKey(formatName(base, index)))) index += 1;
        assigned.push(formatName(base, index));
        index += 1;
      }
    }

    targeted.forEach((server, i) => {
      const newName = assigned[i];
      const oldName = newName === server.name ? server.alternateName ?? server.name : server.name;
      if (newName === oldName) {
        unchanged += 1;
      } else {
        changes.push({ id: server.id, country: code, oldName, newName });
      }
    });
  }

  return { changes, unchanged, skipped };
};

/** Plan renames in catalog order, with separate country numbering for each tier. */
export const planLocationRename = (
  servers: (IdentifiedNamingServer & { isPremium?: boolean })[],
  targetIds?: Iterable<string>,
  premiumServers: IdentifiedNamingServer[] = [],
): RenamePlan => {
  const targets = targetIds ? new Set(targetIds) : null;
  const freePlan = planTierLocationRename(servers.filter((server) => !server.isPremium), targets);

  const privateServers = new Map(premiumServers.map((server) => [server.id, server]));
  const premiumTargets = new Set<string>();
  const conflicts: RenamePlan["skipped"] = [];
  const premiumCatalog = servers.filter((server) => server.isPremium).map((server) => {
    const mirror = privateServers.get(server.id);
    const merged = mirror ? withPremiumMirror(server, mirror) : server;
    privateServers.delete(server.id);

    if (!targets || targets.has(server.id)) {
      const country = resolveServerCountry(server);
      if (country !== "GLOBAL" && country !== resolveServerCountry(merged)) {
        conflicts.push({ id: server.id, name: server.name, reason: "premium-location-mismatch" });
      } else {
        premiumTargets.add(server.id);
      }
    }
    return merged;
  });
  // Premium-only entries reserve names but are outside the catalog action's scope.
  const premiumPlan = planTierLocationRename([...premiumCatalog, ...privateServers.values()], premiumTargets);

  return {
    changes: [...freePlan.changes, ...premiumPlan.changes],
    unchanged: freePlan.unchanged + premiumPlan.unchanged,
    skipped: [...freePlan.skipped, ...premiumPlan.skipped, ...conflicts],
  };
};
