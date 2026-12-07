import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { crc32 } from "node:zlib";
import { installModlab, modPackPath } from "../src/web/page.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";

const table = JSON.parse(readFileSync(new URL("../spikes/wasm-hooks/hooktable.json", import.meta.url), "utf8")) as HookTable;

/** A stored (uncompressed) zip of the given files. */
function zip(files: Record<string, string>): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [], central: Uint8Array[] = [];
  let off = 0;
  for (const [name, body] of Object.entries(files)) {
    const data = enc.encode(body), n = enc.encode(name), crc = crc32(data);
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
}

test("mod packs: resourcepacks/<folder>/ paths, nothing outside a plain folder", () => {
  assert.deepEqual(modPackPath("resourcepacks/red/pack.mcmeta"), { folder: "red", rest: "pack.mcmeta" });
  assert.deepEqual(modPackPath("resourcepacks/red/assets/x/textures/a.png"), { folder: "red", rest: "assets/x/textures/a.png" });
  assert.equal(modPackPath("resourcepacks/pack.mcmeta"), null);
  assert.equal(modPackPath("resourcepacks/../assets/x.png"), null);
  assert.equal(modPackPath("resourcepacks/red/../../x"), null);
  assert.equal(modPackPath("resourcepacks/red//x"), null);
  assert.equal(modPackPath("assets/red/pack.mcmeta"), null);
});

test("mod packs: a jar's built-in packs are offered with their files; folders without pack.mcmeta are not", async () => {
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);
  await library.add(
    zip({
      "fabric.mod.json": JSON.stringify({ schemaVersion: 1, id: "frames", version: "1" }),
      "assets/frames/lang/en_us.json": "{}",
      "resourcepacks/red/pack.mcmeta": '{"pack":{"description":"Red frames"}}',
      "resourcepacks/red/assets/frames/textures/frame.png": "RED",
      "resourcepacks/blue/pack.mcmeta": '{"pack":{"description":"Blue frames"}}',
      "resourcepacks/blue/assets/frames/textures/frame.png": "BLUE",
      "resourcepacks/notapack/assets/frames/textures/frame.png": "X",
    }),
    "impact-frames.jar",
  );
  const m = installModlab({ table, bridge: { methods: {}, fields: {} }, ui: false, library }, {});
  for (let i = 0; i < 50 && !m.ui.packCount!(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(m.ui.packCount!(), 2);
  const ids = [0, 1].map((i) => m.ui.packId!(i));
  assert.ok(ids.every((id) => id.startsWith("livemods/") && /\/(red|blue)$/.test(id)), ids.join(","));
  assert.match(m.ui.packTitle!(0), /^impact-frames\.jar: (blue|red)$/);
  const red = ids.findIndex((id) => id.endsWith("/red"));
  assert.deepEqual(Array.from({ length: m.ui.packFileCount!(red) }, (_, j) => m.ui.packFile!(red, j)), ["assets/frames/textures/frame.png", "pack.mcmeta"]);
  assert.ok(m.ui.packHas!(red, "pack.mcmeta") && !m.ui.packHas!(red, "assets/frames/nope.png"));
  assert.equal(Buffer.from(m.ui.packBase64!(red, "assets/frames/textures/frame.png"), "base64").toString(), "RED");
  // Pack files stay out of the mods' own asset pack.
  assert.deepEqual(Array.from({ length: m.ui.resCount() }, (_, i) => m.ui.resPath(i)), ["assets/frames/lang/en_us.json"]);
});
