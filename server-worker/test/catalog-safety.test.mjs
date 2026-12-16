import test from "node:test";
import assert from "node:assert/strict";
import { validateCatalog as android } from "../../../android/src/lib/catalogValidation.ts";
import { validateCatalog as windows } from "../../../windows/src/lib/catalogValidation.ts";
import { findServerDuplicates, normalizeHost, serverIdentity } from "../../src/lib/server-duplicates.ts";
import { legacyNoticeEntries } from "../../src/lib/legacy-notice-entries.ts";
import { readFile } from "node:fs/promises";
import ts from "typescript";
import { catalogGeneration } from "../../src/lib/catalog-generation.ts";

for (const [platform, validate] of [["android", android], ["windows", windows]]) {
  test(`${platform} requires literal authorization and rejects conflicting deletion`, () => {
    for (const value of [null, [], {}, { servers: [] }, { servers: [], allServersRemoved: "true" }, { servers: [{}], allServersRemoved: true }]) assert.throws(() => validate(value));
    assert.deepEqual(validate({ servers: [], allServersRemoved: true }), { servers: [], allServersRemoved: true });
    assert.deepEqual(validate({ servers: [{ id: "a" }] }), { servers: [{ id: "a" }], allServersRemoved: false });
  });
}

const candidate = (name, rawConfig) => ({ name, rawConfig, protocol: "vless" });
test("legacy removal authorization is tied to stored catalog state", () => {
  const a = { id: "a", updatedAt: "2026-01-01", isEnabled: false };
  const b = { id: "b", updatedAt: "2026-01-01", isEnabled: false };
  assert.equal(catalogGeneration([a, b]), catalogGeneration([b, a]));
  assert.notEqual(catalogGeneration([a]), catalogGeneration([{ ...a, isEnabled: true }]));
  assert.notEqual(catalogGeneration([a]), catalogGeneration([{ ...a, updatedAt: "2026-01-02" }]));
  assert.notEqual(catalogGeneration([a]), catalogGeneration([]));
});
test("duplicate configs ignore labels, UUID case, host spelling and query ordering", () => {
  const a = candidate("a", "vless://ABCDEF@example.com.:443?security=tls&type=ws#first");
  const b = candidate("b", "vless://abcdef@EXAMPLE.COM:443?type=ws&security=tls#second");
  assert.equal(findServerDuplicates([b], [a])[0].kind, "duplicate");
  assert.equal(normalizeHost("[2001:0db8:0:0:0:0:0:1]"), "2001:db8::1");
});

test("duplicate checks are isolated to the server's Free or Premium tier", () => {
  const free = candidate("Free", "vless://same@example.com:443?security=tls");
  const premium = { ...free, name: "Premium", isPremium: true };
  const sameConfigFree = { ...free, name: "Free copy" };
  const sameConfigPremium = { ...premium, name: "Premium copy" };

  assert.deepEqual(findServerDuplicates([free], [premium]), []);
  assert.deepEqual(findServerDuplicates([premium], [free]), []);
  assert.equal(findServerDuplicates([sameConfigFree], [free])[0]?.kind, "duplicate");
  assert.equal(findServerDuplicates([sameConfigPremium], [premium])[0]?.kind, "duplicate");
  assert.deepEqual(findServerDuplicates([free, premium], []), []);
  assert.equal(findServerDuplicates([premium, sameConfigPremium], [])[0]?.kind, "duplicate");
  assert.equal(findServerDuplicates([free, sameConfigFree], [])[0]?.kind, "duplicate");

  const otherPortFree = candidate("Free other port", "vless://same@example.com:8443?security=tls");
  assert.deepEqual(findServerDuplicates([otherPortFree], [premium]), []);
  assert.ok(findServerDuplicates([otherPortFree], [{ ...premium, isPremium: false }]).some(match => match.kind === "shared-credential"));
});

test("indexed duplicate matching preserves the prior matcher results and ordering", () => {
  const reference = (incoming, existing) => {
    const indexed = existing.map(server => ({ server, identity: serverIdentity(server) }));
    const matches = [];
    for (const server of incoming) {
      const identity = serverIdentity(server);
      for (const other of indexed) {
        if (server.id && server.id === other.server.id) continue;
        if (Boolean(server.isPremium) !== Boolean(other.server.isPremium)) continue;
        if (identity.exact === other.identity.exact) {
          matches.push({ incoming: server.name, existing: other.server.name, kind: "duplicate" });
          continue;
        }
        const endpointKind = identity.endpoint && identity.endpoint === other.identity.endpoint ? "shared-endpoint"
          : identity.host && identity.host === other.identity.host ? "shared-host" : null;
        if (endpointKind) matches.push({ incoming: server.name, existing: other.server.name, kind: endpointKind });
        if (identity.credential && identity.credential === other.identity.credential && identity.host && identity.host === other.identity.host)
          matches.push({ incoming: server.name, existing: other.server.name, kind: "shared-credential" });
      }
      indexed.push({ server, identity });
    }
    return matches;
  };
  let seed = 0x6d2b79f5;
  const random = () => { seed = Math.imul(seed ^ (seed >>> 15), seed | 1); seed ^= seed + Math.imul(seed ^ (seed >>> 7), seed | 61); return ((seed ^ (seed >>> 14)) >>> 0) / 4294967296; };
  const makeRows = (offset, count) => Array.from({ length: count }, (_, index) => {
    const host = Math.floor(random() * 9);
    const credential = Math.floor(random() * 13);
    const port = [443, 8443, 2053][Math.floor(random() * 3)];
    const tier = random() < 0.4;
    const rawConfig = `vless://user-${credential}@host-${host}.example:${port}?type=${Math.floor(random() * 3)}#${index}`;
    return { id: random() < 0.1 ? `id-${Math.floor(random() * 10)}` : `id-${offset + index}`, name: `row-${offset + index}`,
      protocol: "vless", rawConfig, isPremium: tier };
  });
  for (let run = 0; run < 40; run++) {
    const existing = makeRows(run * 80, 50);
    const incoming = makeRows(10_000 + run * 30, 30);
    assert.deepEqual(findServerDuplicates(incoming, existing), reference(incoming, existing));
  }
});

test("tier changes compare the whole batch in its destination tier before any updates", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/servers/route.ts", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("function findTierChangeDuplicates"), source.indexOf("export async function GET"));
  assert.ok(helper.startsWith("function findTierChangeDuplicates"));
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rawConfig = "vless://same@example.com:443?security=tls";
  const records = [
    { ...candidate("Free", rawConfig), id: id(1), encryptedConfig: rawConfig, isPremium: false },
    { ...candidate("Premium", rawConfig), id: id(2), encryptedConfig: rawConfig, isPremium: true },
    { ...candidate("Free copy", rawConfig), id: id(3), encryptedConfig: rawConfig, isPremium: false },
  ];
  let checked;
  const check = new Function("decryptConfig", "findServerDuplicates",
    `${ts.transpile(helper, { target: ts.ScriptTarget.ES2022 })}; return findTierChangeDuplicates;`)(
    value => value,
    (incoming, existing) => {
      checked = { incoming, excluded: records.filter(row => !existing.some(item => item.id === row.id)).map(row => row.id) };
      return findServerDuplicates(incoming, existing);
    });
  const promotion = check([id(1), id(1), id(2), "invalid", id(99)], true, records);
  assert.equal(promotion[0]?.kind, "duplicate");
  assert.equal(promotion[0]?.existing, "Premium");
  assert.deepEqual(checked.excluded, [id(1)]);
  assert.equal(checked.incoming[0].isPremium, true);
  const demotion = check([id(2)], false, records);
  assert.ok(demotion.some(match => match.existing === "Free"));
  const batch = check([id(1), id(3)], true, records);
  assert.ok(batch.some(match => match.incoming === "Free copy" && match.existing === "Free"));
  checked = undefined;
  assert.deepEqual(check([id(2)], true, records), []);
  assert.equal(checked, undefined);

  const branch = source.slice(source.indexOf('if (action === "set-premium")'), source.indexOf('if (action === "set-premium")') + 2300);
  assert.ok(branch.indexOf("await listServers(false)") < branch.indexOf("setServersPremiumByIds"));
  assert.ok(branch.indexOf("status: 409") < branch.indexOf("setServersPremiumByIds"));
  const edit = await readFile(new URL("../../src/app/api/admin/servers/[id]/route.ts", import.meta.url), "utf8");
  assert.match(edit, /data\.protocol !== undefined \|\| data\.isPremium !== undefined/);
  assert.match(edit, /isPremium: data\.isPremium \?\? current\.isPremium/);
});

test("bulk tier route uses a catalog snapshot and rejects conflicts before any write", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/servers/route.ts", import.meta.url), "utf8");
  const patchSource = source.slice(source.indexOf("export async function PATCH"), source.indexOf("export async function DELETE"));
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rows = [1, 2].map(n => ({ id: id(n), name: `Free ${n}`, country: "DE", protocol: "vless", host: `host${n}`,
    port: 443, isPremium: false, encryptedConfig: `encrypted-${n}` }));
  for (const conflict of [false, true]) {
    const calls = [];
    const handler = new Function("NextResponse", "limitRequest", "isAuthorized", "listServers", "findTierChangeDuplicates",
      "setServersPremiumByIds", "premiumDb", "savePremiumServers", "decryptConfig", "console", "revalidateServerCatalog",
      `${ts.transpile(patchSource, { target: ts.ScriptTarget.ES2022 }).replace("export async function PATCH", "async function PATCH")}; return PATCH;`)(
      Response, () => true, () => true,
      async () => { calls.push("catalog"); return rows; },
      (ids, tier, catalog) => { calls.push(["check", ids, tier, catalog.length]); return conflict ? [{ incoming: "Free 1", existing: "Premium 1", kind: "duplicate" }] : []; },
      async ids => { calls.push(["update", ids]); return ids.length; },
      () => async () => { calls.push("delete-mirrors"); },
      async mirrors => calls.push(["mirrors", mirrors]), raw => raw.replace("encrypted-", "raw-"), { error() {} },
      () => calls.push("revalidate"));
    const response = await handler(new Request("https://example.test/api/admin/servers", {
      method: "PATCH", body: JSON.stringify({ action: "set-premium", ids: [id(1), id(2), id(1), "invalid"], isPremium: true }),
    }));
    assert.equal(response.status, conflict ? 409 : 200);
    assert.equal(calls.filter(call => call === "catalog").length, 1);
    if (conflict) {
      assert.deepEqual(calls.map(call => Array.isArray(call) ? call[0] : call), ["catalog", "check"]);
    } else {
      assert.deepEqual(calls.filter(call => Array.isArray(call)).map(call => call[0]), ["check", "update", "mirrors"]);
      assert.deepEqual(calls.find(call => Array.isArray(call) && call[0] === "update")[1], rows.map(row => row.id));
      assert.deepEqual(calls.find(call => Array.isArray(call) && call[0] === "mirrors")[1].map(row => row.rawConfig), ["raw-1", "raw-2"]);
      assert.equal(calls.at(-1), "revalidate");
    }
  }
});

test("shared endpoints and UUIDs are visible overlaps, not exact duplicates", () => {
  const a = candidate("a", "vless://abc@example.com:443?security=tls");
  assert.equal(findServerDuplicates([candidate("b", "vless://def@example.com:443?security=tls")], [a])[0].kind, "shared-endpoint");
  assert.equal(findServerDuplicates([candidate("b", "vless://abc@example.com:8443?security=tls")], [a]).find(m => m.kind === "shared-credential")?.kind, "shared-credential");
  assert.equal(findServerDuplicates([candidate("b", "vless://abc@other.example:443?security=tls")], [a]).length, 0);
  assert.equal(findServerDuplicates([a, { ...a, name: "duplicate import" }], [])[0].kind, "duplicate");
  assert.deepEqual(findServerDuplicates([{ ...a, id: "same" }], [{ ...a, id: "same" }]), []);
});

test("all 20 bilingual notices pass the actual client catalog filters without connection targets", async () => {
  const entries = legacyNoticeEntries();
  assert.equal(entries.length, 20);
  assert.equal(new Set(entries.map(entry => entry.id)).size, 20);
  assert.equal(entries.filter(entry => /[\u0600-\u06ff]/.test(entry.name)).length, 10);
  for (const platform of ["android", "windows"]) {
    const source = await readFile(new URL(`../../../${platform}/src/App.tsx`, import.meta.url), "utf8");
    const filter = source.match(/const isUsableServer = \([\s\S]*?\n};/)?.[0];
    assert.ok(filter, `${platform} catalog filter must be located`);
    const javascript = ts.transpile(filter, { target: ts.ScriptTarget.ES2022 });
    const accepts = new Function(`${javascript}; return isUsableServer;`)();
    assert.equal(entries.filter(accepts).length, 20);
  }
  assert.ok(entries.every(entry => entry.runtimeProfile.supported === false && !entry.runtimeProfile.outbound && entry.host === null && entry.rawConfig === ""));
});
