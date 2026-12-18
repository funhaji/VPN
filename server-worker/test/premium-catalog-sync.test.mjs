import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const source = await readFile(new URL("../../src/lib/premium-catalog-sync.ts", import.meta.url), "utf8");
const service = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
class PremiumError extends Error { constructor(message, status) { super(message); this.status = status; } }
const row = (id, premium = true) => ({ id, name: `Server ${id}`, country: "DE", isPremium: premium,
  isEnabled: true, encryptedConfig: { cipherText: `config-${id}` } });

function fixture() {
  const state = { pending: false, locked: false, failWrite: false, failSource: false, begins: 0,
    catalog: [row("current"), row("free", false)], mirrors: [
      { id: "current", name: "Server current", country: "DE", enabled: true, controller_node: "default", config_json: '{"cipherText":"config-current"}' },
      { id: "old", enabled: true, controller_node: "default" },
      { id: "private", enabled: true, controller_node: "imported" },
      { id: "disabled-private", enabled: false, controller_node: "custom" },
    ], calls: [] };
  const sql = async (parts, ...values) => {
    const query = parts.join("?"); state.calls.push(query);
    assert.match(query, /catalog_pending = TRUE/, "only durable pending marker runs outside the transaction");
    state.pending = true;
    return [];
  };
  sql.begin = async callback => {
    state.begins++;
    let acquired = false;
    let pending = state.pending;
    let mirrors = structuredClone(state.mirrors);
    const tx = async (parts, ...values) => {
      const query = parts.join("?"); state.calls.push(query);
      if (query.includes("pg_try_advisory_xact_lock")) {
        acquired = !state.locked;
        if (acquired) { state.locked = true; pending = state.pending; mirrors = structuredClone(state.mirrors); }
        return [{ acquired }];
      }
      assert.ok(acquired);
      if (query.includes("SELECT catalog_pending")) return [{ catalog_pending: pending }];
      if (query.includes("catalog_pending = FALSE")) { pending = false; return []; }
      if (query.includes("controller_node = 'default'") && query.includes("controller_node <>")) {
        for (const mirror of mirrors) if (values[0].includes(mirror.id)) mirror.controller_node = "default";
        return [];
      }
      if (query.startsWith("SELECT id, name")) return structuredClone(mirrors);
      if (state.failWrite) throw Error("mirror unavailable");
      if (query.includes("SET enabled = FALSE")) {
        for (const mirror of mirrors) if (mirror.controller_node === "default" && !values[0].includes(mirror.id)) mirror.enabled = false;
      } else if (query.startsWith("UPDATE premium_servers SET name =")) {
        Object.assign(mirrors.find(m => m.id === values[3]), { name: values[0], country: values[1], enabled: values[2] });
      } else if (query.includes("INSERT INTO premium_servers")) {
        for (const mirror of values[0]) {
          const index = mirrors.findIndex(m => m.id === mirror.id);
          if (index === -1) mirrors.push(mirror); else mirrors[index] = mirror;
        }
      } else assert.match(query, /INSERT INTO premium_security_logs/);
      return [];
    };
    tx.json = value => value;
    try {
      const result = await callback(tx);
      state.pending = pending;
      state.mirrors = mirrors;
      return result;
    } finally { if (acquired) state.locked = false; }
  };
  const save = new Function("premiumDb", "encryptConfig", "randomUUID", "ensurePremiumSchema",
    stripTypeScriptTypes(service.slice(service.indexOf("export async function savePremiumServer"))).replaceAll("export ", "") +
    ";return savePremiumServers;")(() => sql, raw => ({ cipherText: raw, revision: "new" }), () => "generated", async () => {});
  const js = stripTypeScriptTypes(source.replace(/^import .*;\n/gm, "")).replaceAll("export ", "");
  const api = new Function("decryptConfig", "listPremiumCatalogSource", "ensurePremiumSchema", "premiumDb", "savePremiumServers", "PremiumError",
    js + ";return {mutatePremiumCatalog, ensurePremiumCatalogSynchronized};")(config => config.cipherText,
    async () => { if (state.failSource) throw Error("authority offline"); return state.catalog; }, async () => {}, () => sql, save, PremiumError);
  return { state, ...api };
}

test("automatic reconciliation preserves unchanged ciphertext, private imports and disabled history", async () => {
  const { state, mutatePremiumCatalog } = fixture();
  const original = state.mirrors[0].config_json;
  assert.equal(await mutatePremiumCatalog(async () => "written"), "written");
  assert.equal(state.pending, false);
  assert.equal(state.begins, 1, "reconciliation and acknowledgement share the lock transaction");
  assert.equal(state.mirrors[0].config_json, original);
  assert.equal(state.mirrors.find(m => m.id === "old").enabled, false);
  assert.equal(state.mirrors.find(m => m.id === "private").enabled, true);
  assert.equal(state.mirrors.find(m => m.id === "disabled-private").enabled, false);
  assert.ok(!state.calls.some(query => query.includes("INSERT INTO premium_servers")));
  assert.ok(!state.calls.some(query => /subscription|usage_session|redemption|DELETE/.test(query)));
});

test("edits, additions, replacements, tier changes and deletion reconcile from current authority", async () => {
  const { state, mutatePremiumCatalog } = fixture();
  const original = state.mirrors[0].config_json;
  await mutatePremiumCatalog(async () => Object.assign(state.catalog[0], { name: "Renamed", country: "FR", isEnabled: false }));
  assert.equal(state.mirrors[0].name, "Renamed");
  assert.equal(state.mirrors[0].country, "FR");
  assert.equal(state.mirrors[0].enabled, false);
  assert.equal(state.mirrors[0].config_json, original, "metadata edits keep prepared config revisions valid");
  await mutatePremiumCatalog(async () => {
    state.catalog[0].isEnabled = true;
    state.catalog[0].encryptedConfig.cipherText = "replacement";
    state.catalog.push(row("added"));
    state.catalog[1].isPremium = true;
  });
  assert.equal(JSON.parse(state.mirrors[0].config_json).cipherText, "replacement");
  assert.equal(state.mirrors[0].enabled, true);
  assert.equal(state.mirrors.find(m => m.id === "free").enabled, true);
  assert.equal(state.mirrors.find(m => m.id === "added").enabled, true);
  await mutatePremiumCatalog(async () => { state.catalog[0].isPremium = false; state.catalog.pop(); });
  assert.equal(state.mirrors[0].enabled, false);
  assert.equal(state.mirrors.find(m => m.id === "added").enabled, false);
  await mutatePremiumCatalog(async () => { state.catalog = []; });
  assert.ok(state.mirrors.filter(m => m.controller_node === "default").every(m => !m.enabled));
});

test("failed mirror commit leaves durable pending state and a read repairs it without repeating the catalog write", async () => {
  const { state, mutatePremiumCatalog, ensurePremiumCatalogSynchronized } = fixture();
  state.failWrite = true;
  let mutations = 0;
  await assert.rejects(mutatePremiumCatalog(async () => { mutations++; state.catalog.push(row("new")); }), /mirror unavailable/);
  assert.equal(state.pending, true);
  assert.equal(state.mirrors.find(m => m.id === "old").enabled, true, "failed mirror transaction rolled back");
  assert.equal(state.mirrors.find(m => m.id === "new"), undefined);
  state.failWrite = false;
  await ensurePremiumCatalogSynchronized();
  assert.equal(state.pending, false);
  assert.equal(state.mirrors.find(m => m.id === "new").enabled, true);
  assert.equal(mutations, 1);
});

test("authority failure never acknowledges a stale replica and subsequent reads retry", async () => {
  const { state, mutatePremiumCatalog, ensurePremiumCatalogSynchronized } = fixture();
  state.failSource = true;
  await assert.rejects(mutatePremiumCatalog(async () => {}), /authority offline/);
  assert.equal(state.pending, true);
  await assert.rejects(ensurePremiumCatalogSynchronized(), /authority offline/);
  assert.equal(state.pending, true);
  state.failSource = false;
  await ensurePremiumCatalogSynchronized();
  assert.equal(state.pending, false);
});

test("concurrent writers and readers retry rather than serving or overwriting an in-flight mutation", async () => {
  const { state, mutatePremiumCatalog, ensurePremiumCatalogSynchronized } = fixture();
  let release, entered;
  const gate = new Promise(resolve => { release = resolve; });
  const started = new Promise(resolve => { entered = resolve; });
  const writing = mutatePremiumCatalog(async () => { entered(); await gate; state.catalog.push(row("new")); });
  await started;
  await assert.rejects(ensurePremiumCatalogSynchronized(), error => error.status === 503);
  await assert.rejects(mutatePremiumCatalog(async () => assert.fail("concurrent mutation must not execute")), error => error.status === 503);
  assert.equal(state.pending, true);
  release();
  await writing;
  assert.equal(state.pending, false);
  assert.equal(state.mirrors.find(m => m.id === "new").enabled, true);
});
