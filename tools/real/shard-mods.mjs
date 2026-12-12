// Splits the real mods into shards for the in-game test: one browser world with all 200 mods ran the
// runner out of memory (run 47628093702: the job was killed during the in-game test, exit 143).
// Every shard gets the library mods (any mod another jar depends on) plus its share of the rest.
//   node tools/real/shard-mods.mjs <real mods dir> <shards> <out base dir>
// Writes <out base>/0, /1, ... with symlinks to the jars, and prints the split.
import { execFileSync } from "node:child_process";
import { mkdirSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { join, resolve } from "node:path";

const [dir, nArg, outBase] = process.argv.slice(2);
const n = Math.max(1, Number(nArg) || 1);
const jars = readdirSync(dir).filter((f) => f.endsWith(".jar")).sort();
// Fabric API's modules (fabric-*), but not the language adapters (fabric-language-kotlin is a real jar
// here: run 47797052994 had it in one shard only, so libIPN, Fzzy Config, Veinminer and the mods on them
// were refused for a missing Kotlin in the other nine).
const SKIP = /^(minecraft|java|fabricloader|fabric-api|fabric|fabric-(?!language-).*|quilt.*)$/;
/**
 * fabric.mod.json as Fabric Loader reads it (src/jar.ts parseLenientJson): a BOM and raw control
 * characters inside strings (literal newlines in descriptions) are accepted. A strict JSON.parse
 * failing there made a library look like a mod with no dependencies, so it went to one shard only
 * (run 48689518846: Entity Model Features without Entity Texture Features).
 */
function lenientJson(text) {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of text.replace(/^\uFEFF/, "")) {
    const c = ch.charCodeAt(0);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (c < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${c.toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    out += ch;
  }
  return JSON.parse(out);
}
const meta = new Map();
for (const j of jars) {
  let m = {};
  try {
    // Untrusted data: parsed as JSON only.
    m = lenientJson(execFileSync("unzip", ["-p", join(dir, j), "fabric.mod.json"], { encoding: "utf8", maxBuffer: 1 << 22, stdio: ["ignore", "pipe", "ignore"] }));
  } catch (e) {
    console.log(`shard-mods: ${j}: fabric.mod.json unreadable (${e.message}); treated as a mod with no dependencies`);
  }
  const ids = [m.id, ...(Array.isArray(m.provides) ? m.provides : [])].filter((x) => typeof x === "string");
  const deps = Object.keys(m.depends && typeof m.depends === "object" ? m.depends : {}).filter((d) => !SKIP.test(d));
  meta.set(j, { ids, deps });
}
const needed = new Set([...meta.values()].flatMap((m) => m.deps));
const libs = jars.filter((j) => meta.get(j).ids.some((id) => needed.has(id)));
const rest = jars.filter((j) => !libs.includes(j));
rmSync(outBase, { recursive: true, force: true });
for (let k = 0; k < n; k++) {
  const d = join(outBase, String(k));
  mkdirSync(d, { recursive: true });
  const mine = [...libs, ...rest.filter((_, i) => i % n === k)];
  for (const j of mine) symlinkSync(resolve(dir, j), join(d, j));
  console.log(`shard ${k}: ${mine.length} jars (${libs.length} libraries + ${mine.length - libs.length})`);
}
console.log(`libraries in every shard: ${libs.join(", ")}`);
