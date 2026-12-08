import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const source = await readFile(new URL("../../src/lib/premium-service.ts", import.meta.url), "utf8");
const fn = source.match(/export async function deletePremiumSubscription\([^]*?\n\}/)?.[0];
assert.ok(fn);
class PremiumError extends Error { constructor(message, status) { super(message); this.status = status; } }
const load = new Function("premiumDb", "PremiumError", `${stripTypeScriptTypes(fn.replace("export ", ""))}; return deletePremiumSubscription;`);

for (const kind of ["trial", "paid"]) {
  test(`admin can permanently delete a ${kind} subscription with FK-safe cleanup and retained audit`, async () => {
    const calls = [];
    const sql = async (parts, ...values) => {
      const query = parts.join("?").replace(/\s+/g, " ").trim();
      calls.push({ query, values });
      if (query.startsWith("SELECT id, reference")) return [{ id: "sub", reference: "REF", kind }];
      return [];
    };
    let transactions = 0;
    sql.begin = async fn => { transactions++; return fn(sql); };
    assert.deepEqual(await load(() => sql, PremiumError)("sub"), { ok: true });
    assert.equal(transactions, 1);
    assert.match(calls[0].query, /premium_usage_sessions.*ORDER BY id FOR UPDATE/);
    assert.match(calls[1].query, /premium_devices.*ORDER BY device_hash FOR UPDATE/);
    assert.match(calls[2].query, /premium_subscriptions.*FOR UPDATE/);
    assert.match(calls[3].query, /UPDATE premium_devices SET active_subscription = NULL WHERE active_subscription/);
    assert.match(calls[4].query, /^DELETE FROM premium_usage_sessions WHERE subscription_id/);
    assert.match(calls[5].query, /^DELETE FROM premium_redemptions WHERE subscription_id/);
    assert.match(calls[6].query, /^DELETE FROM premium_subscriptions WHERE id/);
    assert.match(calls[7].query, /INSERT INTO premium_security_logs.*admin_deleted/);
    assert.ok(calls[7].values.includes(`Deleted ${kind} subscription REF; entitlement and device links removed`));
    assert.ok(calls.every(call => call.values.includes("sub")));
    assert.ok(calls.every(call => !/DELETE FROM premium_(devices|security_logs|access_blocks)/.test(call.query)));
  });
}

test("missing subscriptions return 404 before mutation", async () => {
  const calls = [];
  const sql = async parts => { calls.push(parts.join("?")); return []; };
  sql.begin = fn => fn(sql);
  await assert.rejects(load(() => sql, PremiumError)("missing"), error => error.status === 404);
  assert.equal(calls.length, 3);
  assert.ok(calls.every(query => query.startsWith("SELECT")));
});

test("admin actions require authorization and validated payloads; trial pause is audited", async () => {
  const route = await readFile(new URL("../../src/app/api/admin/premium/route.ts", import.meta.url), "utf8");
  const post = route.slice(route.indexOf("export async function POST"));
  assert.ok(post.indexOf("if (!allowed(request))") < post.indexOf('input.action === "delete-subscription"'));
  assert.match(route, /z\.literal\("delete-subscription"\), id: z\.string\(\)\.uuid\(\)/);
  assert.match(route, /z\.literal\("trial-settings"\), enabled: z\.boolean\(\)/);
  assert.match(post, /UPDATE premium_settings SET trials_enabled/);
  assert.match(post, /admin_trial_settings/);
});

test("main server Premium visibility toggle composes with selection, category and search", async () => {
  const dashboard = await readFile(new URL("../../src/components/admin-dashboard.tsx", import.meta.url), "utf8");
  const body = dashboard.match(/const filteredServers = useMemo\(\(\) => \{([^]*?)\n  \}, \[servers/)?.[1];
  assert.ok(body);
  const filter = new Function("servers", "premiumOnly", "showPremium", "selectedOnly", "selectedServerIds", "categoryFilter", "adminCategories", "serverSearch", "protocolFilter", body);
  const servers = [
    { id: "free", name: "Germany free", isPremium: false },
    { id: "premium", name: "Germany paid", isPremium: true },
    { id: "other", name: "France", isPremium: true },
  ];
  assert.deepEqual(filter(servers, false, false, false, new Set(), "all", {}, "", "all").map(s => s.id), ["free"]);
  assert.deepEqual(filter(servers, false, true, false, new Set(), "all", {}, "", "all").map(s => s.id), ["free", "premium", "other"]);
  assert.deepEqual(filter(servers, true, true, true, new Set(["premium", "free"]), "group", { premium: "group" }, "germany", "all").map(s => s.id), ["premium"]);
  assert.equal(filter(servers, false, false, true, new Set(["premium"]), "all", {}, "", "all").length, 0);
  assert.match(dashboard, /aria-label="Show Premium servers"/);
  assert.match(dashboard, /Delete all · fleet/);
  assert.match(dashboard, /When off, Premium servers are excluded from list filters and selection actions/);
  assert.match(dashboard, /including Premium servers hidden by the list toggle/);
  const allCount = dashboard.match(/\{ id: "all", label: "All", count: ([^}]+) \}/)?.[1];
  assert.ok(allCount);
  assert.equal(new Function("servers", "showPremium", `return ${allCount}`)(servers, false), 1);
  assert.equal(new Function("servers", "showPremium", `return ${allCount}`)(servers, true), 3);
  assert.match(dashboard, /const currentServersPage = Math\.min\(serversPage, totalFilteredPages - 1\)/);
  assert.match(dashboard, /filteredServers\.slice\(currentServersPage \* PAGE_SIZE, \(currentServersPage \+ 1\) \* PAGE_SIZE\)/);
});

test("bulk Premium promotion only sends selected visible Free servers", async () => {
  const dashboard = await readFile(new URL("../../src/components/admin-dashboard.tsx", import.meta.url), "utf8");
  const begin = dashboard.indexOf("const bulkMakePremium = useCallback(async () => {");
  const bodyStart = begin + "const bulkMakePremium = useCallback(async () => {".length;
  const bodyEnd = dashboard.indexOf("\n  }, [api, filteredServers, load, selectedServerIds]);", bodyStart);
  assert.ok(begin >= 0 && bodyStart > begin && bodyEnd > bodyStart);
  const implementation = `return async () => {${dashboard.slice(bodyStart, bodyEnd).replace("api<{ updated: number }>", "api")}};`;
  const rows = [
    { id: "free-visible", isPremium: false },
    { id: "premium-visible", isPremium: true },
  ];
  let sent;
  let busy;
  let message;
  let reloads = 0;
  const setters = {
    setBusy: value => { busy = value; }, setMsg: value => { message = value; },
    setSelectedServerIds: update => { const next = update(new Set(["free-visible", "premium-visible", "hidden-free"])); assert.deepEqual([...next], ["premium-visible", "hidden-free"]); },
  };
  const make = new Function("filteredServers", "selectedServerIds", "window", "setBusy", "setMsg", "setSelectedServerIds", "api", "load", implementation);
  const handler = make(rows, new Set(["free-visible", "premium-visible", "hidden-free"]), { confirm: () => true },
    setters.setBusy, setters.setMsg, setters.setSelectedServerIds,
    async (_path, init) => { sent = JSON.parse(init.body); return { updated: sent.ids.length }; },
    async () => { reloads++; });
  await handler();
  assert.deepEqual(sent, { action: "set-premium", ids: ["free-visible"], isPremium: true });
  assert.equal(reloads, 1);
  assert.equal(busy, false);
  assert.equal(message.text, "Made 1 server Premium");
  assert.match(dashboard, /★ Make Premium \(\{selectedFreeCount\}\)/);

  let called = false;
  const canceled = make(rows, new Set(["free-visible"]), { confirm: () => false }, () => {}, () => {}, () => {},
    async () => { called = true; }, async () => {});
  await canceled();
  assert.equal(called, false);
});

test("server frame toggles selection outside controls and supports keyboard activation", async () => {
  const dashboard = await readFile(new URL("../../src/components/admin-dashboard.tsx", import.meta.url), "utf8");
  assert.match(dashboard, /event\.target\.closest\('button,input,select,textarea,a,\[role="button"\]'\)/);
  assert.match(dashboard, /event\.target !== event\.currentTarget \|\| \(event\.key !== "Enter" && event\.key !== " "\)/);
  assert.match(dashboard, /aria-label=\{`Server \$\{server\.name\}; press Enter or Space to select`\}/);
});
