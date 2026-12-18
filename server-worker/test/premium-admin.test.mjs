import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { createHash } from "node:crypto";

const namingSource = (await readFile(new URL("../../src/lib/server-naming.ts", import.meta.url), "utf8"))
  .replace('import { getCountryMeta, normalizeLocationCode } from "@/lib/countries";',
    'const normalizeLocationCode = value => ["DE", "FR"].includes(value) ? value : "GLOBAL"; const getCountryMeta = code => code === "FR" ? { flag: "🇫🇷", name: "France" } : { flag: "🇩🇪", name: "Germany" };');
const { namingServersForTier, createAutoNamer, planLocationRename } = await import(`data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(namingSource)).toString("base64")}`);

test("creation naming isolates tiers and includes private premium servers without double counting mirrors", () => {
  const catalog = [
    { id: "free", name: "Germany 12", country: "DE", isPremium: false },
    { id: "mirror", name: "Germany", country: "DE", isPremium: true },
  ];
  const premium = [
    { id: "mirror", name: "Germany", country: "DE" },
    { id: "private", name: "Germany 2", country: "DE" },
  ];
  assert.equal(createAutoNamer(namingServersForTier(catalog, premium, false)).next("DE"), "🇩🇪 Germany 13");
  const namer = createAutoNamer(namingServersForTier(catalog, premium, true));
  assert.equal(namer.next("DE"), "🇩🇪 Germany 3");
  assert.equal(namer.next("DE"), "🇩🇪 Germany 4");
  assert.equal(namingServersForTier(catalog, premium, true).length, 2);
});

test("premium numbering starts at one when only free servers exist", () => {
  assert.equal(createAutoNamer(namingServersForTier([{ name: "Germany 20", country: "DE" }], [], true)).next("DE"), "🇩🇪 Germany");
});

test("premium creation reserves both names of a server with a stale mirror", () => {
  const catalog = [{ id: "paid", name: "Germany 2", country: "DE", isPremium: true }];
  const premium = [{ id: "paid", name: "Germany", country: "DE" }];
  const servers = namingServersForTier(catalog, premium, true);
  assert.equal(servers.length, 1);
  assert.equal(createAutoNamer(servers).next("DE"), "🇩🇪 Germany 3");
});

test("premium creation ignores oversized sequence numbers in stored names", () => {
  const catalog = [{ id: "paid", name: "Germany", country: "DE", isPremium: true }];
  const premium = [{ id: "paid", name: "Germany 9007199254740993", country: "DE" }];
  assert.equal(createAutoNamer(namingServersForTier(catalog, premium, true)).next("DE"), "🇩🇪 Germany 2");
});

test("auto-name all numbers each tier independently and catches a stale premium mirror name", () => {
  const catalog = [
    { id: "free-1", name: "Free profile A", country: "DE" },
    { id: "paid", name: "🇩🇪 Germany", country: "DE", isPremium: true },
    { id: "free-2", name: "Free profile B", country: "DE" },
  ];
  const premium = [{ id: "paid", name: "Germany 9", country: "DE" }];
  const { changes } = planLocationRename(catalog, undefined, premium);
  assert.deepEqual(changes.map(({ id, oldName, newName }) => [id, oldName, newName]), [
    ["free-1", "Free profile A", "🇩🇪 Germany 1"],
    ["free-2", "Free profile B", "🇩🇪 Germany 2"],
    ["paid", "Germany 9", "🇩🇪 Germany"],
  ]);
});

test("selected auto-name reserves names only in the server's own tier", () => {
  const catalog = [
    { id: "free", name: "Germany 4", country: "DE" },
    { id: "paid-1", name: "Germany 2", country: "DE", isPremium: true },
    { id: "paid-2", name: "Custom profile", country: "DE", isPremium: true },
  ];
  const premium = [
    { id: "paid-1", name: "Germany", country: "DE" },
    { id: "private", name: "Germany 3", country: "DE" },
  ];
  const { changes } = planLocationRename(catalog, ["paid-2", "private"], premium);
  assert.deepEqual(changes.map(({ id, newName }) => [id, newName]), [["paid-2", "🇩🇪 Germany 4"]]);
});

test("auto-name leaves a mismatched premium location intact and reserves its displayed name", () => {
  const catalog = [
    { id: "paid-1", name: "France", country: "FR", isPremium: true },
    { id: "paid-2", name: "Custom profile", country: "DE", isPremium: true },
  ];
  const premium = [{ id: "paid-1", name: "Germany", country: "DE" }];
  const { changes, skipped } = planLocationRename(catalog, undefined, premium);
  assert.deepEqual(changes.map(({ id, newName }) => [id, newName]), [["paid-2", "🇩🇪 Germany 2"]]);
  assert.deepEqual(skipped, [{ id: "paid-1", name: "France", reason: "premium-location-mismatch" }]);
  assert.equal(createAutoNamer(namingServersForTier(catalog, premium, true)).next("DE"), "🇩🇪 Germany 3");
});

const serversRoute = await readFile(new URL("../../src/app/api/admin/servers/route.ts", import.meta.url), "utf8");
const serversPatchSource = serversRoute.slice(serversRoute.indexOf("export async function PATCH"), serversRoute.indexOf("export async function DELETE"));
const createServersPatch = new Function(
  "NextResponse", "limitRequest", "isAuthorized", "listServerNamingRows", "listPremiumNamingServers",
  "planLocationRename", "premiumDb", "renameServers", "revalidateServerCatalog", "createHash",
  stripTypeScriptTypes(serversPatchSource).replace("export async function PATCH", "return async function PATCH"),
);

test("auto-name previews without writes and applies the plan through the synchronized catalog writer", async () => {
  const freeId = "00000000-0000-0000-0000-000000000001";
  const paidId = "00000000-0000-0000-0000-000000000002";
  const catalog = [
    { id: freeId, name: "Free profile", country: "DE" },
    { id: paidId, name: "Paid profile", country: "DE", isPremium: true },
  ];
  const premium = [
    { id: paidId, name: "Germany 9", country: "DE" },
    { id: "private", name: "Germany", country: "DE" },
  ];
  const writes = [];
  const sql = async (parts, parameter) => {
    assert.match(parts.join("?"), /UPDATE premium_servers AS server SET name = incoming.name/);
    assert.ok(Array.isArray(parameter?.json));
    writes.push(["premium", parameter.json]);
  };
  sql.json = value => ({ json: value });
  const patch = createServersPatch(Response, () => true, () => true, async () => catalog, async () => premium,
    planLocationRename, () => sql, async renames => writes.push(["catalog", renames]), () => writes.push(["revalidate"]), createHash);
  const request = fields => new Request("https://example.test/api/admin/servers", {
    method: "PATCH", body: JSON.stringify({ action: "auto-name", ...fields }),
  });

  const preview = await patch(request({ preview: true }));
  assert.equal(preview.status, 200);
  const { changes, revision } = await preview.json();
  assert.match(revision, /^[0-9a-f]{64}$/);
  assert.deepEqual(changes.map(({ id, newName }) => [id, newName]), [[freeId, "🇩🇪 Germany"], [paidId, "🇩🇪 Germany 2"]]);
  assert.deepEqual(writes, []);

  catalog.push({ id: "00000000-0000-0000-0000-000000000003", name: "New profile", country: "DE" });
  const stale = await patch(request({ revision }));
  assert.equal(stale.status, 409);
  assert.deepEqual(writes, []);
  catalog.pop();

  const applied = await patch(request({ revision }));
  assert.equal(applied.status, 200);
  assert.deepEqual(await applied.json(), { ok: true, renamed: 2, unchanged: 0, skipped: 0 });
  const renames = changes.map(({ id, newName }) => ({ id, name: newName }));
  assert.deepEqual(writes, [["catalog", renames], ["revalidate"]]);
});

const route = await readFile(new URL("../../src/app/api/admin/premium/route.ts", import.meta.url), "utf8");
const body = route.match(/if \(input.action === "unrevoke"\) await premiumDb\(\).begin\(async tx => \{([\s\S]*?)\n    \}\);/)?.[1];
assert.ok(body);
const unrevoke = new (Object.getPrototypeOf(async function () {}).constructor)("tx", "input", "PremiumError", body);
class PremiumError extends Error { constructor(message, status) { super(message); this.status = status; } }

const toggleBody = route.slice(route.indexOf('if (input.action === "toggle-server")'), route.indexOf('if (input.action === "revoke")'));
const toggle = new (Object.getPrototypeOf(async function () {}).constructor)("input", "getServer", "updateServerEnabled", "premiumDb", "PremiumError", "headers", toggleBody);
test("Premium toggle uses the synchronized catalog writer and cannot revive a deleted mirror", async () => {
  const writes = [];
  const input = { action: "toggle-server", id: "server", enabled: true };
  await toggle(input, async () => ({ isPremium: true }), async (...args) => writes.push(args), assert.fail, PremiumError, {});
  assert.deepEqual(writes, [["server", true]]);
  await assert.rejects(toggle(input, async () => ({ isPremium: false }), assert.fail, assert.fail, PremiumError, {}), error => error.status === 409);
  const sql = { begin: callback => callback(async (parts) => {
    assert.match(parts.join("?"), /controller_node <> 'default' RETURNING id/);
    return [];
  }) };
  await assert.rejects(toggle(input, async () => null, assert.fail, () => sql, PremiumError, {}), error => error.status === 409);
});

test("admin unrevoke clears only revocation and records an audit event", async () => {
  const calls = [];
  await unrevoke(async (sql, ...values) => {
    calls.push({ sql: sql.join("?"), values });
    return calls.length === 1 ? [{ id: "sub" }] : [];
  }, { id: "sub" }, PremiumError);
  assert.match(calls[0].sql, /SET revoked_at = NULL/);
  assert.doesNotMatch(calls[0].sql, /SET.*(?:expires_at|used_bytes|blocked_at|active_subscription)/);
  assert.match(calls[1].sql, /admin_unrevoked/);
  assert.match(route, /z\.literal\("unrevoke"\), id: z\.string\(\)\.uuid\(\)/);
  assert.ok(route.indexOf('if (!allowed(request))', route.indexOf('export async function POST')) < route.indexOf('input.action === "unrevoke"'));
});

test("unrevoking a missing subscription returns 404 without an audit insert", async () => {
  let calls = 0;
  await assert.rejects(unrevoke(async () => { calls++; return []; }, { id: "missing" }, PremiumError), error => error.status === 404);
  assert.equal(calls, 1);
});

const service = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const accountBody = service.match(/export async function premiumAccount\(deviceHash: string\) \{([\s\S]*?)\n\}/)?.[1];
assert.ok(accountBody);
const accountFor = new (Object.getPrototypeOf(async function () {}).constructor)("premiumDb", "deviceHash", accountBody);
test("revoked subscriptions report Free state without stale quotas, slots or reference", async () => {
  const sub = { reference: "SUB-test", kind: "paid", days: 30, activated_at: new Date(), expires_at: new Date(Date.now() + 86400000),
    revoked_at: new Date(), traffic_limit: "10000", used_bytes: "1234", device_limit: 2, devices: 1 };
  const snapshot = async () => {
    let calls = 0;
    return accountFor(() => async (parts) => parts.join("").includes("premium_settings") ? [{ trials_enabled: true }] : ++calls === 1 ? [{ active_subscription: "sub", trial_claimed_at: new Date() }] : [sub], "device");
  };
  const revoked = await snapshot();
  assert.equal(revoked.active, false);
  assert.equal(revoked.revoked, true);
  for (const field of ["reference", "kind", "expiresAt", "activatedAt"]) assert.equal(revoked[field], null);
  for (const field of ["totalDays", "trafficLimit", "usedBytes", "deviceLimit", "devices"]) assert.equal(revoked[field], 0);
  sub.revoked_at = null;
  const restored = await snapshot();
  assert.equal(restored.active, true);
  assert.equal(restored.revoked, false);
  assert.equal(restored.reference, "SUB-test");
  assert.equal(restored.usedBytes, 1234);
});
