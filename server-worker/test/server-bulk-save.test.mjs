import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { z } from "zod";
import { serverInputSchema, updateServerSchema } from "../../src/lib/validation.ts";

const db = await readFile(new URL("../../src/lib/db.ts", import.meta.url), "utf8");
const service = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const route = await readFile(new URL("../../src/app/api/admin/servers/route.ts", import.meta.url), "utf8");
const records = Array.from({ length: 276 }, (_, i) => ({
  id: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, name: `Türkiye ${i + 1}`, country: "TR",
  protocol: "vless:tcp", host: `node-${i}.example`, port: 443, isEnabled: true, isPremium: i % 2 === 0,
  options: { extra: {} }, encryptedConfig: { version: 3, cipherText: "encrypted", salt: "salt", iv: "iv", authTag: "tag" },
  rawConfig: `private-fixture-${i}`, node: "default",
}));
const createCatalog = query => new Function("queryWrite", stripTypeScriptTypes(db.slice(
  db.indexOf("export const createServer ="), db.indexOf("export const replaceServers ="))).replaceAll("export ", "") +
  ";return { createServer, createServers };")(query);
const createPremiumTierUpdater = query => new Function("queryWrite", stripTypeScriptTypes(db.slice(
  db.indexOf("export const setServersPremiumByIds"), db.indexOf("export const deleteServersByIds"))).replaceAll("export ", "") +
  ";return setServersPremiumByIds;")(query);
const createPremium = (sql, schema = async () => {}) => new Function("premiumDb", "encryptConfig", "randomUUID", "ensurePremiumSchema",
  stripTypeScriptTypes(service.slice(service.indexOf("export async function savePremiumServer"))).replaceAll("export ", "") +
  ";return { savePremiumServer, savePremiumServers };")(() => sql, raw => ({ cipherText: `encrypted:${raw}` }), () => "generated", schema);

test("276 catalog rows use one atomic write, preserve input order, and do not rewrite existing rows", async () => {
  const calls = [];
  const api = createCatalog(async (parts, ...values) => calls.push({ sql: parts.join("?"), values }));
  await api.createServers([]);
  assert.equal(calls.length, 0);
  await api.createServers(records);
  assert.equal(calls.length, 1);
  const { sql, values } = calls[0];
  assert.match(sql, /WITH allocation AS/);
  assert.match(sql, /INSERT INTO app_settings/);
  assert.match(sql, /ON CONFLICT \(key\) DO UPDATE/);
  assert.match(sql, /GREATEST\(app_settings.value::bigint/);
  assert.match(sql, /allocation.first_order \+ x.sort_order/);
  assert.doesNotMatch(sql, /UPDATE vpn_servers|ROW_NUMBER/);
  const rows = JSON.parse(values.find(value => typeof value === "string" && value.startsWith("[")));
  assert.deepEqual(rows.map(row => row.id), records.map(row => row.id));
  assert.deepEqual(rows.map(row => row.sort_order), records.map((_, i) => i));
  assert.equal(rows[12].name, "Türkiye 13");
  assert.equal(rows[12].sort_order, 12);
  assert.equal(rows.at(-1).config_version, 3);
  assert.deepEqual(rows.map(row => row.is_premium), records.map(row => row.isPremium));
  await api.createServer(records[0]);
  assert.match(calls[1].sql, /WITH allocation AS/, "single and bulk saves share append semantics");
  await api.createServer({ ...records[0], sortOrder: 7 });
  assert.doesNotMatch(calls[2].sql, /WITH allocation/);
  assert.equal(calls[2].values.at(-1), 7);
});

test("bulk tier changes update all selected catalog rows with one statement", async () => {
  const calls = [];
  const update = createPremiumTierUpdater(async (parts, ...values) => {
    calls.push({ sql: parts.join("?"), values });
    return (values.find(value => Array.isArray(value)) ?? []).map(id => ({ id }));
  });
  assert.equal(await update([], true), 0);
  assert.equal(calls.length, 0);
  const ids = records.map(record => record.id);
  assert.equal(await update(ids, true), ids.length);
  assert.equal(calls.length, 1);
  assert.match(calls[0].sql, /UPDATE vpn_servers\s+SET is_premium = \?/);
  assert.match(calls[0].sql, /WHERE id = ANY\(\?::uuid\[\]\)\s+RETURNING id/);
  assert.deepEqual(calls[0].values.filter(value => Array.isArray(value))[0], ids);
  assert.ok(calls[0].values.includes(true));
});

test("276 Premium mirrors use one transaction, two statements, encrypted templates and per-server audit rows", async () => {
  const calls = [];
  let begins = 0, schemas = 0;
  const sql = async (parts, ...values) => calls.push({ sql: parts.join("?"), values });
  sql.json = value => value;
  sql.begin = async callback => { begins++; return callback(sql); };
  const api = createPremium(sql, async () => { schemas++; });
  await api.savePremiumServers([]);
  assert.equal(begins, 0);
  await api.savePremiumServers(records);
  assert.equal(schemas, 1);
  assert.equal(begins, 1);
  assert.equal(calls.length, 2);
  assert.match(calls[0].sql, /jsonb_to_recordset/);
  assert.match(calls[0].sql, /ON CONFLICT \(id\) DO UPDATE/);
  assert.deepEqual(calls[0].values[0].map(row => row.id), records.map(row => row.id));
  assert.ok(calls[0].values[0].every(row => JSON.parse(row.config_json).cipherText.startsWith("encrypted:")));
  assert.deepEqual(calls[1].values[0], records.map(({ id }) => ({ id })));
  assert.doesNotMatch(JSON.stringify(calls[1]), /private-fixture/);
  await api.savePremiumServer(records[0]);
  assert.equal(begins, 2);
  const failing = async () => { throw new Error("database unavailable"); };
  failing.json = value => value;
  failing.begin = callback => callback(failing);
  await assert.rejects(createPremium(failing).savePremiumServers(records), /database unavailable/);
});

test("replacement inherits the selected tier before duplicate checks and atomically swaps only Premium mirrors", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/servers/bulk-replace/route.ts", import.meta.url), "utf8");
  const calls = [];
  const sql = async (parts, ...values) => calls.push({ sql: parts.join("?"), values });
  sql.json = value => value;
  let transactions = 0;
  sql.begin = async callback => { transactions++; return callback(sql); };
  const { savePremiumServers } = createPremium(sql);
  const [premium, free, newPremium, newFree] = records;
  const ids = [newPremium.id, newFree.id];
  let inserted, checked;
  const deps = { z, serverInputSchema, NextResponse: Response, limitRequest: () => true, isAuthorized: () => true,
    listServers: async () => [free, premium], checkServerDuplicates: rows => { checked = rows; return []; },
    normalizeLocationCode: value => value, randomUUID: () => ids.shift(),
    encryptConfig: raw => ({ cipherText: raw }), savePremiumServers, revalidatePath() {},
    replaceServers: async (_ids, rows) => { inserted = rows; return { inserted: rows.length }; } };
  const post = new Function(...Object.keys(deps), stripTypeScriptTypes(source.slice(source.indexOf("const revalidateServerCatalog")))
    .replace("export async function POST", "return async function POST"))(...Object.values(deps));
  const servers = [newPremium, newFree].map(({ isPremium, ...row }) => ({ ...row, isEnabled: false }));
  assert.equal((await post({ json: async () => ({ oldIds: [newPremium.id], servers }) })).status, 409);
  assert.equal(inserted, undefined);
  const response = await post({ json: async () => ({ oldIds: [premium.id, free.id], servers }) });
  assert.equal(response.status, 200);
  for (const rows of [checked, inserted]) assert.deepEqual(rows.map(r => r.isPremium), [true, false]);
  assert.equal(transactions, 1);
  assert.match(calls[0].sql, /DELETE FROM premium_servers WHERE id = ANY/);
  assert.deepEqual(calls[0].values, [[premium.id]]);
  assert.match(calls[1].sql, /enabled = EXCLUDED.enabled/);
  assert.deepEqual(calls[1].values[0].map(r => [r.id, r.enabled, JSON.parse(r.config_json).cipherText]),
    [[newPremium.id, false, `encrypted:${newPremium.rawConfig}`]]);
});

test("partial edits keep tier and disabled state; deletion removes only a matching mirror", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/servers/[id]/route.ts", import.meta.url), "utf8");
  const current = { ...records[0], isEnabled: false };
  const saved = [], removed = [];
  const deps = { updateServerSchema, NextResponse: Response, limitRequest: () => true, isAuthorized: () => true,
    getServer: id => id === current.id ? current : null, checkServerDuplicates: () => [],
    updateServer: (_id, data) => Object.assign(current, Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined))),
    encryptConfig: raw => ({ cipherText: raw }), decryptConfig: config => config.cipherText,
    savePremiumServer: row => saved.push(row), savePremiumServers: (_rows, ids) => removed.push(...ids),
    deleteServer() {}, revalidatePath() {} };
  const api = new Function(...Object.keys(deps), stripTypeScriptTypes(source.slice(source.indexOf("const revalidateServerCatalog")))
    .replaceAll("export ", "") + "; return { PATCH, DELETE };")(...Object.values(deps));
  const context = { params: { id: current.id } };
  for (const data of [{ rawConfig: "replacement" }, { isEnabled: true }, { isEnabled: false }]) {
    assert.equal((await api.PATCH({ json: async () => data }, context)).status, 200);
    assert.equal(current.isPremium, true);
  }
  assert.deepEqual(saved.map(r => [r.rawConfig, r.enabled]), [["replacement", false], ["replacement", true], ["replacement", false]]);
  await api.DELETE({}, { params: { id: records[5].id } });
  await api.DELETE({}, context);
  assert.deepEqual(removed, [current.id]);
});

test("repair sync refreshes catalog Premium rows and reconciles obsolete mirrors, respecting private disables", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/premium/route.ts", import.meta.url), "utf8");
  const calls = [];
  const deps = { z, allowed: () => true, headers: {}, readBoundedBody: async () => '{"action":"sync-servers"}',
    ensurePremiumSchema() {}, listServers: () => records.slice(0, 3), decryptConfig: config => config.cipherText,
    premiumDb: () => async () => [{ id: records[0].id }], savePremiumServers: (...args) => calls.push(args) };
  const post = new Function(...Object.keys(deps), stripTypeScriptTypes(source.slice(source.indexOf("const schema =")))
    .replace("export async function POST", "return async function POST"))(...Object.values(deps));
  assert.deepEqual(await (await post({})).json(), { ok: true, synced: 2 });
  assert.deepEqual(calls[0][1], [], "no records deleted");
  assert.deepEqual(calls[0][2], [records[0].id, records[2].id], "current Premium IDs are authoritative for catalog mirrors");
  assert.deepEqual(calls[0][0].map(r => [r.id, r.enabled]), [[records[0].id, false], [records[2].id, true]]);
});

test("reconciliation disables obsolete catalog mirrors atomically, never private imports or current rows", async () => {
  const calls = [];
  const sql = async (parts, ...values) => calls.push({ sql: parts.join("?"), values });
  sql.json = value => value;
  let begins = 0;
  sql.begin = async callback => { begins++; return callback(sql); };
  const api = createPremium(sql);
  await api.savePremiumServers([records[0]], [], [records[0].id]);
  assert.equal(begins, 1);
  assert.match(calls[0].sql, /UPDATE premium_servers SET enabled = FALSE/);
  assert.match(calls[0].sql, /controller_node = 'default'/);
  assert.match(calls[0].sql, /NOT \(id = ANY\(\?::uuid\[\]\)\)/);
  assert.deepEqual(calls[0].values, [[records[0].id]]);
  assert.match(calls[1].sql, /INSERT INTO premium_servers/);
  assert.ok(calls.every(call => !call.sql.includes("DELETE")));
  calls.length = 0;
  await api.savePremiumServers([], [], []);
  assert.equal(begins, 2, "empty authoritative catalog still disables old mirrors");
  assert.deepEqual(calls[0].values, [[]]);
});

test("bulk POST keeps tier flags and order, batches only Premium mirrors and reports mirror failures without retrying catalog inserts", async () => {
  const source = stripTypeScriptTypes(route.slice(route.indexOf("export async function POST"), route.indexOf("export async function PATCH")))
    .replace("export async function POST", "return async function POST");
  for (const fail of [false, true]) {
    const calls = [];
    let id = 0;
    const post = new Function("NextResponse", "limitRequest", "isAuthorized", "serverInputSchema", "checkServerDuplicates",
      "creationNamers", "normalizeEndpoint", "normalizeLocationCode", "randomUUID", "encryptConfig", "createServers",
      "savePremiumServers", "revalidateServerCatalog", "console", source)(Response, () => true, () => true,
      { safeParse: data => ({ success: true, data }) }, async () => [], async () => assert.fail("no naming requested"),
      data => ({ host: data.host, port: data.port }), value => value, () => records[id++].id, raw => ({ cipherText: raw }),
      async rows => calls.push(["catalog", rows]), async rows => { calls.push(["premium", rows]); if (fail) throw new Error("unavailable"); },
      () => calls.push(["invalidate"]), { error() {} });
    const response = await post(new Request("https://example.test/api/admin/servers", { method: "POST", body: JSON.stringify({ servers: records }) }));
    assert.equal(response.status, 200);
    const body = await response.json();
    assert.equal(body.count, 276);
    assert.deepEqual(body.names, records.map(row => row.name));
    assert.deepEqual(calls.map(([name]) => name), ["catalog", "premium", "invalidate"]);
    assert.deepEqual(calls[1][1].map(row => row.name), records.filter(row => row.isPremium).map(row => row.name));
    assert.equal(body.premiumWarnings?.length ?? 0, fail ? 138 : 0);
  }
});

test("post-import naming refresh fetches only Premium names behind the existing admin gate", async () => {
  const source = await readFile(new URL("../../src/app/api/admin/premium/route.ts", import.meta.url), "utf8");
  const get = stripTypeScriptTypes(source.slice(source.indexOf("export async function GET"), source.indexOf("const schema =")))
    .replace("export async function GET", "return async function GET");
  const queries = [];
  for (const authorized of [false, true]) {
    const handler = new Function("allowed", "ensurePremiumSchema", "premiumDb", "headers", get)(() => authorized, async () => {},
      () => async parts => { queries.push(parts.join("?")); return [{ id: "paid", name: "Türkiye 13", country: "TR" }]; }, {});
    const response = await handler({ nextUrl: new URL("https://example.test/api/admin/premium?serversOnly=1") });
    assert.equal(response.status, authorized ? 200 : 403);
    if (authorized) assert.deepEqual(await response.json(), { servers: [{ id: "paid", name: "Türkiye 13", country: "TR" }] });
  }
  assert.equal(queries.length, 1);
  assert.match(queries[0], /SELECT id, name, country FROM premium_servers/);
  assert.doesNotMatch(queries[0], /config_json|premium_subscriptions|premium_security_logs/);
  const ui = await readFile(new URL("../../src/components/admin-dashboard.tsx", import.meta.url), "utf8");
  assert.match(ui, /if \(refreshAnalytics\) \{[\s\S]*?\/api\/admin\/users\?summary=1[\s\S]*?\/api\/admin\/db-sync/);
  assert.equal((ui.match(/await load\(false\)/g) ?? []).length, 4);
});
