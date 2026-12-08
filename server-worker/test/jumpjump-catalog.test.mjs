import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { stripTypeScriptTypes } from "node:module";

const source = file => readFile(new URL(`../../src/lib/${file}.ts`, import.meta.url), "utf8");
const moduleUrl = code => `data:text/javascript;base64,${Buffer.from(stripTypeScriptTypes(code)).toString("base64")}`;
const countries = moduleUrl(await source("countries"));
const naming = moduleUrl((await source("server-naming")).replace('"@/lib/countries"', JSON.stringify(countries)));
const settingsSource = (await source("jumpjump-settings")).replace(/^import .*\r?\n/gm, "");
const { nameJumpJumpServers, isJumpJumpServer } = await import(moduleUrl(`import { createAutoNamer } from ${JSON.stringify(naming)};\n${settingsSource}`));
const lanternSource = (await source("lantern-settings")).replace(/^import .*\r?\n/gm, "");
let lanternSetting;
let invalidations = 0;
const { lanternEnabled, setLanternEnabled, isLanternServer } = new Function("getSetting", "setSetting", "invalidateServerCatalogCache",
  `${stripTypeScriptTypes(lanternSource).replaceAll("export ", "")}; return { lanternEnabled, setLanternEnabled, isLanternServer };`)(
  async () => lanternSetting, async (key, value) => { assert.equal(key, "lantern_enabled"); lanternSetting = value; }, () => invalidations++);
test("Lantern switch defaults on and setting changes invalidate catalog caches", async () => {
  assert.equal(await lanternEnabled(), true);
  await setLanternEnabled(false);
  assert.equal(await lanternEnabled(), false);
  await setLanternEnabled(true);
  assert.equal(await lanternEnabled(), true);
  assert.equal(invalidations, 2);
  assert.equal(isLanternServer({ protocol: "lantern:tls" }), true);
  assert.equal(isLanternServer({ runtimeProfile: { engine: "lantern" } }), true);
  assert.equal(isLanternServer({ protocol: "vless" }), false);
});
const catalogSource = await source("server-catalog");
const compiler = catalogSource.match(/export async function compilePublicationCatalog\([\s\S]*?\r?\n\}/)[0];
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor;
const compile = new AsyncFunction("listServers", "jumpJumpEnabled", "jumpJumpSnapshot", "decryptConfig", "buildRuntimeProfile", "nameJumpJumpServers", "isJumpJumpServer", "authorizeEmpty", "lanternEnabled", "isLanternServer", stripTypeScriptTypes(compiler).replace(/^export async function compilePublicationCatalog\([^)]*\) \{/, "").replace(/\}$/, ""));
const normal = { id: "normal", name: "🇺🇸 United States", country: "US", protocol: "vless", options: {}, updatedAt: "today" };
const imported = { ...normal, id: "imported", protocol: "jumpjump:vless" };
const fetched = { id: "jumpjump-one", name: "provider raw label", country: "US", protocol: "jumpjump:vless", rawConfig: "test", runtimeProfile: { supported: true, engine: "xray-jumpjump" } };
const run = (enabled, stored = [normal, imported], entries = [fetched], authorizeEmpty = false) => compile(
  async (onlyEnabled, onlyFree) => { assert.equal(onlyEnabled, true); assert.equal(onlyFree, true); return stored; },
  async () => enabled, async () => ({ servers: entries, fetchedAt: "today" }), () => "test", () => ({ supported: true }), nameJumpJumpServers, isJumpJumpServer, authorizeEmpty,
  async () => false, s => s.protocol?.startsWith("lantern:") || s.runtimeProfile?.engine === "lantern");

test("disabled JumpJump is absent from publication, including manually imported profiles", async () => {
  const result = await run(false);
  assert.deepEqual(result.servers.map(s => s.id), ["normal"]);
});
test("enabled JumpJump publishes only an opt-in, never centrally fetched credentials", async () => {
  const result = await run(true, [normal]);
  assert.equal(result.servers.length, 1);
  assert.equal(result.jumpJumpEnabled, true);
});
test("automatic provider names are deterministic, unique and isolated from premium numbering", () => {
  const entries = [{ ...fetched, id: "b" }, { ...fetched, id: "a" }];
  assert.deepEqual(nameJumpJumpServers(entries, [normal]), nameJumpJumpServers([...entries].reverse(), [normal]));
  assert.deepEqual(nameJumpJumpServers(entries, [normal]).map(s => s.name), ["🇺🇸 United States 2", "🇺🇸 United States 3"]);
});
test("older manual JumpJump imports are excluded even when device discovery is enabled", async () => {
  const result = await run(true, [normal, { ...imported, name: "JumpJump old provider label" }]);
  const names = result.servers.filter(isJumpJumpServer).map(server => server.name);
  assert.equal(result.servers.length, 1);
  assert.deepEqual(names, []);
});
test("unknown locations do not collide with existing global server names", () => {
  const names = nameJumpJumpServers([{ ...fetched, country: "GLOBAL" }, { ...fetched, id: "two", country: "GLOBAL" }], [{ ...normal, name: "🌐 Global 1" }]).map(s => s.name);
  assert.deepEqual(names, ["🌐 Global 2", "🌐 Global 3"]);
});
test("disabling the only provider still requires explicit empty publication authorization", async () => {
  await assert.rejects(run(false, [imported]), /Empty catalog/);
  assert.deepEqual(await run(false, [imported], [], true), { servers: [], allServersRemoved: true, jumpJumpEnabled: false, lanternEnabled: false });
});
test("device-only publication can opt in without normal servers", async () => {
  assert.deepEqual(await run(true, []), { servers: [], allServersRemoved: true, jumpJumpEnabled: true, lanternEnabled: false });
});

test("compiled publication excludes central Lantern credentials and independently preserves both provider switches", async () => {
  for (const lantern of [true, false]) for (const jump of [true, false]) {
    const result = await compile(async () => [normal, { ...normal, id: "lantern", protocol: "lantern:tls" }, imported],
      async () => jump, null, () => "test", () => ({ supported: true }), null, isJumpJumpServer, false,
      async () => lantern, isLanternServer);
    assert.deepEqual(result.servers.map(s => s.id), ["normal"]);
    assert.equal(result.lanternEnabled, lantern);
    assert.equal(result.jumpJumpEnabled, jump);
  }
});

const route = await readFile(new URL("../../src/app/api/admin/jumpjump/route.ts", import.meta.url), "utf8");
const publishSource = route.match(/async function publishJumpJumpChange\(\) \{[\s\S]*?\r?\n\}/)[0];
const publishChange = new AsyncFunction("publicationStatus", "createAdapter", "jumpJumpEnabled", "compilePublicationCatalog", "isJumpJumpServer", "nameJumpJumpServers", "publishCatalog", "getAccessPolicy", stripTypeScriptTypes(publishSource).replace(/^async function publishJumpJumpChange\(\) \{/, "").replace(/\}$/, ""));
test("disable immediately publishes removal without compiling unrelated draft profiles", async () => {
  let published;
  const policy = { android: { minimumVersion: "1.3.0" } };
  await publishChange(async () => ({ generation: 7 }), () => ({ publication: async () => ({ snapshot: { servers: [normal, fetched] }, policy }) }),
    async () => false, async () => { throw Error("Invalid unrelated draft"); }, isJumpJumpServer, nameJumpJumpServers,
    async (catalog, currentPolicy, generation) => { published = { catalog, currentPolicy, generation }; }, async () => { throw Error("Must preserve policy"); });
  assert.deepEqual(published, { catalog: { servers: [normal], allServersRemoved: false, jumpJumpEnabled: false, lanternEnabled: true }, currentPolicy: policy, generation: 7 });
});
test("enable publication preserves normal profiles without reading provider snapshots or unrelated drafts", async () => {
  let published;
  await publishChange(async () => ({ generation: 8 }), () => ({ publication: async () => ({ snapshot: { servers: [normal] }, policy: {} }) }),
    async () => true, async () => ({ servers: [{ ...normal, name: "Unpublished draft" }, fetched] }), isJumpJumpServer, nameJumpJumpServers,
    async catalog => { published = catalog; }, async () => ({}));
  assert.deepEqual(published.servers[0], normal);
  assert.equal(published.servers.length, 1);
  assert.equal(published.jumpJumpEnabled, true);
});

test("JumpJump publication cannot re-enable explicitly disabled Lantern", async () => {
  let published;
  await publishChange(async () => ({ generation: 9 }), () => ({ publication: async () => ({ snapshot: { servers: [normal], lanternEnabled: false }, policy: {} }) }),
    async () => true, assert.fail, isJumpJumpServer, nameJumpJumpServers, async catalog => { published = catalog; }, assert.fail);
  assert.equal(published.lanternEnabled, false);
});

test("authenticated Lantern PATCH publishes removal while preserving policy and JumpJump", async () => {
  const text = await readFile(new URL("../../src/app/api/admin/lantern/route.ts", import.meta.url), "utf8");
  const fn = text.slice(text.indexOf("export async function PATCH"));
  let saved, published;
  const response = new Function("limitRequest", "isAuthorized", "readBoundedBody", "setLanternEnabled", "publicationStatus", "createAdapter", "isLanternServer", "publishCatalog", "headers",
    `${stripTypeScriptTypes(fn).replace("export ", "")}; return PATCH;`)(() => true, () => true, r => r.text(), async value => { saved = value; },
    async () => ({ generation: 10 }), () => ({ publication: async () => ({ snapshot: { servers: [normal, { ...normal, protocol: "lantern:tls" }], jumpJumpEnabled: true }, policy: { sentinel: true } }) }),
    isLanternServer, async (...args) => { published = args; }, {});
  const request = new Request("https://example.test/api/admin/lantern", { method: "PATCH", headers: { origin: "https://example.test" }, body: '{"enabled":false}' });
  request.nextUrl = new URL(request.url);
  assert.equal((await response(request)).status, 200);
  assert.equal(saved, false);
  assert.deepEqual(published.slice(0, 3), [{ servers: [normal], allServersRemoved: false, jumpJumpEnabled: true, lanternEnabled: false }, { sentinel: true }, 10]);
  const rejected = new Request(request.url, { method: "PATCH", headers: { origin: "https://evil.test" }, body: '{"enabled":true}' });
  rejected.nextUrl = new URL(rejected.url);
  assert.equal((await response(rejected)).status, 403);
  assert.equal(saved, false);
});

const legacySource = catalogSource.slice(catalogSource.indexOf("const filterByProtocol =")).replace('await import("@/lib/client-catalog")', '({ encryptCatalogPayload: value => value })');
const legacyBase = new Function("lanternEnabled", "isLanternServer", "getAccessPolicy", "jumpJumpEnabled", "getCatalogCacheVersion", "getSharedCatalog", "NextResponse", "legacyUpdateNotices", "isJumpJumpServer", `${stripTypeScriptTypes(legacySource).replace("export async function GET", "async function GET")}\nreturn GET;`);
const legacyFactory = (...args) => legacyBase(async () => false, s => s.protocol?.startsWith("lantern:") || s.runtimeProfile?.engine === "lantern", ...args);
const request = { nextUrl: new URL("https://example.test/api/servers") };
test("legacy encrypted and stale caches cannot show JumpJump after disable", async () => {
  let enabled = true;
  let failed = false;
  const get = legacyFactory(async () => ({ legacyEnabled: true }), async () => enabled, () => 0,
    async () => { if (failed) throw Error("Test database failure"); return { servers: [normal, fetched], provider: "test" }; },
    { json: (body, options) => ({ body, ...options }) }, () => ({}), isJumpJumpServer);
  assert.equal((await get(request)).body.servers.length, 1);
  enabled = false;
  failed = true;
  assert.equal((await get(request)).status, 500);
  failed = false;
  assert.deepEqual((await get(request)).body.servers.map(s => s.id), [normal.id]);
});
test("legacy disable of the only provider sends an explicit empty catalog", async () => {
  const get = legacyFactory(async () => ({ legacyEnabled: true }), async () => false, () => 0,
    async () => ({ servers: [fetched], provider: "test" }),
    { json: body => body }, () => ({}), isJumpJumpServer);
  assert.deepEqual(await get(request), { servers: [], allServersRemoved: true, jumpJumpEnabled: false, lanternEnabled: false });
});

test("legacy caches cannot resurrect Lantern after its switch is disabled", async () => {
  let enabled = true, failed = false;
  const get = legacyBase(async () => enabled, isLanternServer, async () => ({ legacyEnabled: true }), async () => false, () => 0,
    async () => { if (failed) throw Error("Database unavailable"); return { servers: [normal, { ...normal, protocol: "lantern:tls" }], provider: "test" }; },
    { json: (body, options) => ({ body, ...options }) }, () => ({}), isJumpJumpServer);
  assert.equal((await get(request)).body.lanternEnabled, true);
  enabled = false; failed = true;
  assert.equal((await get(request)).status, 500);
  failed = false;
  const result = (await get(request)).body;
  assert.equal(result.lanternEnabled, false);
  assert.deepEqual(result.servers.map(s => s.id), [normal.id]);
});

test("production routes never call server-side provider discovery", () => {
  assert.doesNotMatch(route, /fetchJumpJump|jumpJumpSnapshot|saveJumpJumpSnapshot/);
  assert.doesNotMatch(catalogSource, /jumpJumpSnapshot|nameJumpJumpServers/);
});
