import test from "node:test";
import assert from "node:assert/strict";
import { validateCatalog as android } from "../../../android/src/lib/catalogValidation.ts";
import { validateCatalog as windows } from "../../../windows/src/lib/catalogValidation.ts";
import { findServerDuplicates, normalizeHost } from "../../src/lib/server-duplicates.ts";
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

test("tier changes compare the whole batch in its destination tier before any updates", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/servers/route.ts", import.meta.url), "utf8");
  const helper = source.slice(source.indexOf("async function findTierChangeDuplicates"), source.indexOf("export async function GET"));
  assert.ok(helper.startsWith("async function findTierChangeDuplicates"));
  const id = n => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
  const rawConfig = "vless://same@example.com:443?security=tls";
  const records = [
    { ...candidate("Free", rawConfig), id: id(1), encryptedConfig: rawConfig, isPremium: false },
    { ...candidate("Premium", rawConfig), id: id(2), encryptedConfig: rawConfig, isPremium: true },
    { ...candidate("Free copy", rawConfig), id: id(3), encryptedConfig: rawConfig, isPremium: false },
  ];
  let checked;
  const check = new Function("getServer", "decryptConfig", "checkServerDuplicates",
    `${ts.transpile(helper, { target: ts.ScriptTarget.ES2022 })}; return findTierChangeDuplicates;`)(
    async value => records.find(row => row.id === value), value => value,
    async (incoming, excluded) => {
      checked = { incoming, excluded };
      return findServerDuplicates(incoming, records.filter(row => !excluded.includes(row.id)));
    });
  const promotion = await check([id(1), id(1), id(2), "invalid", id(99)], true);
  assert.equal(promotion[0]?.kind, "duplicate");
  assert.equal(promotion[0]?.existing, "Premium");
  assert.deepEqual(checked.excluded, [id(1)]);
  assert.equal(checked.incoming[0].isPremium, true);
  const demotion = await check([id(2)], false);
  assert.ok(demotion.some(match => match.existing === "Free"));
  const batch = await check([id(1), id(3)], true);
  assert.ok(batch.some(match => match.incoming === "Free copy" && match.existing === "Free"));
  checked = undefined;
  assert.deepEqual(await check([id(2)], true), []);
  assert.equal(checked, undefined);

  const branch = source.slice(source.indexOf('if (action === "set-premium")'), source.indexOf('if (action === "set-premium")') + 2300);
  assert.ok(branch.indexOf("await findTierChangeDuplicates") < branch.indexOf("await updateServer"));
  assert.ok(branch.indexOf("status: 409") < branch.indexOf("await updateServer"));
  const edit = await readFile(new URL("../../src/app/api/admin/servers/[id]/route.ts", import.meta.url), "utf8");
  assert.match(edit, /data\.protocol !== undefined \|\| data\.isPremium !== undefined/);
  assert.match(edit, /isPremium: data\.isPremium \?\? current\.isPremium/);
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
