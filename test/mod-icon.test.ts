import { test } from "node:test";
import assert from "node:assert/strict";
import { crc32 } from "node:zlib";
import { modJsonMeta } from "../src/web/page.ts";

/** A stored (uncompressed) zip of the given files. */
function zip(files: Record<string, Uint8Array | string>): Uint8Array {
  const enc = new TextEncoder();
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
}

const png = (n: number) => Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, n]);
const b64 = (u: Uint8Array) => Buffer.from(u).toString("base64");

test("mod icon: a single path from fabric.mod.json, as base64 PNG", async () => {
  const meta = await modJsonMeta(zip({ "fabric.mod.json": JSON.stringify({ id: "a", name: "A", icon: "assets/a/icon.png" }), "assets/a/icon.png": png(1) }));
  assert.equal(meta.name, "A");
  assert.equal(meta.icon, b64(png(1)));
});

test("mod icon: a size map picks the size closest to 64, and a leading slash is fine", async () => {
  const meta = await modJsonMeta(zip({ "fabric.mod.json": JSON.stringify({ id: "b", icon: { "16": "/s.png", "64": "/m.png", "512": "/l.png" } }), "s.png": png(16), "m.png": png(64), "l.png": png(255) }));
  assert.equal(meta.icon, b64(png(64)));
});

test("mod icon: missing file, non-PNG, or no icon gives none (the letter tile)", async () => {
  assert.equal((await modJsonMeta(zip({ "fabric.mod.json": JSON.stringify({ id: "c", icon: "gone.png" }) }))).icon, undefined);
  assert.equal((await modJsonMeta(zip({ "fabric.mod.json": JSON.stringify({ id: "d", icon: "i.png" }), "i.png": "not a png" }))).icon, undefined);
  assert.equal((await modJsonMeta(zip({ "fabric.mod.json": JSON.stringify({ id: "e" }) }))).icon, undefined);
});
