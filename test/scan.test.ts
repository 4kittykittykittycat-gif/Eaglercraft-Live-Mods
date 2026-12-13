import { test } from "node:test";
import assert from "node:assert/strict";
import { scanBytes, CAPS_STAGE1, type EngineCaps } from "../src/scan.ts";
import { satisfies } from "../src/version.ts";
import { cacheKey } from "../src/cache-key.ts";
import { ENV, fixture } from "./helpers.ts";

const scan = (name: string, env = ENV) => scanBytes(fixture(name), `${name}.jar`, env);
const rules = (r: Awaited<ReturnType<typeof scan>>) => new Set(r.findings.map((f) => f.rule));

test("good mod: WORKS, with census and mixin counts", async () => {
  const r = await scan("good");
  assert.equal(r.verdict, "WORKS");
  assert.equal(r.mod?.id, "goodmod");
  assert.equal(r.mixins.classes, 3);
  assert.deepEqual(r.mixins.byKind, { inject: 2, modifyReturnValue: 1, accessor: 1, invoker: 1 });
  assert.equal(r.census.length, 5);
  assert.match(r.jar.sha256, /^[0-9a-f]{64}$/);
  assert.ok(r.timingMs < 1000, `scan took ${r.timingMs}ms`);
});

test("advanced mod: NEEDS_CATALOG_BUILD with each reason", async () => {
  const r = await scan("advanced");
  assert.equal(r.verdict, "NEEDS_CATALOG_BUILD");
  for (const rule of ["MISSING_DEPENDENCY", "MIXIN_KIND", "MIXIN_PLUGIN"]) {
    assert.ok(rules(r).has(rule), `missing ${rule}`);
  }
  // C2 semantics: added interfaces run live; access wideners are informational (bridge decides reachability)
  assert.ok(!rules(r).has("MIXIN_ADDS_INTERFACES"));
  assert.equal(r.findings.find((f) => f.rule === "ACCESS_WIDENER")?.severity, "info");
});

test("advanced mod becomes WORKS once the engine supports everything it needs", async () => {
  const caps: EngineCaps = {
    ...CAPS_STAGE1,
    engineVersion: "test-all",
    injectors: new Set(["inject", "redirect", "modifyConstant", "overwrite", "accessor", "invoker", "modifyReturnValue"]),
    accessWideners: true,
    addedInterfaces: true,
    mixinPlugins: true,
  };
  const providedMods = new Map([...ENV.providedMods, ["sodium", "0.7.1"]]);
  const r = await scan("advanced", { ...ENV, caps, providedMods });
  assert.equal(r.verdict, "WORKS", JSON.stringify(r.findings));
});

test("evil mod: NOT_SUPPORTED with native, exec and the blocked-API limits", async () => {
  const r = await scan("evil");
  assert.equal(r.verdict, "NOT_SUPPORTED");
  for (const rule of ["NATIVE_LOAD", "NATIVE_METHOD", "PROCESS_EXEC", "NETWORK", "REFLECTION", "THREADS", "SYSTEM_EXIT", "NATIVE_RESOURCE"]) {
    assert.ok(rules(r).has(rule), `missing ${rule}`);
  }
  assert.ok(r.missingSymbols.includes("java/lang/System.loadLibrary"));
  // Process starting alone doesn't refuse a mod (the user's call): it's blocked when reached.
  const exec = r.findings.filter((f) => f.rule === "PROCESS_EXEC");
  assert.ok(exec.length && exec.every((f) => f.severity === "limit"), JSON.stringify(exec));
});

test("wrong Minecraft version and non-Fabric jars", async () => {
  const old = await scan("oldmc");
  assert.equal(old.verdict, "NOT_SUPPORTED");
  assert.ok(rules(old).has("MC_VERSION"));
  const forge = await scan("forge");
  assert.equal(forge.verdict, "NOT_SUPPORTED");
  assert.ok(rules(forge).has("NOT_FABRIC"));
});

test("jar-in-jar satisfies dependencies and is scanned", async () => {
  const r = await scan("outer");
  assert.equal(r.verdict, "WORKS");
  assert.equal(r.census.length, 5, "nested mod's mixins are included");
});

test("hostile jars become NOT_SUPPORTED, never exceptions", async () => {
  for (const name of ["bomb", "traversal", "dupe"]) {
    const r = await scan(name);
    assert.equal(r.verdict, "NOT_SUPPORTED", name);
  }
  const garbage = await scanBytes(new Uint8Array(4096).fill(7), "x.jar", ENV);
  assert.equal(garbage.verdict, "NOT_SUPPORTED");
  assert.ok(rules(garbage).has("JAR_REJECTED"));
});

test("base index: missing target class or method -> NEEDS_CATALOG_BUILD + missingSymbols", async () => {
  const base = {
    baseBuildId: "test-base",
    classes: new Map<string, Set<string>>([
      ["net/minecraft/client/gui/Gui", new Set(["render(Lnet/minecraft/client/gui/GuiGraphics;F)V"])],
      // net/minecraft/client/Minecraft deliberately absent (e.g. removed by TeaVM)
    ]),
  };
  const r = await scan("good", { ...ENV, base });
  assert.equal(r.verdict, "NEEDS_CATALOG_BUILD");
  assert.equal(r.baseBuildId, "test-base");
  assert.ok(r.missingSymbols.includes("net/minecraft/client/Minecraft"));

  const withMc = new Map([...base.classes, ["net/minecraft/client/Minecraft", new Set(["getFps()I"])]]);
  const noDraw = await scan("good", { ...ENV, base: { ...base, classes: withMc } });
  assert.equal(noDraw.verdict, "NEEDS_CATALOG_BUILD", "GuiGraphics.drawString is not exposed");
  assert.ok(rules(noDraw).has("HOST_SYMBOL_MISSING"));
  assert.ok(noDraw.missingSymbols.includes("net/minecraft/client/gui/GuiGraphics.drawString(Ljava/lang/String;III)V"));

  const ok = await scan("good", {
    ...ENV,
    base: { ...base, classes: new Map([...withMc, ["net/minecraft/client/gui/GuiGraphics", new Set(["drawString(Ljava/lang/String;III)V"])]]) },
  });
  assert.equal(ok.verdict, "WORKS", JSON.stringify(ok.findings));
});

test("version predicates", () => {
  assert.equal(satisfies("26.2", ["~26.2"]), true);
  assert.equal(satisfies("26.2.1", ["~26.2"]), true);
  assert.equal(satisfies("26.3", ["~26.2"]), false);
  assert.equal(satisfies("26.2", [">=26.2 <26.3"]), true);
  assert.equal(satisfies("26.2", ["1.21.11"]), false);
  assert.equal(satisfies("26.2", ["1.21.11", "26.2"]), true);
  assert.equal(satisfies("26.2", ["26.2.x"]), true);
  assert.equal(satisfies("26.2", ["*"]), true);
  assert.equal(satisfies("26.2", ["^26.0"]), true);
  assert.equal(satisfies("26.2-rc1", [">=26.2"]), false);
  assert.equal(satisfies("26.2", ["weird-thing!"]), null);
});

test("cache key", () => {
  const sha = "a".repeat(64);
  assert.equal(cacheKey({ jarSha256: sha, baseBuildId: "b1", engineVersion: "e1" }), `v1|${sha}|b1|e1`);
  assert.notEqual(
    cacheKey({ jarSha256: sha, baseBuildId: "b1", engineVersion: "e1" }),
    cacheKey({ jarSha256: sha, baseBuildId: "b2", engineVersion: "e1" }),
  );
  assert.throws(() => cacheKey({ jarSha256: "xyz", baseBuildId: "b", engineVersion: "e" }));
  assert.throws(() => cacheKey({ jarSha256: sha, baseBuildId: "a|b", engineVersion: "e" }));
});

test("pure-JS SHA-256 fallback matches WebCrypto", async () => {
  const { sha256HexSync, sha256Hex } = await import("../src/sha256.ts");
  assert.equal(sha256HexSync(new Uint8Array()), "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
  assert.equal(sha256HexSync(new TextEncoder().encode("abc")), "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  for (const name of ["good", "bomb", "outer"]) {
    const b = fixture(name);
    assert.equal(sha256HexSync(b), await sha256Hex(b), name);
  }
});

test("every rule id in src/scan.ts is documented in specs/scan-rules.md", async () => {
  const { readFileSync } = await import("node:fs");
  const code = readFileSync(new URL("../src/scan.ts", import.meta.url), "utf8");
  const spec = readFileSync(new URL("../specs/scan-rules.md", import.meta.url), "utf8");
  const ids = new Set([...code.matchAll(/rule: "([A-Z_]+)"/g)].map((m) => m[1]));
  const shorthand = spec.replace(/`MIXIN_ADDS_FIELDS` \/ `_METHODS` \/ `_INTERFACES`/, "`MIXIN_ADDS_FIELDS` `MIXIN_ADDS_METHODS` `MIXIN_ADDS_INTERFACES`");
  for (const id of ids) assert.ok(shorthand.includes(`\`${id}\``), `${id} missing from scan-rules.md`);
});

test("CAPS_LIVE: every kind scans clean when its hook exists, and needs a hook (NO_HOOK) when it doesn't", async () => {
  const { CAPS_LIVE } = await import("../src/scan.ts");
  const { baseIndexOf } = await import("../src/runtime/hooktable.ts");
  const { readFileSync } = await import("node:fs");
  const table = JSON.parse(readFileSync(new URL("../spikes/wasm-hooks/hooktable.json", import.meta.url), "utf8"));
  const env = { ...ENV, caps: CAPS_LIVE, base: baseIndexOf(table), hooks: table.hooks };
  for (const n of ["constant", "expr", "arg", "redirect", "wrap", "args", "condition", "invoke", "method", "overwrite"]) {
    const r = await scan(n, env);
    assert.equal(r.verdict, "WORKS", `${n}: ${JSON.stringify(r.findings)}`);
  }
  // advanced: @Redirect/@ModifyConstant/@Overwrite are supported kinds now, but this build has no hooks where it needs them
  const adv = await scan("advanced", env);
  assert.ok(!rules(adv).has("MIXIN_KIND"));
  assert.ok(adv.findings.filter((f) => f.rule === "NO_HOOK").length >= 3, JSON.stringify(adv.findings));
});

test("jar-in-jar siblings meet each other's dependencies (Cardinal Components' modules, run 49045084209)", async () => {
  const { crc32 } = await import("../src/runtime/jzip.ts");
  const enc = new TextEncoder();
  const zip = (files: Record<string, Uint8Array | string>): Uint8Array => {
    const parts: Uint8Array[] = [], central: Uint8Array[] = [];
    let off = 0;
    for (const [name, body] of Object.entries(files)) {
      const data = typeof body === "string" ? enc.encode(body) : body, n = enc.encode(name), crc = crc32(data);
      const h = new DataView(new ArrayBuffer(30));
      h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint32(14, crc, true);
      h.setUint32(18, data.length, true); h.setUint32(22, data.length, true); h.setUint16(26, n.length, true);
      const c = new DataView(new ArrayBuffer(46));
      c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint32(16, crc, true);
      c.setUint32(20, data.length, true); c.setUint32(24, data.length, true); c.setUint16(28, n.length, true); c.setUint32(42, off, true);
      parts.push(new Uint8Array(h.buffer), n, data);
      central.push(new Uint8Array(c.buffer), n);
      off += 30 + n.length + data.length;
    }
    const size = central.reduce((a, b) => a + b.length, 0);
    const e = new DataView(new ArrayBuffer(22));
    e.setUint32(0, 0x06054b50, true); e.setUint16(8, Object.keys(files).length, true); e.setUint16(10, Object.keys(files).length, true);
    e.setUint32(12, size, true); e.setUint32(16, off, true);
    const all = [...parts, ...central, new Uint8Array(e.buffer)];
    const out = new Uint8Array(all.reduce((a, b) => a + b.length, 0));
    let p = 0;
    for (const a of all) { out.set(a, p); p += a.length; }
    return out;
  };
  const fmj = (id: string, depends: Record<string, string>, jars: string[] = []) =>
    JSON.stringify({ schemaVersion: 1, id, version: "8.0.1", environment: "*", depends, jars: jars.map((file) => ({ file })) });
  const base = zip({ "fabric.mod.json": fmj("cca-base", { minecraft: "*" }) });
  const entity = zip({ "fabric.mod.json": fmj("cca-entity", { "cca-base": "*" }) });
  const api = zip({ "fabric.mod.json": fmj("cca-api", {}, ["META-INF/jars/base.jar", "META-INF/jars/entity.jar"]), "META-INF/jars/base.jar": base, "META-INF/jars/entity.jar": entity });
  const r = await scanBytes(api, "cca-api.jar", ENV);
  assert.ok(!rules(r).has("MISSING_DEPENDENCY"), JSON.stringify(r.findings.filter((f) => f.rule === "MISSING_DEPENDENCY")));
  assert.deepEqual(r.mod?.provides, ["cca-base", "cca-entity"], "nested mods count as provided for other mods");
});
