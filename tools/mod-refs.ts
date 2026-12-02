/**
 * What does a mod touch? Lists, per jar (nested jars included):
 *   - game members it calls or reads (net/minecraft, com/mojang): these must be bridged to run live;
 *   - members its mixins @Shadow or reach through @Accessor/@Invoker on their targets;
 *   - Fabric API it uses (net/fabricmc/fabric/api), and other libraries (LWJGL, ...);
 *   - its mixin hook points (from the scanner's census records) and declared dependencies.
 *
 *   npx tsx tools/mod-refs.ts <jar or folder>... [--json <out.json>]
 */
import { readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { openJar, type Jar } from "../src/jar.ts";
import { findAnnotation, strings, type ClassFile } from "../src/classfile.ts";
import { CAPS_LIVE, scanBytes } from "../src/scan.ts";
import { FABRIC_PROVIDED } from "../src/runtime/fabric.ts";

const args = process.argv.slice(2);
const jsonAt = args.indexOf("--json");
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
const files = args.flatMap((a) => (statSync(a).isDirectory() ? readdirSync(a).filter((n) => n.endsWith(".jar")).map((n) => join(a, n)) : [a]));

const isGame = (o: string) => o.startsWith("net/minecraft/") || o.startsWith("com/mojang/");
const SHADOW = "Lorg/spongepowered/asm/mixin/Shadow;";
const MIXIN = "Lorg/spongepowered/asm/mixin/Mixin;";
const ACCESSOR = "Lorg/spongepowered/asm/mixin/gen/Accessor;";
const INVOKER = "Lorg/spongepowered/asm/mixin/gen/Invoker;";

interface ModRefs {
  jar: string;
  modId: string | null;
  depends: Record<string, unknown>;
  gameMethods: string[];
  gameFields: string[];
  gameClasses: string[];
  shadows: string[];
  fabricApi: string[];
  otherLibs: string[];
  hooks: string[];
  verdict: string;
  summary: string;
}

async function walk(jar: Jar, acc: { methods: Set<string>; fields: Set<string>; classes: Set<string>; shadows: Set<string>; fabric: Set<string>; libs: Set<string> }): Promise<void> {
  for (const entry of jar.classEntries) {
    let cf: ClassFile;
    try {
      cf = await jar.loadClass(entry);
    } catch {
      continue;
    }
    const mixin = findAnnotation(cf.annotations, MIXIN);
    const targets = mixin ? [...strings(mixin.values.value), ...strings(mixin.values.targets).map((t) => t.replaceAll(".", "/"))] : [];
    for (const m of [...cf.fields, ...cf.methods]) {
      const isField = cf.fields.includes(m);
      if (mixin && findAnnotation(m.annotations, SHADOW)) for (const t of targets) acc.shadows.add(`${t}.${m.name}${isField ? ":" : ""}${m.desc}`);
      if (mixin && (findAnnotation(m.annotations, ACCESSOR) || findAnnotation(m.annotations, INVOKER))) for (const t of targets) acc.shadows.add(`${t}.<accessor ${m.name}>${m.desc}`);
      for (const r of m.code?.refs ?? []) {
        if (r.op === "invoke" || r.op === "field") {
          const key = `${r.owner}.${r.name}${r.op === "field" ? ":" : ""}${r.desc}`;
          if (isGame(r.owner)) (r.op === "invoke" ? acc.methods : acc.fields).add(key);
          else if (r.owner.startsWith("net/fabricmc/fabric/api/")) acc.fabric.add(key);
          else if (/^org\/lwjgl\/|^net\/fabricmc\/loader\//.test(r.owner)) acc.libs.add(key);
        } else if (r.op === "class" && isGame(r.cls)) acc.classes.add(r.cls);
      }
    }
  }
  for (const n of jar.nested) await walk(n, acc);
}

// Installed: what the page provides (loader, Fabric API live edition) plus every mod in this set.
const provided = new Map<string, string>([["fabricloader", "0.19.3"], ["java", "25"], ["minecraft", "26.2"], ...Object.entries(FABRIC_PROVIDED)]);
for (const f of files) {
  const j = await openJar(new Uint8Array(readFileSync(f)), basename(f));
  for (const x of [j, ...j.nested]) if (x.mod) provided.set(x.mod.id, x.mod.version);
}

const results: ModRefs[] = [];
for (const f of files) {
  const bytes = new Uint8Array(readFileSync(f));
  const jar = await openJar(bytes, basename(f));
  const acc = { methods: new Set<string>(), fields: new Set<string>(), classes: new Set<string>(), shadows: new Set<string>(), fabric: new Set<string>(), libs: new Set<string>() };
  await walk(jar, acc);
  const report = await scanBytes(bytes, basename(f), { caps: CAPS_LIVE, minecraftVersion: "26.2", providedMods: provided });
  const sorted = (s: Set<string>) => [...s].sort();
  results.push({
    jar: basename(f),
    modId: jar.mod?.id ?? null,
    depends: (jar.mod as { depends?: Record<string, unknown> } | null)?.depends ?? {},
    gameMethods: sorted(acc.methods),
    gameFields: sorted(acc.fields),
    gameClasses: sorted(acc.classes),
    shadows: sorted(acc.shadows),
    fabricApi: sorted(acc.fabric),
    otherLibs: sorted(acc.libs),
    hooks: [...new Set(report.census.map((c) => `${c.targetClass} ${c.targetMethod} @${c.position}`))].sort(),
    verdict: report.verdict,
    summary: report.summary,
  });
}

for (const r of results) {
  console.log(`\n=== ${r.jar} (${r.modId}): ${r.verdict} — ${r.summary}`);
  console.log(`depends: ${JSON.stringify(r.depends)}`);
  console.log(`game: ${r.gameMethods.length} methods, ${r.gameFields.length} fields, ${r.gameClasses.length} classes; mixin shadows/accessors: ${r.shadows.length}; fabric api: ${r.fabricApi.length}; other libs: ${r.otherLibs.length}`);
  console.log(`hooks (${r.hooks.length}):`);
  for (const h of r.hooks) console.log(`  ${h}`);
  console.log(`fabric api:`);
  for (const x of r.fabricApi) console.log(`  ${x}`);
  console.log(`other libs:`);
  for (const x of r.otherLibs.slice(0, 40)) console.log(`  ${x}`);
}
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));
