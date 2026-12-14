import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";
import { z } from "zod";

const panel = await readFile(new URL("../../src/components/premium-panel.tsx", import.meta.url), "utf8");
const route = await readFile(new URL("../../src/app/api/admin/premium/route.ts", import.meta.url), "utf8");
const client = stripTypeScriptTypes(panel.slice(panel.indexOf("async function lookupSubscription"), panel.indexOf("export function PremiumPanel")));
const normalize = new Function("search", `${panel.match(/const fullKey = .*;/)[0]} return fullKey;`);
const handler = stripTypeScriptTypes(route.slice(route.indexOf("const schema =")).replace("export async function POST", "async function POST"));
const post = new Function("z", "allowed", "headers", "readBoundedBody", "ensurePremiumSchema", "premiumDb", `${handler}; return POST;`);
const key = `ASTRO-${"AB12".repeat(12)}`;
const keyHash = createHash("sha256").update(key).digest("base64url");

function fixture(authorized = true) {
  const queries = [];
  const sql = async (parts, ...args) => {
    queries.push({ text: parts.join("?"), args });
    if (queries.length === 1) return args[0] === keyHash ? [{ id: "older-sub", reference: "SUB-TEST", kind: "paid" }] : [];
    return [{ subscription_id: "older-sub", device_id: "linked" }];
  };
  const serve = post(z, () => authorized, { "Cache-Control": "no-store, private" }, request => request.body, async () => {}, () => sql);
  return { queries, serve };
}

test("complete key lookup sends only the issuance digest and finds devices outside the recent list", async () => {
  const { queries, serve } = fixture();
  const lookup = new Function("fetch", `${client}; return lookupSubscription;`)(async (url, options) => {
    assert.equal(url, "/api/admin/premium");
    assert.equal(options.method, "POST");
    assert.deepEqual(JSON.parse(options.body), { action: "lookup-key", keyHash });
    return serve(options);
  });
  const result = await lookup(normalize(`  ${key.toLowerCase()} `), new AbortController().signal);
  assert.equal(result.subscription.id, "older-sub");
  assert.equal(result.bindings[0].device_id, "linked");
  assert.equal(queries.length, 2);
  assert.match(queries[0].text, /WHERE s.key_hash = \?/);
  assert.doesNotMatch(queries[0].text, /LIMIT 200|SELECT \*/);
  assert.ok(queries[1].args.every(id => id === "older-sub"));
});

test("incomplete keys, references and plans don't trigger a key lookup", () => {
  for (const value of [key.slice(0, -1), key + "0", "SUB-TEST", "paid", "trial", ""]) assert.equal(normalize(value), "");
});

test("unauthorized and invalid requests avoid SQL; unknown keys return no devices", async () => {
  for (const [allowed, hash, status] of [[false, keyHash, 403], [true, key, 400], [true, "a".repeat(43), 200]]) {
    const { queries, serve } = fixture(allowed);
    const response = await serve({ body: JSON.stringify({ action: "lookup-key", keyHash: hash }) });
    assert.equal(response.status, status);
    assert.equal(queries.length, status === 200 ? 1 : 0);
    if (status === 200) assert.deepEqual(await response.json(), { subscription: null, bindings: [] });
  }
});
