/**
 * Adds what real mods need to a hook declaration: their hook points (HEAD/RETURN/TAIL/METHOD on
 * Minecraft classes, client side) and the game members they call or shadow (bridge).
 *
 *   npx tsx tools/real/decl-from-refs.ts <base decl.json> <mod-refs.json> <out decl.json>
 *
 * mod-refs.json comes from tools/mod-refs.ts. Hook ids continue after the base's. Hook points of other
 * mods, of the integrated server (it runs in a worker) and positions we can't generate yet are left
 * out and listed. Resolution against the real classes happens in hookgen (--lenient).
 */
import { readFileSync, writeFileSync } from "node:fs";
import type { HookDecl, HookTable } from "../../src/runtime/hooktable.ts";

const [baseFile, refsFile, outFile] = process.argv.slice(2);
const base = JSON.parse(readFileSync(baseFile, "utf8")) as HookTable;
const mods = JSON.parse(readFileSync(refsFile, "utf8")) as { modId: string | null; hooks: string[]; gameMethods: string[]; gameFields: string[]; shadows: string[] }[];

const isClientGame = (owner: string) => (owner.startsWith("net/minecraft/") || owner.startsWith("com/mojang/")) && !owner.startsWith("net/minecraft/server/");
let next = Math.max(-1, ...base.hooks.map((h) => h.id)) + 1;
const have = new Set(base.hooks.map((h) => `${h.owner} ${h.method.replace(/\(.*$/, "")} ${h.at}`));
const hooks: HookDecl[] = [...base.hooks];
const classes: Record<string, string[]> = Object.fromEntries(Object.entries(base.classes).map(([k, v]) => [k, [...v]]));
const add = (owner: string, member: string) => {
  if (!isClientGame(owner)) return;
  const list = (classes[owner] ??= []);
  if (!list.includes(member)) list.push(member);
};
const skipped: string[] = [];

for (const m of mods) {
  for (const h of m.hooks) {
    // "owner method[desc] @POSITION [target]"
    const match = /^(\S+) (\S+) @(\S+)(?: (.*))?$/.exec(h);
    if (!match) continue;
    const [, owner, method, pos] = match;
    const at = pos === "HEAD" || pos === "TAIL" || pos === "RETURN" || pos === "METHOD" ? pos : null;
    if (!isClientGame(owner)) {
      skipped.push(`${m.modId}: ${h} (not client-side Minecraft)`);
      continue;
    }
    if (!at) {
      skipped.push(`${m.modId}: ${h} (position not generated yet)`);
      continue;
    }
    const name = method.includes("(") ? method : method;
    const key = `${owner} ${name.replace(/\(.*$/, "")} ${at}`;
    if (have.has(key)) continue;
    have.add(key);
    const d: HookDecl = { id: next++, owner, method: name, at: at as HookDecl["at"] };
    if (at === "HEAD" || at === "RETURN") d.cancellable = true;
    if (at === "RETURN") d.modifyReturn = true;
    hooks.push(d);
  }
  // "owner.member": internal class names never contain ".", descriptors may contain "/".
  for (const ref of [...m.gameMethods, ...m.gameFields]) {
    const dot = ref.indexOf(".");
    add(ref.slice(0, dot), ref.slice(dot + 1));
  }
  for (const s of m.shadows) {
    if (s.includes("<accessor")) continue;
    const dot = s.indexOf(".");
    add(s.slice(0, dot), s.slice(dot + 1));
  }
}

const out: HookTable = { ...base, hooks, classes };
writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
console.log(`decl-from-refs: ${mods.length} mods -> ${hooks.length - base.hooks.length} new hook points, ${Object.values(classes).reduce((n, l) => n + l.length, 0)} bridge entries in ${Object.keys(classes).length} classes`);
for (const s of skipped) console.log(`  left out: ${s}`);
