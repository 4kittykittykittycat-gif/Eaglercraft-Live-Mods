import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { openGameClasses } from "../src/web/gameclasses.ts";
// @ts-expect-error plain ESM tool without types
import { packClasses } from "../tools/real/pack-classes.mjs";

test("game class bundle: packed in CI, read lazily one class at a time in the page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lmcb-"));
  const put = (p: string, b: Uint8Array) => (mkdirSync(join(dir, p, ".."), { recursive: true }), writeFileSync(join(dir, p), b));
  const a = Uint8Array.from({ length: 3000 }, (_, i) => (i * 7) & 0xff);
  const b = new Uint8Array([0xca, 0xfe, 0xba, 0xbe, 1, 2, 3]);
  put("net/minecraft/client/Minecraft.class", a);
  put("com/mojang/blaze3d/Thing$Inner.class", b);
  put("modlab/gen/Hooks.class", b); // not a game class: left out
  const { bytes, count } = packClasses(dir) as { bytes: Uint8Array; count: number };
  assert.equal(count, 2);
  let inflated = 0;
  const gc = openGameClasses(new Uint8Array(bytes), async (z) => (inflated++, new Uint8Array(inflateRawSync(z))));
  assert.deepEqual(gc.names().sort(), ["com/mojang/blaze3d/Thing$Inner", "net/minecraft/client/Minecraft"]);
  assert.equal(gc.has("modlab/gen/Hooks"), false);
  assert.equal(inflated, 0, "nothing inflated until asked");
  assert.deepEqual(await gc.get("net/minecraft/client/Minecraft"), a);
  assert.deepEqual(await gc.get("com/mojang/blaze3d/Thing$Inner"), b);
  await gc.get("net/minecraft/client/Minecraft");
  assert.equal(inflated, 2, "each class inflated once");
  assert.equal(await gc.get("net/minecraft/Nope"), null);
});
