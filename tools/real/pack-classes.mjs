#!/usr/bin/env node
/**
 * Packs the compiled game classes (the patched game the build hands TeaVM, hooks included) into one
 * file the page reads lazily: live weaving (docs/PLAN-90-7DAYS.md §1) applies mods' mixins to these
 * methods' bytecode. Never committed: it is the game, like the client itself.
 *
 *   node tools/real/pack-classes.mjs <classes dir> <out file> [prefix ...]
 *
 * Format (little-endian): "LMCB" u32 version(1) u32 indexBytes, index JSON
 * {"classes": {"net/minecraft/Foo": [offset, size, rawSize], ...}}, then each class deflate-raw
 * compressed at its offset (from the start of the data area). Default prefixes: net/minecraft/,
 * com/mojang/.
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { deflateRawSync } from "node:zlib";

export function packClasses(dir, prefixes = ["net/minecraft/", "com/mojang/"]) {
  const files = [];
  const walk = (d) => {
    for (const n of readdirSync(d)) {
      const p = join(d, n);
      if (statSync(p).isDirectory()) walk(p);
      else if (n.endsWith(".class")) files.push(p);
    }
  };
  walk(dir);
  const index = {};
  const blobs = [];
  let offset = 0;
  let raw = 0;
  for (const f of files.sort()) {
    const name = relative(dir, f).split(sep).join("/").slice(0, -6);
    if (!prefixes.some((p) => name.startsWith(p))) continue;
    const bytes = readFileSync(f);
    const z = deflateRawSync(bytes, { level: 9 });
    index[name] = [offset, z.length, bytes.length];
    blobs.push(z);
    offset += z.length;
    raw += bytes.length;
  }
  const idx = Buffer.from(JSON.stringify({ classes: index }));
  const head = Buffer.alloc(12);
  head.write("LMCB", 0, "latin1");
  head.writeUInt32LE(1, 4);
  head.writeUInt32LE(idx.length, 8);
  return { bytes: Buffer.concat([head, idx, ...blobs]), count: Object.keys(index).length, raw };
}

if (process.argv[1]?.endsWith("pack-classes.mjs")) {
  const [dir, out, ...prefixes] = process.argv.slice(2);
  if (!dir || !out) {
    console.error("usage: pack-classes.mjs <classes dir> <out file> [prefix ...]");
    process.exit(2);
  }
  const { bytes, count, raw } = packClasses(dir, prefixes.length ? prefixes : undefined);
  writeFileSync(out, bytes);
  console.log(`pack-classes: ${count} classes, ${(raw / 1048576).toFixed(1)} MiB -> ${(bytes.length / 1048576).toFixed(1)} MiB in ${out}`);
}
