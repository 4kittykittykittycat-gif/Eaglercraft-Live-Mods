/**
 * Adds what real mods need to a hook declaration: their hook points (HEAD/RETURN/TAIL/METHOD and call
 * sites: INVOKE, INVOKE_STRING; first call site when no ordinal is given) on
 * Minecraft classes, client side) and the game members they call or shadow (bridge).
 *
 *   npx tsx tools/real/decl-from-refs.ts <base decl.json> <mod-refs.json> <out decl.json> [official classes dir]
 *
 * With the official classes (unzipped client jar), hooks that work with local variables get the
 * official locals at their site (officialLocals), and STORE/LOAD hooks name their local, so the build
 * and the runtime match locals by name in Eaglercraft's patched classes (other slots, extra locals).
 *
 * mod-refs.json comes from tools/mod-refs.ts. Hook ids continue after the base's. Hook points of other
 * mods, of the integrated server (it runs in a worker) and positions we can't generate yet are left
 * out and listed. Resolution against the real classes happens in hookgen (--lenient).
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import type { HookDecl, HookTable } from "../../src/runtime/hooktable.ts";
import { ownerKind } from "../../src/owners.ts";
import { type OfficialLocal, officialLocalName, officialLocalsAt } from "./official-locals.ts";

const [baseFile, refsFile, outFile, officialDir] = process.argv.slice(2);
let officialNamed = 0;
const base = JSON.parse(readFileSync(baseFile, "utf8")) as HookTable;
const allMods = JSON.parse(readFileSync(refsFile, "utf8")) as { modId: string | null; verdict?: string; findings?: string[]; hooks: string[]; gameMethods: string[]; gameFields: string[]; shadows: string[]; peers?: string[]; extendable?: string[] }[];
// Mods blocked for reasons no hook list fixes (JVM internals, injection points or mixin kinds not live
// yet, access wideners making game classes extendable, mixin plugins, language adapters) add nothing
// to the client but size: the browser build has a memory ceiling (run 47061922410). Left out.
// LM_HARD_NATIVE_OK=1: native code and an unsupported injection point no longer leave a whole mod out.
// Native calls fail the Java way at run time now (docs/NATIVE.md: the mod's own fallback runs) and
// partial loading turns off only the parts at points we can't generate, so the rest of such a mod's
// hooks are worth building (Impact Frames, Dynamic FPS, CraftPresence, Spark... were left out entirely).
const HARD =
  process.env.LM_HARD_NATIVE_OK === "1"
    ? /^(unsupported (?!NATIVE_LOAD|NATIVE_METHOD|NATIVE_BRIDGE)\w+|catalog (MIXIN_KIND|LANGUAGE_ADAPTER)):/
    : // An injection point not generated yet (MixinExtras @Expression...) costs only that part:
      // partial loading turns it off, the mod's other hooks are built (Impact Frames, Iris' others).
      /^(unsupported \w+|catalog (MIXIN_KIND|LANGUAGE_ADAPTER)):/;
const skipFile = new URL("./build-skip.txt", import.meta.url);
// With LM_HARD_NATIVE_OK=1 (a fast-analysis link with more room), mods skipped only for their size
// ("memory ceiling" in the comment) are built too.
const buildSkip = new Set(
  existsSync(skipFile)
    ? readFileSync(skipFile, "utf8")
        .split("\n")
        .filter((l) => !(process.env.LM_HARD_NATIVE_OK === "1" && /memory ceiling/.test(l)))
        .map((l) => l.replace(/#.*/, "").trim())
        .filter(Boolean)
    : [],
);
// LM_DECL_EVERY_MOD=1 (the post-link weave's list, not the build's): every mod's hooks and members. The
// memory ceiling that leaves mods out is the link's; post-link weaving validates what it adds and skips
// targets that aren't in this version, and a mod the runtime loads only in part still gets its parts.
const every = process.env.LM_DECL_EVERY_MOD === "1";
const mods = every ? allMods : allMods.filter((m) => m.verdict !== "NOT_SUPPORTED" && !(m.findings ?? []).some((f) => HARD.test(f)) && !buildSkip.has(m.modId ?? ""));
const leftOutMods = allMods.filter((m) => !mods.includes(m)).map((m) => `${m.modId} (${buildSkip.has(m.modId ?? "") ? "tools/real/build-skip.txt" : [...new Set((m.findings ?? []).filter((f) => HARD.test(f)).map((f) => f.slice(0, f.indexOf(":"))))].join(", ") || m.verdict})`);

// Client-side game classes and the game's libraries (hookgen resolves those from the library jars,
// read only). Integrated-server classes stay out: that code runs in a worker built separately.
// (Resource packs, net/minecraft/server/packs, are shared: the client loads its own resources with them.)
const isClientGame = (owner: string) => ownerKind(owner) === "game" || ownerKind(owner) === "library" || owner.startsWith("net/minecraft/server/packs/");
let next = Math.max(-1, ...base.hooks.map((h) => h.id)) + 1;
const hooks: HookDecl[] = base.hooks.map((h) => ({ ...h }));
const have = new Map<string, HookDecl>(hooks.map((h) => [`${h.owner} ${h.method} ${h.at}${h.target ? ` ${h.target} ${h.ordinal ?? 0} ${h.ldc ?? ""} ${h.fieldOp ?? ""}` : ""}`, h] as const));
const classes: Record<string, string[]> = Object.fromEntries(Object.entries(base.classes).map(([k, v]) => [k, [...v]]));
// (net/minecraft/data is not only datagen: Cloth Config uses its registries at run time, run 47091400870.)
// Which mods use each bridge member ("owner member"), for the budget below.
const usedBy = new Map<string, Set<string>>();
let currentMod = "";
const baseMembers = new Set(Object.entries(classes).flatMap(([o, l]) => l.map((x) => `${o} ${x}`)));
const add = (owner: string, member: string) => {
  if (!isClientGame(owner)) return;
  const list = (classes[owner] ??= []);
  if (!list.includes(member)) list.push(member);
  const k = `${owner} ${member}`;
  if (currentMod) (usedBy.get(k) ?? usedBy.set(k, new Set()).get(k)!).add(currentMod);
};
const skipped: string[] = [];
const extendable = new Set<string>(base.extendable ?? []);
// Peers (game subclasses standing in for mod classes): client-side game types only; the build skips
// what it can't subclass and says why.
const peers = new Set<string>(base.peers ?? []);
// Only client-side types (screens, widgets, HUD, renderers, input) and a few shared interfaces the
// client uses: mod items, blocks, entities and network buffers need the server's registries anyway.
// Shared (client and server) types a client mod may extend: only reached through peers made from
// page exports, never from the integrated server. SimpleJsonResourceReloadListener: Paginated
// Advancements' frame-type loader (its constructor ran into the missing peer: entrypoint strike).
const SHARED_PEER_OK = new Set(["net/minecraft/world/inventory/MenuType", "net/minecraft/tags/TagBuilder", "net/minecraft/server/packs/AbstractPackResources", "net/minecraft/core/particles/SimpleParticleType", "com/mojang/serialization/MapCodec", "com/google/common/collect/ForwardingMap", "net/minecraft/network/codec/StreamCodec", "net/minecraft/server/packs/resources/SimplePreparableReloadListener", "it/unimi/dsi/fastutil/objects/Object2BooleanOpenHashMap", "net/minecraft/world/inventory/tooltip/TooltipComponent", "net/minecraft/util/StringRepresentable", "net/minecraft/server/packs/resources/SimpleJsonResourceReloadListener", "net/minecraft/server/packs/resources/PreparableReloadListener",
  // Content classes (first catalog step): mods' items and mob effects can be made (entrypoints run on);
  // the game's registries are frozen, so they stay unregistered (FABRIC_LIMITED / registry note).
  "net/minecraft/world/item/Item", "net/minecraft/world/effect/MobEffect",
  // Puzzles Lib's LazyHolder (Easy Anvils and the other Puzzles mods' registries, run 49045084209).
  "net/minecraft/core/Holder$Reference",
  // Not com/mojang/serialization/DynamicOps: with a DynamicOps peer in the build (runs 49221062639 and
  // lab/bisect-b/c/d) the join-world packet failed with a ClassCastException in every shard; bisect-a/f/g
  // without it loaded worlds. A mod's own DynamicOps stays a mod-side value.
  // FabricBlockEntityTypeBuilder.build(): the class library's factory as the game's BlockEntitySupplier.
  "net/minecraft/world/level/block/entity/BlockEntityType$BlockEntitySupplier",
  // Small interfaces mods hand the game for resource packs and reloads (CristelLib's RuntimePack: its
  // PackSource and PackResources, run 49045084209; reload listeners: 16 mods), and block entity tickers.
  "net/minecraft/server/packs/resources/ResourceManagerReloadListener", "net/minecraft/server/packs/resources/IoSupplier",
  "net/minecraft/server/packs/repository/RepositorySource", "net/minecraft/server/packs/PackResources",
  "net/minecraft/server/packs/PackResources$ResourceOutput", "net/minecraft/server/packs/repository/Pack$ResourcesSupplier",
  "net/minecraft/server/packs/repository/PackSource", "net/minecraft/world/level/block/entity/BlockEntityTicker"]);
// Gson (com/google/gson/): config libraries' TypeAdapters, serializers and exclusion strategies (MidnightLib).
// Brigadier: client commands' callbacks (Command, SuggestionProvider, custom ArgumentTypes...).
// Functional interfaces of the game's libraries (Guava, fastutil, DataFixerUpper) and text sinks:
// lambdas config screens hand to library code (Cloth Config's BooleanConsumer, codecs' Function4).
const LIB_FN = /^(com\/google\/common\/base\/(Predicate|Supplier|Function)|it\/unimi\/dsi\/fastutil\/\w+\/\w+(Consumer|Predicate|Function|Supplier|Comparator|Operator)|com\/mojang\/datafixers\/util\/Function\d+|net\/minecraft\/util\/FormattedCharSink)$/;
// Guava's reflect package calls Java reflection TeaVM lacks (Constructor.getGenericParameterTypes via
// TypeToken$2.toString): a peer of it failed the client link in run 49039088786. Never a peer.
const PEER_DENY = /^com\/google\/common\/reflect\//;
const peerOk = (key: string) => !key.split("&").some((t) => PEER_DENY.test(t)) && key.split("&").every((t) => t === "java/lang/Object" || t.startsWith("java/util/function/") || t === "java/lang/Runnable" || t === "java/util/Comparator" || t.startsWith("net/minecraft/client/") || t.startsWith("com/mojang/blaze3d/") || t.startsWith("com/mojang/brigadier/") || SHARED_PEER_OK.has(t) || LIB_FN.test(t) || t.startsWith("com/google/gson/"));

// LM_CORE_MODS (a file of Fabric mod ids): only these mods add hook points, bridge members and peers. The
// rest of mods.txt is tested live with what the build already has: the client link peaked at 12,995 of
// 13,312 MiB (run 47593024832), so the build can't grow; load-time weaving (docs/HANDOFF.md §0.9) is the way past.
const coreFile = process.env.LM_CORE_MODS;
const core = coreFile ? new Set(readFileSync(coreFile, "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))) : null;
const frozenOut: string[] = [];
// LM_PEERS_EVERY_MOD=1 (TASKS-90 #6): the peers of mods outside LM_CORE_MODS too (a mod class extending a
// client game class, KeyMapping, ToastManager...), the most used first, at most LM_PEERS_MAX (default 80).
// A peer is one generated subclass: far less link memory than the members a whole mod adds.
// On by default in the lab shape (LM_EXPORT_ALL=1, lab/eighty's lab.env); LM_PEERS_EVERY_MOD=0 turns it off.
const peersEvery = process.env.LM_PEERS_EVERY_MOD === "1" || (process.env.LM_PEERS_EVERY_MOD !== "0" && process.env.LM_EXPORT_ALL === "1");
const extraPeers = new Map<string, Set<string>>();
// LM_MEMBERS_EVERY_MOD=1: mods outside LM_CORE_MODS still add no hook points (compiled hooks are what ran
// the link out of memory; the rest are woven after the link), but their game members and shadows compete
// for the bridge budget with the core mods' (whole mods cheapest first). 88 mods got no member at all in
// run 49134420851; bridge members cost the link little (4,500 members peaked at 12,745 MiB, 5,873 at 12,721).
const membersEvery = process.env.LM_MEMBERS_EVERY_MOD === "1";
const addMembersOf = (m: (typeof mods)[number]) => {
  for (const ref of [...m.gameMethods, ...m.gameFields]) {
    const dot = ref.indexOf(".");
    const owner = ref.slice(0, dot);
    add(owner, ref.slice(dot + 1));
    if (ref.endsWith(`:L${owner};`)) add(owner, "<enumconstants>");
  }
  for (const s of m.shadows) {
    if (s.includes("<accessor")) continue;
    const at = s.indexOf(";.");
    if (s.startsWith("L") && at > 0) add(s.slice(1, at), s.slice(at + 2));
    else if (s.indexOf(".") > 0) add(s.slice(0, s.indexOf(".")), s.slice(s.indexOf(".") + 1));
  }
};
for (const m of mods) {
  currentMod = m.modId ?? "?";
  if (core && !core.has(currentMod)) {
    frozenOut.push(currentMod);
    if (peersEvery) for (const k of m.peers ?? []) if (peerOk(k)) (extraPeers.get(k) ?? extraPeers.set(k, new Set()).get(k)!).add(currentMod);
    if (membersEvery) addMembersOf(m);
    continue;
  }
  for (const h of m.hooks) {
    // "owner method[desc] @POSITION [target]"
    const match = /^(\S+) (\S+) @(\S+)(?: (.*))?$/.exec(h);
    if (!match) continue;
    const [, owner, method, posRaw, rest0 = ""] = match;
    let rest = rest0;
    // "@VAR:INVOKE Lt;m()V #0 type=I name=x": @ModifyVariable at a call/field/return (hooktable.ts VAR).
    const varAt = posRaw.startsWith("VAR:") ? (posRaw.slice(4) as NonNullable<HookDecl["varAt"]>) : undefined;
    const pos = varAt ? (varAt === "INVOKE_ASSIGN" ? "INVOKE" : varAt === "RETURN" || varAt === "TAIL" ? "VAR_RET" : varAt) : posRaw;
    const at =
      pos === "HEAD" || pos === "CTOR_HEAD" || pos === "TAIL" || pos === "RETURN" || pos === "METHOD" || pos === "ARG" || pos === "FIELD" || pos === "NEW" || pos === "STORE" || pos === "LOAD" || pos === "CONSTANT"
        ? pos
        : pos === "INVOKE" || pos === "INVOKE_STRING" || pos === "INVOKE_ASSIGN"
          ? "INVOKE"
          : pos === "VAR_RET"
            ? "VAR_RET"
            : null;
    // Flags and key=value parts after the target: "#ordinal", "op=180", "type=I index=3 name=x lord=0", "+locals".
    const words = rest.split(" ").filter(Boolean);
    const kv = (k: string) => words.find((w) => w.startsWith(`${k}=`))?.slice(k.length + 1);
    const wantsLocals = words.includes("+locals");
    // "!unique": lowered from a MixinExtras expression with context we don't match (src/mixinexpr.ts).
    const unique = words.includes("!unique");
    rest = rest.replace(/ ?!unique\b/, "");
    if (!isClientGame(owner)) {
      skipped.push(`${m.modId}: ${h} (not client-side Minecraft)`);
      continue;
    }
    if (!at) {
      skipped.push(`${m.modId}: ${h} (position not generated yet)`);
      continue;
    }
    const name = method;
    // Call sites: "INVOKE Lowner;name(desc)ret [#ordinal]" / "INVOKE_STRING Lowner;name(desc)ret ldc=text".
    let target: string | undefined, ordinal: number | undefined, ldc: string | undefined;
    let fieldOp: "get" | "put" | undefined;
    let local: HookDecl["local"], localOrdinal: number | undefined;
    if (at === "FIELD" || at === "NEW") {
      const t = words.find((w) => !w.startsWith("#") && !w.includes("=") && !w.startsWith("+") && !w.startsWith("!"));
      const ord = words.find((w) => w.startsWith("#"));
      if (!t) {
        skipped.push(`${m.modId}: ${h} (${at} without a target)`);
        continue;
      }
      // NEW's target may be the constructor's descriptor with the class as its return type:
      // "(Lnet/minecraft/core/BlockPos;Z)Lpkg/Thing;" is Lpkg/Thing;<init>(Lnet/minecraft/core/BlockPos;Z)V.
      const ctorDesc = at === "NEW" ? /^(\([^)]*\))L([^;]+);$/.exec(t) : null;
      target = ctorDesc ? `L${ctorDesc[2]};<init>${ctorDesc[1]}V` : at === "NEW" && !t.startsWith("L") ? `L${t.replace(/\./g, "/")};` : t;
      ordinal = ord ? Number(ord.slice(1)) : 0;
      const op = kv("op");
      if (op) fieldOp = op === "180" || op === "178" ? "get" : "put";
      if (at === "FIELD" && !/^L[^;]+;[^:]+:/.test(target)) {
        skipped.push(`${m.modId}: ${h} (field target without owner and type)`);
        continue;
      }
    }
    // "CONSTANT int=5 #0" (@ModifyConstant / @ModifyExpressionValue at CONSTANT): the constant and its occurrence.
    let constant: HookDecl["constant"];
    if (at === "CONSTANT") {
      const spec = words.find((w) => /^(int|float|double|long|string)=/.test(w));
      if (!spec) {
        skipped.push(`${m.modId}: ${h} (a constant without a value)`);
        continue;
      }
      const [k, v] = [spec.slice(0, spec.indexOf("=")), spec.slice(spec.indexOf("=") + 1)];
      constant = k === "string" ? { string: decodeURIComponent(v) } : k === "long" ? { long: v } : { [k]: Number(v) };
      const ord = words.find((w) => w.startsWith("#"));
      ordinal = ord ? Number(ord.slice(1)) : undefined;
    }
    if (at === "STORE" || at === "LOAD" || varAt) {
      const type = kv("type");
      if (!type) {
        skipped.push(`${m.modId}: ${h} (no variable type)`);
        continue;
      }
      const ord = words.find((w) => w.startsWith("#"));
      ordinal = ord ? Number(ord.slice(1)) : 0;
      local = { slot: kv("index") !== undefined ? Number(kv("index")) : -1, desc: type, ...(kv("name") ? { name: kv("name") } : {}) };
      if (kv("lord") !== undefined) localOrdinal = Number(kv("lord"));
    }
    if (at === "INVOKE") {
      const li = rest.indexOf(" ldc=");
      const head = (li >= 0 ? rest.slice(0, li) : rest).replace(/ \+locals\b/, "");
      if (li >= 0) ldc = rest.slice(li + 5).replace(/ \+locals$/, "");
      else if (rest.startsWith("ldc=")) ldc = rest.slice(4).replace(/ \+locals$/, "");
      const [t, ord] = head.split(" ");
      if (!t || !t.startsWith("L") || !t.includes(";") || !t.includes("(")) {
        skipped.push(`${m.modId}: ${h} (call target without owner and descriptor)`);
        continue;
      }
      target = t;
      ordinal = ord?.startsWith("#") ? Number(ord.slice(1)) : 0; // no ordinal: the first call site
      if (!isClientGame(t.slice(1, t.indexOf(";"))) && !t.startsWith("Ljava/") && !t.startsWith("Lcom/mojang/")) {
        skipped.push(`${m.modId}: ${h} (call to a non-Minecraft method)`);
        continue;
      }
    }
    // Overloads are separate hook points when the mod names the descriptor.
    const argType = at === "ARG" ? rest.replace(/ ?\+locals/, "").trim() : undefined;
    const key = `${owner} ${name} ${at}${varAt ? `:${varAt}` : ""}${constant ? ` ${JSON.stringify(constant)} ${ordinal ?? ""}` : ""}${target ? ` ${target} ${ordinal} ${ldc ?? ""} ${fieldOp ?? ""}` : ""}${argType ? ` ${argType}` : ""}${local ? ` ${JSON.stringify(local)} ${localOrdinal ?? ""} ${ordinal}` : ""}`;
    // Official locals at the site (see official-locals.ts): STORE/LOAD by name; captures line up by name.
    let officialLocal: OfficialLocal | null = null;
    if (officialDir && local && !varAt && (at === "STORE" || at === "LOAD")) {
      officialLocal = officialLocalName(officialDir, owner, name, at, local, localOrdinal, ordinal ?? 0);
      if (officialLocal) {
        local = { slot: -1, desc: local.desc, name: officialLocal.name };
        localOrdinal = undefined;
        officialNamed++;
      }
    }
    const prior = have.get(key);
    if (prior && unique) prior.unique = true;
    if (prior) {
      // Same site: one hook; it passes locals if any mod needs them.
      if (wantsLocals && (at === "INVOKE" || at === "FIELD" || at === "NEW")) {
        prior.locals = true;
        if (officialDir && !prior.officialLocals) {
          const ol = officialLocalsAt(officialDir, owner, name, { at, target, ordinal, fieldOp });
          if (ol) prior.officialLocals = ol;
        }
      }
      continue;
    }
    const d: HookDecl = { id: next++, owner, method: name, at: (varAt ? "VAR" : at) as HookDecl["at"] };
    if (varAt) d.varAt = varAt;
    if (unique) d.unique = true;
    have.set(key, d);
    if (target) {
      d.target = target;
      d.ordinal = ordinal;
      if (ldc !== undefined) d.ldc = ldc;
      if (fieldOp) d.fieldOp = fieldOp;
      d.cancellable = true;
    }
    // The official local a STORE/LOAD hook works on: mods select it by official slot or ordinal.
    if (officialLocal) d.officialLocals = [officialLocal];
    if (wantsLocals && (at === "INVOKE" || at === "FIELD" || at === "NEW")) {
      d.locals = true;
      const ol = officialDir ? officialLocalsAt(officialDir, owner, name, { at, target, ordinal, fieldOp }) : null;
      if (ol) d.officialLocals = ol;
    }
    if (local) {
      d.local = local;
      d.ordinal = ordinal;
      if (localOrdinal !== undefined) d.localOrdinal = localOrdinal;
    }
    if (argType) d.argType = argType;
    if (constant) {
      d.constant = constant;
      if (ordinal !== undefined) d.ordinal = ordinal;
    }
    if (at === "HEAD" || at === "RETURN") d.cancellable = true;
    if (at === "RETURN") d.modifyReturn = true;
    hooks.push(d);
  }
  // "owner.member": internal class names never contain ".", descriptors may contain "/".
  for (const ref of [...m.gameMethods, ...m.gameFields]) {
    const dot = ref.indexOf(".");
    const owner = ref.slice(0, dot);
    add(owner, ref.slice(dot + 1));
    // A constant of a game enum (a field of the class's own type): config libraries list all of them
    // (getDeclaringClass().getEnumConstants()), so the build bridges every constant, in order.
    if (ref.endsWith(`:L${owner};`)) add(owner, "<enumconstants>");
  }
  for (const e of m.extendable ?? []) {
    const owner = e.split(" ")[1];
    if (isClientGame(owner)) extendable.add(e);
  }
  for (const k of m.peers ?? []) {
    if (peerOk(k)) peers.add(k);
    else skipped.push(`${m.modId}: peer ${k} (not a client-side game type)`);
  }
  // "Lowner;.member": the mixin's @Shadow fields and methods (read and called through the bridge).
  for (const s of m.shadows) {
    if (s.includes("<accessor")) continue;
    const at = s.indexOf(";.");
    if (s.startsWith("L") && at > 0) add(s.slice(1, at), s.slice(at + 2));
    else if (s.indexOf(".") > 0) add(s.slice(0, s.indexOf(".")), s.slice(s.indexOf(".") + 1));
  }
}

// The fix map's build fixes (tools/real/build-must.py -> tools/real/build-must.txt; LM_BUILD_MUST=0 skips):
// members always in the bridge (outside the budget), peers of client classes.
const mustFile = process.env.LM_BUILD_MUST === "0" ? null : process.env.LM_BUILD_MUST || new URL("./build-must.txt", import.meta.url).pathname;
const mustMembers = new Set<string>();
const dropped: string[] = [];
if (mustFile && existsSync(mustFile)) {
  let nm = 0, np = 0;
  for (const line of readFileSync(mustFile, "utf8").split("\n")) {
    const [kind, a, b] = line.trim().split(" ");
    if (kind === "member" && a && b && isClientGame(a)) {
      const list = (classes[a] ??= []);
      if (!list.includes(b)) list.push(b);
      mustMembers.add(`${a} ${b}`);
      nm++;
    } else if (kind === "peer" && a && peerOk(a)) {
      peers.add(a);
      np++;
    } else if ((kind === "member" || kind === "peer") && a) {
      // Never reaches the build (not a client game/library owner, or not a peer it allows): said, so a
      // fix counted as done isn't silently missing (MarkerFactory and Holder$Reference, run 49045084209).
      dropped.push(`${kind} ${a}${b ? ` ${b}` : ""}`);
    }
  }
  console.log(`decl-from-refs: build-must: ${nm} member(s) always in, ${np} peer(s)`);
  if (dropped.length) console.log(`decl-from-refs: build-must: ${dropped.length} line(s) the build can't take (the class library or runtime must answer them): ${dropped.join("; ")}`);
}

// Budget (LM_BRIDGE_MAX, members over the base table): every bridge member is a function TeaVM links, and
// the link's memory is what runs out first. Over the budget, the members the most mods use stay; the rest
// are reported per mod (the runtime then says "uses parts of Minecraft this build doesn't include yet").
const budget = Number(process.env.LM_BRIDGE_MAX || 0);
// Members the last build's export-all already exported (post-link, from the functions TeaVM kept for the
// game itself: no link memory): not compiled again and not counted against the budget, so it goes to the
// members that need the link (tools/real/exported-members.txt, from the last run's bridge.json; 7,675 of
// the 24,991 members mods use in run 49134420851). LM_EXPORTED_MEMBERS=0 turns it off.
// On again (with LM_EXPORT_ALL=1): turning it off compiled ~400 more members and pulled in 3 peers
// (DispenseItemBehavior, FileRelation, EntityType$EntityFactory), and every world failed to load
// (runs 49221062639, 49354317157, lab/bisect-b..d). The 59 it lost in run 49198757832 are out of the list
// now (lab/bisect-f/g compiled them with worlds loading).
const exportedFile = process.env.LM_EXPORTED_MEMBERS === "0" ? null : process.env.LM_EXPORTED_MEMBERS || (process.env.LM_EXPORT_ALL === "1" ? new URL("./exported-members.txt", import.meta.url).pathname : null);
const exported = new Set<string>();
if (exportedFile && existsSync(exportedFile)) for (const l of readFileSync(exportedFile, "utf8").split("\n")) if (l && !l.startsWith("#")) exported.add(l.trim());
let freeExported = 0;
for (const k of [...usedBy.keys()]) {
  if (baseMembers.has(k) || mustMembers.has(k)) continue;
  const sp = k.indexOf(" ");
  const [o, x] = [k.slice(0, sp), k.slice(sp + 1)];
  if (!exported.has(`${o}.${x}`)) continue;
  classes[o] = (classes[o] ?? []).filter((y) => y !== x);
  if (!classes[o].length) delete classes[o];
  usedBy.delete(k);
  freeExported++;
}
if (exported.size) console.log(`decl-from-refs: ${freeExported} member(s) mods use come from export-all (exported last build): outside the budget, not compiled`);
const added = [...usedBy.keys()].filter((k) => !baseMembers.has(k));
if (budget > 0 && added.length > budget) {
  // Whole mods first, cheapest first: a mod only works fully with every member it uses, so the budget goes
  // to the mods it can complete (members shared with mods already in cost nothing more), then the rest by
  // how many mods use a member. Ranking by use alone spent it on mods that need hundreds of members and
  // still wouldn't work (TASKS-90 #3).
  const addedSet = new Set(added);
  const needs = new Map<string, Set<string>>();
  for (const k of added) for (const mod of usedBy.get(k)!) (needs.get(mod) ?? needs.set(mod, new Set()).get(mod)!).add(k);
  // Members many mods share go in first (Identifier.fromNamespaceAndPath, ChatFormatting...): leaving them
  // out to complete small mods broke 23 mods in run 48928168032. LM_BRIDGE_SHARED (default 3): used by
  // at least that many mods, at most half the budget.
  const shared = Number(process.env.LM_BRIDGE_SHARED || 3);
  const keep = new Set<string>(
    added
      .filter((k) => usedBy.get(k)!.size >= shared)
      .sort((a, b) => usedBy.get(b)!.size - usedBy.get(a)!.size || a.localeCompare(b))
      .slice(0, Math.floor(budget / 2)),
  );
  const open = new Set(needs.keys());
  for (;;) {
    let best: string | null = null;
    let cost = Infinity;
    for (const mod of open) {
      let c = 0;
      for (const k of needs.get(mod)!) if (!keep.has(k)) c++;
      if (c < cost || (c === cost && best !== null && mod < best)) [best, cost] = [mod, c];
    }
    if (best === null || keep.size + cost > budget) break;
    for (const k of needs.get(best)!) keep.add(k);
    open.delete(best);
  }
  const completed = needs.size - open.size;
  const rest = added.filter((k) => !keep.has(k) && addedSet.has(k)).sort((a, b) => usedBy.get(b)!.size - usedBy.get(a)!.size || a.localeCompare(b));
  const rank = [...[...keep].sort(), ...rest];
  console.log(`decl-from-refs: bridge budget ${budget}: ${completed} mod(s) get every member they use`);
  const drop = new Set(rank.slice(budget).filter((k) => !mustMembers.has(k)));
  const lost = new Map<string, number>();
  for (const k of drop) {
    const [o, x] = [k.slice(0, k.indexOf(" ")), k.slice(k.indexOf(" ") + 1)];
    classes[o] = classes[o].filter((y) => y !== x);
    if (!classes[o].length) delete classes[o];
    for (const mod of usedBy.get(k)!) lost.set(mod, (lost.get(mod) ?? 0) + 1);
  }
  console.log(`decl-from-refs: bridge budget ${budget}: kept the ${budget} members most mods use, left out ${drop.size}`);
  for (const [mod, n] of [...lost].sort((a, b) => b[1] - a[1])) console.log(`  over the bridge budget: ${mod} loses ${n} member(s)`);
}

if (extraPeers.size) {
  const max = Number(process.env.LM_PEERS_MAX || 80);
  const fresh = [...extraPeers].filter(([k]) => !peers.has(k)).sort((a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]));
  for (const [k] of fresh.slice(0, max)) peers.add(k);
  console.log(`decl-from-refs: ${Math.min(max, fresh.length)} peer(s) for mods outside LM_CORE_MODS (of ${fresh.length}; LM_PEERS_MAX ${max})`);
}
const out: HookTable = { ...base, hooks, classes, ...(peers.size ? { peers: [...peers].sort() } : {}), ...(extendable.size ? { extendable: [...extendable].sort() } : {}) };
writeFileSync(outFile, JSON.stringify(out, null, 2) + "\n");
if (officialDir) console.log(`decl-from-refs: official locals: ${hooks.filter((h) => h.officialLocals).length} capture sites lined up, ${officialNamed} STORE/LOAD locals named`);
console.log(`decl-from-refs: ${mods.length} mods -> ${hooks.length - base.hooks.length} new hook points, ${Object.values(classes).reduce((n, l) => n + l.length, 0)} bridge entries in ${Object.keys(classes).length} classes, ${peers.size} peers`);
for (const m of leftOutMods) console.log(`  mod left out of the build: ${m}`);
if (frozenOut.length) console.log(`decl-from-refs: ${frozenOut.length} mods outside LM_CORE_MODS (no hook points of their own${membersEvery ? "; their members compete for the budget, LM_MEMBERS_EVERY_MOD=1" : ", no members"}): ${frozenOut.join(", ")}`);
for (const s of skipped) console.log(`  left out: ${s}`);
