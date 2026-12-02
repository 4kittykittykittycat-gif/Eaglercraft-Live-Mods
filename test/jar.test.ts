import { test } from "node:test";
import assert from "node:assert/strict";
import { FormatError } from "../src/errors.ts";
import { openJar, parseFabricModJson, mixinClassEntry, clientMixins } from "../src/jar.ts";
import { ZipArchive, DEFAULT_ZIP_LIMITS } from "../src/zip.ts";
import { fixture } from "./helpers.ts";

test("reads fabric.mod.json and mixin config", async () => {
  const jar = await openJar(fixture("good"), "good.jar");
  assert.equal(jar.loader, "fabric");
  assert.equal(jar.mod?.id, "goodmod");
  assert.equal(jar.mod?.environment, "client");
  assert.deepEqual(jar.mod?.entrypoints.client, [{ value: "com.example.good.GoodMod", adapter: "default" }]);
  assert.deepEqual(jar.mod?.depends.minecraft, ["~26.2"]);
  assert.equal(jar.mixinConfigs.length, 1);
  const cfg = jar.mixinConfigs[0];
  assert.equal(cfg.package, "com.example.good.mixin");
  assert.deepEqual(clientMixins(cfg), ["GuiMixin", "MinecraftMixin", "MinecraftAccessor"]);
  assert.equal(mixinClassEntry(cfg, "GuiMixin"), "com/example/good/mixin/GuiMixin.class");
  assert.equal(cfg.defaultRequire, 1);
});

test("jar-in-jar is opened recursively", async () => {
  const jar = await openJar(fixture("outer"), "outer.jar");
  assert.equal(jar.nested.length, 1);
  assert.equal(jar.nested[0].mod?.id, "goodmod");
  assert.equal(jar.nested[0].depth, 1);
});

test("nesting depth limit", async () => {
  await assert.rejects(openJar(fixture("outer"), "outer.jar", { ...(await import("../src/jar.ts")).DEFAULT_JAR_LIMITS, maxNestingDepth: 0 }), {
    code: "TOO_DEEP",
  });
});

test("detects other loaders", async () => {
  assert.equal((await openJar(fixture("forge"))).loader, "forge");
});

test("fabric.mod.json: object entrypoints, mixin objects, version arrays, BOM", () => {
  const m = parseFabricModJson(
    "﻿" +
      JSON.stringify({
        schemaVersion: 1,
        id: "x",
        version: "1",
        entrypoints: { main: [{ adapter: "kotlin", value: "a.B" }] },
        mixins: ["a.json", { config: "b.json", environment: "server" }],
        depends: { minecraft: [">=26.2", "26.3"] },
      }),
  );
  assert.deepEqual(m.entrypoints.main, [{ value: "a.B", adapter: "kotlin" }]);
  assert.deepEqual(m.mixins, [
    { config: "a.json", environment: "*" },
    { config: "b.json", environment: "server" },
  ]);
  assert.deepEqual(m.depends.minecraft, [">=26.2", "26.3"]);
});

test("fabric.mod.json errors", () => {
  assert.throws(() => parseFabricModJson("{nope"), { code: "BAD_JSON" });
  assert.throws(() => parseFabricModJson("[]"), { code: "BAD_MOD_JSON" });
  assert.throws(() => parseFabricModJson('{"id":"x"}'), { code: "BAD_MOD_JSON" });
});

test("zip: rejects non-zips, traversal names, duplicates, oversized archives", () => {
  assert.throws(() => ZipArchive.open(new Uint8Array(100)), { code: "NOT_A_ZIP" });
  assert.throws(() => ZipArchive.open(fixture("traversal")), { code: "BAD_ENTRY_NAME" });
  assert.throws(() => ZipArchive.open(fixture("dupe")), { code: "DUPLICATE_ENTRY" });
  assert.throws(() => ZipArchive.open(fixture("good"), { ...DEFAULT_ZIP_LIMITS, maxArchiveBytes: 100 }), { code: "JAR_TOO_LARGE" });
  assert.throws(() => ZipArchive.open(fixture("good"), { ...DEFAULT_ZIP_LIMITS, maxEntries: 2 }), { code: "TOO_MANY_ENTRIES" });
});

test("zip: bomb is stopped by the ratio limit", async () => {
  const z = ZipArchive.open(fixture("bomb"));
  await assert.rejects(z.read("a/Bomb.class"), { code: "ZIP_BOMB" });
});

test("zip: archive-wide uncompressed limit", async () => {
  const z = ZipArchive.open(fixture("good"), { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 500 });
  await assert.rejects(
    (async () => {
      for (const n of z.names()) await z.read(n);
    })(),
    (err: unknown) => err instanceof FormatError && (err.code === "ARCHIVE_TOO_LARGE" || err.code === "ENTRY_TOO_LARGE"),
  );
});

test("fabric.mod.json with raw control characters inside strings (as shipped by real mods)", () => {
  const m = parseFabricModJson('{"schemaVersion":1,"id":"etf","version":"1","description":"line one\nline two\ttabbed","name":"q\\"uote"}');
  assert.equal(m.id, "etf");
  assert.equal(m.name, 'q"uote');
  assert.throws(() => parseFabricModJson('{"id":"x","version":"1"} // trailing'), { code: "BAD_JSON" });
});
