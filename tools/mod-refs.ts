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
import { inferAccessorName } from "../src/mixin.ts";
import { bundledFabricApi, CAPS_LIVE, extendableKey, scanBytes } from "../src/scan.ts";
import { FABRIC_PROVIDED } from "../src/runtime/fabric.ts";
import { ownerKind } from "../src/owners.ts";
import { checkBlocked, hasStatic } from "../src/runtime/classlib.ts";
import { baseIndexOf, type HookTable } from "../src/runtime/hooktable.ts";

const args = process.argv.slice(2);
const jsonAt = args.indexOf("--json");
const jsonOut = jsonAt >= 0 ? args.splice(jsonAt, 2)[1] : null;
// --table <hooktable.json>: judge the jars against a built (or previewed) client, as the browser does:
// its bridge (game members) and hooks. All jars in the set count as loaded (their classes are shared).
const tableAt = args.indexOf("--table");
const table = tableAt >= 0 ? (JSON.parse(readFileSync(args.splice(tableAt, 2)[1], "utf8")) as HookTable) : null;
const files = args.flatMap((a) => (statSync(a).isDirectory() ? readdirSync(a).filter((n) => n.endsWith(".jar")).map((n) => join(a, n)) : [a]));

// Game classes and the libraries the game ships (bridged from the build like game classes).
const isGame = (o: string) => ["game", "server", "library"].includes(ownerKind(o));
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
  jdkMissing: string[];
  missing: string[];
  findings: string[];
  /** Peer keys (hookgen/peers.ts) its classes and lambdas need: game supertypes joined by "&". */
  peers: string[];
  /** Its access widener's "extendable" entries ("class owner" / "method owner name desc"). */
  extendable: string[];
}

/**
 * Heuristic coverage check: a java.* call counts as covered when its "name(desc)" appears in the
 * runtime's class library sources (virtual methods are dispatched by receiver kind, so the owner
 * isn't part of the key), or its "owner.name(desc)" does (statics).
 */
const LIB_SRC = ["classlib", "vfs", "jutil", "jtext", "jextra", "threads", "reflect", "jabstract", "gsonshim", "interp"].map((n) => `../src/runtime/${n}.ts`).map((f) => readFileSync(new URL(f, import.meta.url), "utf8")).join("\n");
function jdkCovered(key: string): boolean {
  const dot = key.indexOf(".");
  const owner = key.slice(0, dot);
  const member = key.slice(dot + 1);
  const name0 = member.slice(0, member.indexOf("("));
  if (hasStatic(key)) return true;
  // Blocked members are the scanner's business (SECURITY rules), not a coverage gap.
  try {
    checkBlocked(owner, name0);
  } catch {
    return true;
  }
  // Generic paths: functional interfaces (lambdas, or mod classes implementing them), exception and
  // base-class constructors, PrintStream printing, StringBuilder by name.
  if (/^java\/util\/function\/|^java\/lang\/Runnable$|^java\/util\/Comparator$|^java\/util\/concurrent\/Callable$/.test(owner) && !member.startsWith("<init>")) return true;
  if (member.startsWith("<init>") && (/(Exception|Error|Throwable)$/.test(owner) || ["java/lang/Object", "java/lang/Enum", "java/lang/Record"].includes(owner))) return true;
  if (owner === "java/io/PrintStream" && /^print(ln)?$/.test(name0)) return true;
  if (owner === "java/lang/StringBuilder" && LIB_SRC.includes(`"${name0}`)) return true;
  if (LIB_SRC.includes(`name === "${name0}"`) && LIB_SRC.includes(`"${owner}"`)) return true;
  if (member.startsWith("<init>")) {
    return LIB_SRC.includes(`"${key.slice(0, dot)}${member.slice(6)}"`) || LIB_SRC.includes(`${key.slice(0, dot)}${member.slice(6)}`);
  }
  const name = member.slice(0, member.indexOf("("));
  return LIB_SRC.includes(`"${member}"`) || LIB_SRC.includes(`${key}`) || LIB_SRC.includes(`case "${name}":`) || (/^(equals|hashCode|toString|getClass)\(/.test(member));
}

type Acc = { methods: Set<string>; fields: Set<string>; classes: Set<string>; shadows: Set<string>; fabric: Set<string>; libs: Set<string>; jdk: Set<string>; types: Map<string, { sup: string | null; ifaces: string[]; mixin: boolean; members: Set<string> }>; ownRefs: { owner: string; key: string; field: boolean }[]; lambdas: Set<string> };
const PEER_JDK = /^java\/util\/function\/|^java\/lang\/Runnable$|^java\/util\/Comparator$|^java\/util\/concurrent\/Callable$/;

/** Peer keys for a mod's classes (game superclass + game interfaces) and lambdas passed as game interfaces. */
function peerKeys(acc: Acc): string[] {
  const out = new Set<string>();
  const gameIfaces = (cls: string, seen = new Set<string>()): string[] => {
    const t = acc.types.get(cls);
    if (!t || seen.has(cls)) return [];
    seen.add(cls);
    return t.ifaces.flatMap((i) => (acc.types.has(i) ? gameIfaces(i, seen) : isGame(i) ? [i] : []));
  };
  for (const [cls, t] of acc.types) {
    if (t.mixin) continue;
    let sup: string | null = null;
    const ifaces = new Set<string>(gameIfaces(cls));
    for (let c: string | null = t.sup; c; ) {
      const ct = acc.types.get(c);
      if (!ct) {
        if (isGame(c)) sup = c;
        break;
      }
      for (const i of gameIfaces(c)) ifaces.add(i);
      c = ct.sup;
    }
    if (sup) out.add([sup, ...[...ifaces].sort()].join("&"));
    else if (ifaces.size) out.add(["java/lang/Object", ...[...ifaces].sort()].join("&"));
  }
  for (const i of acc.lambdas) out.add(`java/lang/Object&${i}`);
  return [...out].sort();
}

/** Members mods reach through their own subclass (MyScreen.hasShiftDown()): bridged on the game superclass. */
function resolveOwnRefs(acc: Acc): void {
  for (const r of acc.ownRefs) {
    let c: string | null = r.owner;
    let own = false;
    while (c && acc.types.has(c)) {
      if (acc.types.get(c)!.members.has(r.key)) own = true;
      c = acc.types.get(c)!.sup;
    }
    if (own) continue;
    if (!c || !isGame(c)) continue;
    (r.field ? acc.fields : acc.methods).add(`${c}.${r.key}`);
  }
}

async function walk(jar: Jar, acc: Acc): Promise<void> {
  for (const entry of jar.classEntries) {
    let cf: ClassFile;
    try {
      cf = await jar.loadClass(entry);
    } catch {
      continue;
    }
    const mixin = findAnnotation(cf.annotations, MIXIN);
    const targets = mixin ? [...strings(mixin.values.value), ...strings(mixin.values.targets).map((t) => t.replaceAll(".", "/"))] : [];
    acc.types.set(cf.name, { sup: cf.superName, ifaces: cf.interfaces, mixin: !!mixin, members: new Set([...cf.methods.map((x) => x.name + x.desc), ...cf.fields.map((x) => `${x.name}:${x.desc}`)]) });
    // Every game/library member in the constant pool (calls, field access, method references in
    // lambdas): the same view the scanner judges, so all of them get bridged.
    for (const r of cf.cpMembers) {
      if (!isGame(r.owner) || (r.name === "<init>" && r.owner === cf.superName)) continue; // super(...) calls aren't bridged
      const isField = !r.desc.startsWith("(");
      (isField ? acc.fields : acc.methods).add(`${r.owner}.${r.name}${isField ? ":" : ""}${r.desc}`);
    }
    for (const m of [...cf.fields, ...cf.methods]) {
      const isField = cf.fields.includes(m);
      if (mixin && findAnnotation(m.annotations, SHADOW)) for (const t of targets) acc.shadows.add(`${t}.${m.name}${isField ? ":" : ""}${m.desc}`);
      const accAnn = mixin ? (findAnnotation(m.annotations, ACCESSOR) ?? findAnnotation(m.annotations, INVOKER)) : undefined;
      if (accAnn) {
        for (const t of targets) acc.shadows.add(`${t}.<accessor ${m.name}>${m.desc}`);
        // The member it reaches (bridged like a shadow): @Accessor a field (getter's return or
        // setter's parameter type), @Invoker a method of the same descriptor. Constructor invokers
        // go through the class's constructor refs instead.
        const isAcc = !!findAnnotation(m.annotations, ACCESSOR);
        const name = strings(accAnn.values.value)[0] || inferAccessorName(m.name, isAcc);
        const params = m.desc.slice(1, m.desc.indexOf(")"));
        const ret = m.desc.slice(m.desc.indexOf(")") + 1);
        const member = isAcc ? `${name}:${ret !== "V" ? ret : params}` : name === "<init>" || /^(new|create)[A-Z]/.test(m.name) ? null : `${name}${m.desc}`;
        if (member && !member.endsWith(":")) for (const t of targets) acc.shadows.add(`${t}.${member}`);
      }
      for (const r of m.code?.refs ?? []) {
        if (r.op === "invoke" || r.op === "field") {
          const key = `${r.owner}.${r.name}${r.op === "field" ? ":" : ""}${r.desc}`;
          if (isGame(r.owner)) (r.op === "invoke" ? acc.methods : acc.fields).add(key);
          else if (r.owner.startsWith("net/fabricmc/fabric/api/")) acc.fabric.add(key);
          else if (/^org\/lwjgl\/|^net\/fabricmc\/loader\//.test(r.owner)) acc.libs.add(key);
          else if (/^java\//.test(r.owner) && r.op === "invoke") acc.jdk.add(key);
          else if (!mixin && r.owner !== cf.name && !isGame(r.owner) && !/^(java|javax|jdk|sun|org\/spongepowered|com\/llamalad7)\//.test(r.owner) && r.name !== "<init>") acc.ownRefs.push({ owner: r.owner, key: `${r.name}${r.op === "field" ? ":" : ""}${r.desc}`, field: r.op === "field" });
          if (!mixin && r.owner === cf.name && r.name !== "<init>" && !cf.methods.some((x) => x.name === r.name && x.desc === r.desc) && !cf.fields.some((x) => x.name === r.name && x.desc === r.desc)) acc.ownRefs.push({ owner: r.owner, key: `${r.name}${r.op === "field" ? ":" : ""}${r.desc}`, field: r.op === "field" });
        } else if (r.op === "indy" && r.bootstrap?.owner === "java/lang/invoke/LambdaMetafactory") {
          const ret = r.desc.slice(r.desc.indexOf(")") + 1);
          const iface = ret.startsWith("L") ? ret.slice(1, -1) : "";
          if (iface && (isGame(iface) || PEER_JDK.test(iface))) acc.lambdas.add(iface);
        } else if (r.op === "class" && isGame(r.cls)) acc.classes.add(r.cls);
      }
    }
  }
  for (const n of jar.nested) if (!bundledFabricApi(n, { providedMods: new Map([["fabric-api", "*"]]) })) await walk(n, acc);
}

// Installed: what the page provides (loader, Fabric API live edition) plus every mod in this set.
const provided = new Map<string, string>([["fabricloader", "0.19.3"], ["java", "25"], ["minecraft", "26.2"], ...Object.entries(FABRIC_PROVIDED)]);
const setClasses = new Set<string>();
for (const f of files) {
  try {
    const j = await openJar(new Uint8Array(readFileSync(f)), basename(f));
    for (const x of [j, ...j.nested]) if (x.mod) provided.set(x.mod.id, x.mod.version);
    for (const x of [j, ...j.nested.filter((n) => !bundledFabricApi(n, { providedMods: provided }))]) for (const e of x.classEntries) setClasses.add(e.slice(0, -6));
  } catch {
    // unreadable jar: reported below
  }
}

const results: ModRefs[] = [];
for (const f of files) {
  const bytes = new Uint8Array(readFileSync(f));
  let jar: Jar;
  try {
    jar = await openJar(bytes, basename(f));
  } catch (e) {
    console.error(`${basename(f)}: not readable (${(e as Error).message})`);
    continue;
  }
  const acc: Acc = { methods: new Set<string>(), fields: new Set<string>(), classes: new Set<string>(), shadows: new Set<string>(), fabric: new Set<string>(), libs: new Set<string>(), jdk: new Set<string>(), types: new Map(), ownRefs: [], lambdas: new Set<string>() };
  await walk(jar, acc);
  resolveOwnRefs(acc);
  const report = await scanBytes(bytes, basename(f), { caps: CAPS_LIVE, minecraftVersion: "26.2", providedMods: provided, ...(table ? { base: baseIndexOf(table), hooks: table.hooks, providedClasses: setClasses } : {}) });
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
    // @ModifyVariable at HEAD changes an argument: an ARG hook on the first parameter of that type.
    // Accessors and invokers reach members through the bridge (gameMethods/gameFields): no hook.
    hooks: [...new Set(report.census.filter((c) => c.kind !== "accessor" && c.kind !== "invoker").map((c) => (c.kind === "modifyVariable" && c.position.startsWith("HEAD") && c.argType ? `${c.targetClass} ${c.targetMethod} @ARG ${c.argType}` : `${c.targetClass} ${c.targetMethod} @${c.position}`)))].sort(),
    jdkMissing: sorted(acc.jdk).filter((k) => !jdkCovered(k)),
    missing: report.missingSymbols,
    findings: report.findings.filter((f) => f.severity !== "info").map((f) => `${f.severity} ${f.rule}: ${f.message}`),
    verdict: report.verdict,
    summary: report.summary,
    peers: peerKeys(acc),
    extendable: await extendableOf(jar),
  });
}

for (const r of results) {
  console.log(`\n=== ${r.jar} (${r.modId}): ${r.verdict} — ${r.summary}`);
  console.log(`depends: ${JSON.stringify(r.depends)}`);
  console.log(`game: ${r.gameMethods.length} methods, ${r.gameFields.length} fields, ${r.gameClasses.length} classes; mixin shadows/accessors: ${r.shadows.length}; fabric api: ${r.fabricApi.length}; other libs: ${r.otherLibs.length}`);
  console.log(`peers (${r.peers.length}): ${r.peers.join(" ")}`);
  console.log(`hooks (${r.hooks.length}):`);
  for (const h of r.hooks) console.log(`  ${h}`);
  console.log(`fabric api:`);
  for (const x of r.fabricApi) console.log(`  ${x}`);
  console.log(`other libs:`);
  for (const x of r.otherLibs.slice(0, 40)) console.log(`  ${x}`);
  console.log(`findings:`);
  for (const x of r.findings) console.log(`  ${x}`);
  console.log(`missing game/library members (${r.missing.length}):`);
  for (const x of r.missing.slice(0, 40)) console.log(`  ${x}`);
  console.log(`java library calls the runtime may not have (${r.jdkMissing.length}):`);
  for (const x of r.jdkMissing) console.log(`  ${x}`);
}
// Across all mods: which missing java library calls matter most.
const missCount = new Map<string, number>();
for (const r of results) for (const k of r.jdkMissing) missCount.set(k, (missCount.get(k) ?? 0) + 1);
console.log(`\n=== java library calls not found in the runtime's class library, by number of mods (${missCount.size})`);
for (const [k, n] of [...missCount].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))) console.log(`  ${n}  ${k}`);
if (jsonOut) writeFileSync(jsonOut, JSON.stringify(results, null, 2));

async function extendableOf(jar: Jar): Promise<string[]> {
  const aw = jar.mod?.accessWidener;
  if (!aw || !jar.zip.has(aw)) return [];
  const text = await jar.zip.readText(aw);
  return [...new Set(text.split("\n").map((l) => extendableKey(l.replace(/#.*/, ""))).filter((k): k is string => !!k))].sort();
}
