/**
 * Live weaving B6 (docs/TASKS-90.md): the game methods TeaVM must not inline, so each stays a function of
 * its own in classes.wasm. Then a redirect slot, a post-link hook and a bridge export can reach it.
 * Inlined, a method is copied into its callers and none of those can (the run 48187126861 report: 598
 * hook requests and 309 bridge members "not a separate function in the module").
 *
 * The list: every method the mods' mixins inject into, every call target they hook, and every game
 * method their code calls. One line each, "dotted.Class.method" (all overloads), as the patched
 * WasmGCTarget.getInliningFilter reads it (tools/real/build-client.sh, LM_NO_INLINE_FILE).
 *
 *   npx tsx tools/real/no-inline-list.ts <mod-refs.json> <out.txt> [client.jar]
 *
 * With the official client jar: also the game methods each hooked method calls. A live-woven copy of a
 * hooked method calls them through the bridge, and inlined they have no function to export (run
 * 48547320600: "it uses LivingEntity.canBeAffected / Item.appendHoverText ..., which the build's bridge
 * doesn't have").
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { parseClass } from "../../src/classfile.ts";

const [refsPath, outPath, jarPath] = process.argv.slice(2);
if (!refsPath || !outPath) {
  console.error("usage: no-inline-list.ts <mod-refs.json> <out.txt>");
  process.exit(2);
}
const isGame = (o: string) => o.startsWith("net/minecraft/") || o.startsWith("com/mojang/");
const out = new Set<string>();
const add = (owner: string, name: string) => {
  if (!isGame(owner) || name === "<clinit>") return;
  out.add(`${owner.replace(/\//g, ".")}.${name}`);
};
const mods = JSON.parse(readFileSync(refsPath, "utf8")) as { hooks?: string[]; gameMethods?: string[] }[];
let hooks = 0;
/** Hooked game methods: "owner name" (all overloads). */
const hooked = new Set<string>();
for (const m of mods) {
  for (const h of m.hooks ?? []) {
    // "owner method[desc] @POSITION [target]"
    const match = /^(\S+) (\S+) @(\S+)(?: (.*))?$/.exec(h);
    if (!match) continue;
    hooks++;
    const [, owner, method, , rest = ""] = match;
    const paren = method.indexOf("(");
    add(owner, paren < 0 ? method : method.slice(0, paren));
    if (isGame(owner)) hooked.add(`${owner} ${paren < 0 ? method : method.slice(0, paren)}`);
    // A hooked call's target ("Lowner;name(desc)ret ..."): the live-woven copy calls it through the bridge.
    const t = /^L([^;]+);([^(\s]+)\(/.exec(rest);
    if (t) add(t[1], t[2]);
  }
  // LM_NO_INLINE_CALLS=0: only what the mixins hook (the B6 build kept 18,949 methods out of the
  // inliner and world creation overflowed the stack; the mods' plain game calls are most of that).
  if (process.env.LM_NO_INLINE_CALLS === "0") continue;
  for (const k of m.gameMethods ?? []) {
    // "owner.name(desc)"
    const paren = k.indexOf("(");
    const dot = k.lastIndexOf(".", paren);
    if (paren > 0 && dot > 0) add(k.slice(0, dot), k.slice(dot + 1, paren));
  }
}
let callees = 0;
if (jarPath && process.env.LM_NO_INLINE_CALLEES !== "0") {
  const byOwner = new Map<string, Set<string>>();
  for (const k of hooked) {
    const [o, n] = k.split(" ");
    (byOwner.get(o) ?? byOwner.set(o, new Set()).get(o)!).add(n);
  }
  const before = out.size;
  for (const [owner, names] of byOwner) {
    let bytes: Buffer;
    try {
      bytes = execFileSync("unzip", ["-p", jarPath, `${owner}.class`], { maxBuffer: 64 << 20 });
    } catch {
      continue;
    }
    if (!bytes.length) continue;
    let cf;
    try {
      cf = parseClass(new Uint8Array(bytes));
    } catch {
      continue;
    }
    for (const mm of cf.methods) {
      if (!names.has(mm.name) || !mm.code) continue;
      for (const r of mm.code.refs) if (r.op === "invoke" && r.name !== "<init>") add(r.owner, r.name);
    }
  }
  callees = out.size - before;
}
// The first line versions the patch (the list is the build cache key: a new line here forces the build
// that applies it). v2: compiled into the kit's teavm-core jar (v1 only edited a source copy).
// The fix map's redirect slots (tools/real/build-must.txt "noinline dotted.Owner.method"; LM_BUILD_MUST=0 skips).
{
  const must = process.env.LM_BUILD_MUST === "0" ? null : process.env.LM_BUILD_MUST || new URL("./build-must.txt", import.meta.url).pathname;
  if (must && existsSync(must)) for (const l of readFileSync(must, "utf8").split("\n")) if (l.startsWith("noinline ")) out.add(l.slice(9).trim());
}
// "*$vanilla": every hooked method's body (hookgen's name$vanilla<index>) stays a function of its own, so
// live weaving can redirect it (src/weave/live.ts bodyOf). The line is in the file, so in the cache key.
writeFileSync(outPath, [`# no-inline v3${process.env.LM_NO_INLINE_CALLS === "0" ? " hooks-only" : ""}`, "*$vanilla", ...[...out].sort()].join("\n") + "\n");
console.log(`no-inline: ${out.size} game methods (from ${hooks} hook points and the mods' game calls in ${mods.length} jars; ${callees} more called by hooked methods) -> ${outPath}`);
