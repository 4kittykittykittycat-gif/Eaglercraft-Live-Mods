/**
 * Verdict engine: static scan of a jar -> one verdict + reasons. Never executes jar code.
 * Rules are documented in specs/scan-rules.md; keep the two in sync (each rule id appears in both).
 */
import { ownerKind, denied } from "./owners.ts";
import { utilProvides } from "./runtime/jutil.ts";
import { guavaFilesProvides } from "./runtime/vfs.ts";
import { fabricMemberLimit, fabricMemberSupported, isFabricApiModule, isRenderStateData } from "./runtime/fabric.ts";
import { FormatError } from "./errors.ts";
import { type ClassFile } from "./classfile.ts";
import { clientMixins, mixinClassEntry, openJar, DEFAULT_JAR_LIMITS, type Jar, type JarLimits } from "./jar.ts";
import { censusRecords, readMixin, type CensusRecord, type InjectorKind, type MixinClass } from "./mixin.ts";
import { satisfies } from "./version.ts";
import { sha256Hex } from "./sha256.ts";
import { atsOf, matchHooks, hookPositionFor, type HookDecl } from "./runtime/hooktable.ts";

export type Verdict = "WORKS" | "WORKS_WITH_LIMITS" | "NEEDS_CATALOG_BUILD" | "NOT_SUPPORTED";
export type Severity = "info" | "limit" | "catalog" | "unsupported";

const RANK: Record<Severity, number> = { info: 0, limit: 1, catalog: 2, unsupported: 3 };
const VERDICT_OF: Record<Severity, Verdict> = {
  info: "WORKS",
  limit: "WORKS_WITH_LIMITS",
  catalog: "NEEDS_CATALOG_BUILD",
  unsupported: "NOT_SUPPORTED",
};

export interface Finding {
  rule: string;
  severity: Severity;
  message: string;
  where?: { jar?: string; entry?: string; cls?: string; member?: string };
  alternative?: string;
}

/** What the live engine can do right now. Verdicts change as this grows; it is part of the cache key via engineVersion. */
export interface EngineCaps {
  engineVersion: string;
  injectors: ReadonlySet<InjectorKind>;
  /** @At values allowed for "inject". */
  injectPoints: ReadonlySet<string>;
  /** @At values allowed for other kinds (absent = any). */
  kindPoints?: Readonly<Partial<Record<InjectorKind, ReadonlySet<string>>>>;
  accessWideners: boolean;
  addedFields: boolean;
  addedMethods: boolean;
  addedInterfaces: boolean;
  mixinPlugins: boolean;
  languageAdapters: ReadonlySet<string>;
  /** invokedynamic bootstrap classes the engine implements. */
  bootstraps: ReadonlySet<string>;
}

/** Stage 1 of the mixin roadmap. */
export const CAPS_STAGE1: EngineCaps = {
  engineVersion: "0.2.0-stage1",
  injectors: new Set<InjectorKind>(["inject", "modifyReturnValue", "accessor", "invoker"]),
  injectPoints: new Set(["HEAD", "RETURN", "TAIL"]),
  accessWideners: true, // C2: mod code reaches game members through the bridge, so access levels don't apply
  addedFields: true, // side tables keyed by game object
  addedMethods: true,
  addedInterfaces: true, // "duck" interfaces: instanceof/casts/calls on game objects resolve to mixin methods
  mixinPlugins: false,
  languageAdapters: new Set(["default"]),
  bootstraps: new Set(["java/lang/invoke/LambdaMetafactory", "java/lang/invoke/StringConcatFactory", "java/lang/runtime/ObjectMethods", "java/lang/runtime/SwitchBootstraps"]),
};

/** Call sites: method calls, field reads/writes, object creation. */
const SITES = new Set(["INVOKE", "INVOKE_ASSIGN", "FIELD", "NEW"]);

/**
 * What the live engine (C2) can do now: every injector that maps to a hook position
 * (HEAD/RETURN/TAIL, call sites, constants, HEAD arguments, whole methods).
 */
export const CAPS_LIVE: EngineCaps = {
  ...CAPS_STAGE1,
  engineVersion: "0.4.1-beta",
  injectors: new Set<InjectorKind>([
    "inject",
    "modifyReturnValue",
    "accessor",
    "invoker",
    "redirect",
    "wrapOperation",
    "modifyArg",
    "modifyArgs",
    "modifyExpressionValue",
    "wrapWithCondition",
    "modifyReceiver",
    "modifyConstant",
    "modifyVariable",
    "wrapMethod",
    "overwrite",
  ]),
  // LOAD/STORE: a local read or written in a MixinExtras expression (mixinexpr.ts; Mixin itself only uses them for @ModifyVariable).
  injectPoints: new Set(["HEAD", "CTOR_HEAD", "RETURN", "TAIL", "INVOKE", "INVOKE_STRING", "INVOKE_ASSIGN", "FIELD", "NEW", "CONSTANT", "LOAD", "STORE"]),
  kindPoints: {
    modifyReturnValue: new Set(["RETURN", "TAIL"]),
    redirect: SITES,
    wrapOperation: SITES,
    modifyArg: new Set(["INVOKE", "INVOKE_ASSIGN", "NEW"]),
    modifyArgs: new Set(["INVOKE", "INVOKE_ASSIGN", "NEW"]),
    modifyExpressionValue: new Set([...SITES, "CONSTANT", "LOAD"]),
    wrapWithCondition: SITES,
    modifyReceiver: new Set(["INVOKE", "INVOKE_ASSIGN", "FIELD"]),
    modifyVariable: new Set(["HEAD", "STORE", "LOAD", "INVOKE", "INVOKE_ASSIGN", "FIELD", "RETURN", "TAIL"]),
  },
  languageAdapters: new Set(["default", "kotlin"]), // kotlin: objects, classes and top-level functions (fabric-language-kotlin's rules)
  mixinPlugins: true, // run as mod code: onLoad, getMixins, shouldApplyMixin (pre/postApply's ASM trees don't exist)
};

/** Optional: what exists in the base build (from the name map or hook table). Without it, target checks are skipped. */
export interface BaseIndex {
  baseBuildId: string;
  /** internal class name -> set of "name+desc" for methods and "name:desc" for fields */
  classes: ReadonlyMap<string, ReadonlySet<string>>;
  /** Game classes/interfaces mod classes can extend or implement live (the client's peers). */
  peers?: ReadonlySet<string>;
  /** Access-widener "extendable" entries the build applied ("class owner" / "method owner name desc"). */
  extendable?: ReadonlySet<string>;
}

/** "extendable class a/B" / "transitive-extendable method a/B name (I)V" -> "class a/B" / "method a/B name (I)V". */
export function extendableKey(line: string): string | null {
  const m = /^(?:transitive-)?extendable\s+(class|method)\s+(.+)$/.exec(line.trim());
  return m ? `${m[1]} ${m[2].trim().split(/\s+/).join(" ")}` : null;
}

export interface ScanEnv {
  minecraftVersion: string;
  /** Mod ids the runtime provides (e.g. minecraft, fabricloader, java, fabric-api modules, catalog mods) -> version. */
  providedMods: ReadonlyMap<string, string>;
  caps: EngineCaps;
  base?: BaseIndex;
  /** Hooks compiled into the base build (C2). When given, injectors without a matching hook -> NO_HOOK. */
  hooks?: readonly HookDecl[];
  limits?: JarLimits;
  /** Classes of other mods loaded live (a library mod's API): calls to them are fine. */
  providedClasses?: ReadonlySet<string>;
  /**
   * Partial loading (the runtime's default): gaps that only cost a feature (a change with no hook, a
   * target class or method not in the build, calls to game members the build doesn't expose) are
   * limits, not refusals: the mod runs without those parts.
   */
  partial?: boolean;
}

export interface VerdictReport {
  schema: 1;
  engineVersion: string;
  baseBuildId: string | null;
  jar: { fileName: string; sha256: string; bytes: number };
  mod: { id: string; version: string; name?: string; environment: string; loader: string; provides?: string[] } | null;
  verdict: Verdict;
  /** One line for the UI: the top reason. */
  summary: string;
  findings: Finding[];
  mixins: { configs: number; classes: number; byKind: Record<string, number> };
  census: CensusRecord[];
  /** Exact symbols we could not provide, for "request a port" reports. */
  missingSymbols: string[];
  timingMs: number;
}

/** Entry point: bytes in, report out. Malformed or hostile jars become NOT_SUPPORTED, never exceptions. */
export async function scanBytes(bytes: Uint8Array, fileName: string, env: ScanEnv): Promise<VerdictReport> {
  const t0 = performance.now();
  const sha256 = await sha256Hex(bytes);
  const ctx = new Ctx();
  ctx.partial = env.partial === true;
  let jar: Jar | null = null;
  try {
    jar = await openJar(bytes, fileName, env.limits ?? DEFAULT_JAR_LIMITS);
    // Every mod in the jar's tree (the outer one and all jar-in-jar mods) is installed with it, as on
    // Fabric: a nested module's dependency on a sibling module is met (Cardinal Components' entity
    // module needs cardinal-components-base from the same jar; rejected in run 49045084209).
    const tree = new Map<string, string>();
    const walk = (j: Jar) => {
      if (j.mod) for (const id of [j.mod.id, ...(j.mod.provides ?? [])]) if (!tree.has(id)) tree.set(id, j.mod.version);
      for (const n of j.nested) walk(n);
    };
    walk(jar);
    const providedMods = new Map(env.providedMods);
    for (const [id, v] of tree) if (!providedMods.has(id)) providedMods.set(id, v);
    await scanJar(jar, { ...env, providedMods }, ctx);
  } catch (err) {
    if (!(err instanceof FormatError)) throw err; // a bug in the scanner, not a bad jar: surface it
    ctx.add({
      rule: "JAR_REJECTED",
      severity: "unsupported",
      message: `jar could not be read safely: ${err.message}`,
      where: { jar: fileName },
    });
  }
  const findings = ctx.sorted();
  const worst = findings.reduce<Severity>((w, f) => (RANK[f.severity] > RANK[w] ? f.severity : w), "info");
  const top = findings.find((f) => f.severity === worst && worst !== "info");
  return {
    schema: 1,
    engineVersion: env.caps.engineVersion,
    baseBuildId: env.base?.baseBuildId ?? null,
    jar: { fileName, sha256, bytes: bytes.length },
    mod: jar?.mod
      ? (() => {
          // Mods nested in the jar (jar-in-jar) load with it, as on Fabric: they count as provided for
          // other mods (Comforts needs cardinal-components-base from Cardinal Components' jar).
          const nestedIds: string[] = [];
          const walk = (j: Jar) => {
            for (const n of j.nested) {
              if (n.mod && !bundledFabricApi(n, env)) for (const id of [n.mod.id, ...(n.mod.provides ?? [])]) if (id !== jar!.mod!.id && !nestedIds.includes(id)) nestedIds.push(id);
              walk(n);
            }
          };
          walk(jar);
          const provides = [...(jar.mod.provides ?? []), ...nestedIds.filter((id) => !(jar!.mod!.provides ?? []).includes(id))];
          return { id: jar.mod.id, version: jar.mod.version, name: jar.mod.name, environment: jar.mod.environment, loader: jar.loader, ...(provides.length ? { provides } : {}) };
        })()
      : null,
    verdict: VERDICT_OF[worst],
    summary: top ? top.message : "No problems found by static scan.",
    findings,
    mixins: { configs: ctx.mixinConfigs, classes: ctx.mixinClasses, byKind: ctx.byKind },
    census: ctx.census,
    missingSymbols: [...ctx.missing].sort(),
    timingMs: Math.round(performance.now() - t0),
  };
}

class Ctx {
  /** Partial loading (ScanEnv.partial). */
  partial = false;
  findings: Finding[] = [];
  census: CensusRecord[] = [];
  missing = new Set<string>();
  byKind: Record<string, number> = {};
  mixinConfigs = 0;
  mixinClasses = 0;
  private seen = new Set<string>();

  /** Dedupe identical rule+class pairs so one bad class doesn't produce 500 rows. */
  add(f: Finding): void {
    const key = `${f.rule}|${f.where?.jar}|${f.where?.cls}|${f.message}`;
    if (this.seen.has(key)) return;
    this.seen.add(key);
    this.findings.push(f);
  }
  sorted(): Finding[] {
    return [...this.findings].sort((a, b) => RANK[b.severity] - RANK[a.severity] || a.rule.localeCompare(b.rule));
  }
}

// ---------------------------------------------------------------------------------------------

async function scanJar(jar: Jar, env: ScanEnv, ctx: Ctx): Promise<void> {
  const J = jar.fileName;

  // --- metadata rules
  if (jar.loader !== "fabric") {
    const alt = jar.loader === "unknown" ? "Use a Fabric build of this mod." : `This is a ${jar.loader} mod. Look for a Fabric build.`;
    ctx.add({ rule: "NOT_FABRIC", severity: "unsupported", message: `not a Fabric mod (${jar.loader})`, where: { jar: J }, alternative: alt });
    return;
  }
  const mod = jar.mod!;
  if (mod.environment === "server") {
    ctx.add({ rule: "SERVER_ONLY", severity: "unsupported", message: "server-only mod: nothing runs in the client", where: { jar: J } });
  }

  const nestedIds = new Map<string, string>();
  for (const n of jar.nested) if (n.mod) for (const nid of [n.mod.id, ...(n.mod.provides ?? [])]) nestedIds.set(nid, n.mod.version);

  for (const [dep, preds] of Object.entries(mod.depends)) {
    if (dep === "minecraft") {
      const ok = satisfies(env.minecraftVersion, preds);
      if (ok === false) {
        ctx.add({
          rule: "MC_VERSION",
          severity: "unsupported",
          message: `needs Minecraft ${preds.join(" or ")}, this client is ${env.minecraftVersion}`,
          where: { jar: J },
          alternative: `Download the ${env.minecraftVersion} version of this mod.`,
        });
      } else if (ok === null) {
        ctx.add({ rule: "MC_VERSION_UNKNOWN", severity: "info", message: `could not evaluate minecraft "${preds.join(" | ")}"`, where: { jar: J } });
      }
      continue;
    }
    // A Fabric API module (its version is the module's own, not Fabric API's: not compared).
    if (env.providedMods.has("fabric-api") && !env.providedMods.has(dep) && !nestedIds.has(dep) && isFabricApiModule(dep)) continue;
    const have = env.providedMods.get(dep) ?? nestedIds.get(dep);
    if (have === undefined) {
      ctx.add({
        rule: "MISSING_DEPENDENCY",
        severity: "catalog",
        message: `requires mod "${dep}" which this client does not provide`,
        where: { jar: J },
        alternative: `Install "${dep}" too, or request it for the catalog.`,
      });
    } else if (satisfies(have, preds) === false && dep !== "java") {
      ctx.add({ rule: "DEPENDENCY_VERSION", severity: "limit", message: `wants ${dep} ${preds.join(" or ")}, have ${have}`, where: { jar: J } });
    }
  }

  for (const [key, list] of Object.entries(mod.entrypoints)) {
    for (const ep of list) {
      if (!env.caps.languageAdapters.has(ep.adapter)) {
        ctx.add({ rule: "LANGUAGE_ADAPTER", severity: "catalog", message: `entrypoint "${key}" uses the ${ep.adapter} language adapter`, where: { jar: J } });
      }
    }
  }

  if (mod.accessWidener) {
    if (!env.caps.accessWideners) {
      ctx.add({ rule: "ACCESS_WIDENER", severity: "catalog", message: "uses an access widener (not supported by the live engine yet)", where: { jar: J, entry: mod.accessWidener } });
    } else if (jar.zip.has(mod.accessWidener)) {
      const lines = (await jar.zip.readText(mod.accessWidener)).split("\n").map((l) => l.replace(/#.*/, "").trim()).filter(Boolean);
      const extendable = lines.map(extendableKey).filter((k): k is string => !!k);
      if (extendable.length) {
        // Subclassing game classes goes through the client's peers (GAME_SUBCLASS says which fail);
        // the build makes these final classes/methods extendable for the mods it was made for.
        const missing = extendable.filter((k) => !env.base?.extendable?.has(k));
        if (missing.length)
          ctx.add({ rule: "ACCESS_WIDENER_EXTENDABLE", severity: "limit", message: `access widener makes ${extendable.length} game class(es)/method(s) extendable; ${missing.length} aren't extendable in this build (e.g. ${missing[0]}), so subclasses relying on those fail`, where: { jar: J, entry: mod.accessWidener } });
        else ctx.add({ rule: "ACCESS_WIDENER_EXTENDABLE", severity: "info", message: `access widener's ${extendable.length} extendable entries are applied in this build`, where: { jar: J, entry: mod.accessWidener } });
      } else {
        ctx.add({ rule: "ACCESS_WIDENER", severity: "info", message: `access widener with ${lines.length - 1} entries: members are reached through the bridge`, where: { jar: J, entry: mod.accessWidener } });
      }
    }
  }

  for (const p of jar.problems) {
    ctx.add({ rule: "JAR_PROBLEM", severity: "limit", message: `${p.entry}: ${p.code}: ${p.message}`, where: { jar: J, entry: p.entry } });
  }

  // --- resources the live runtime doesn't load yet
  const iconish = (r: string) => /(^|\/)(icon|logo)[^/]*\.png$/i.test(r) || r === "pack.png";
  const assets = jar.resources.filter((r) => r.startsWith("assets/") && !iconish(r));
  const data = jar.resources.filter((r) => r.startsWith("data/"));
  // Assets load through the mods' resource pack (ModResources.java; textures, models, sounds,
  // translations); data packs don't (the integrated server runs in its worker).
  if (assets.length) ctx.add({ rule: "RESOURCES", severity: "info", message: `${assets.length} asset file(s) (textures, models, sounds, translations) load through the mods' resource pack`, where: { jar: J } });
  if (data.length) ctx.add({ rule: "RESOURCES", severity: "limit", message: `${data.length} data file(s) (recipes, tags, worldgen, loot) won't load: data packs run with the integrated server`, where: { jar: J } });
  for (const r of jar.resources) {
    if (/\.(dll|so|dylib|jnilib)$/i.test(r)) {
      ctx.add({ rule: "NATIVE_RESOURCE", severity: "limit", message: `bundles a native library (${r})`, where: { jar: J, entry: r } });
    }
    if (r.startsWith("META-INF/services/")) {
      ctx.add({ rule: "SERVICE_FILE", severity: "info", message: `declares a Java service (${r.slice(18)}) for ServiceLoader`, where: { jar: J, entry: r } });
    }
  }

  // --- mixins
  const mixinEntries = new Set<string>();
  const pluginClasses = new Map<string, string>(); // plugin class -> its mixin config
  for (const cfg of jar.mixinConfigs) {
    ctx.mixinConfigs++;
    if (cfg.plugin && !env.caps.mixinPlugins) {
      ctx.add({ rule: "MIXIN_PLUGIN", severity: "catalog", message: `mixin config ${cfg.file} runs a config plugin (${cfg.plugin})`, where: { jar: J, entry: cfg.file } });
    } else if (cfg.plugin) pluginClasses.set(cfg.plugin.replace(/\./g, "/"), cfg.file);
    for (const simple of clientMixins(cfg)) mixinEntries.add(mixinClassEntry(cfg, simple));
  }

  // --- classes
  const ownClasses = new Set<string>();
  const collect = (j: Jar) => {
    for (const e of j.classEntries) ownClasses.add(e.slice(0, -6));
    j.nested.filter((n) => !bundledFabricApi(n, env)).forEach(collect);
  };
  collect(jar);
  const hostMissing = new Map<string, number>();
  const gameSubclasses = new Map<string, string>(); // mod class -> game superclass
  for (const entry of jar.classEntries) {
    let cf: ClassFile;
    try {
      cf = await jar.loadClass(entry);
    } catch (err) {
      if (!(err instanceof FormatError)) throw err;
      ctx.add({ rule: "CLASS_UNREADABLE", severity: "unsupported", message: `${entry}: ${err.message}`, where: { jar: J, entry } });
      continue;
    }
    // Mod classes extending game classes (custom screens, widgets, entities) can't be created live;
    // their super(...) calls are this rule's business, not a missing bridge member.
    const sup = cf.superName ?? "";
    const isMixinClass = mixinEntries.has(entry);
    if (!isMixinClass && sup && !ownClasses.has(sup) && ["game", "server", "library"].includes(ownerKind(sup))) gameSubclasses.set(cf.name, sup);
    checkApis(cf, J, ctx, env.caps, ownClasses);
    if (pluginClasses.has(cf.name)) {
      // preApply/postApply edit ASM class trees; with a real body they can't run here.
      const asm = cf.methods.filter((m) => (m.name === "preApply" || m.name === "postApply") && m.code && m.code.length > 1);
      if (asm.length) ctx.add({ rule: "MIXIN_PLUGIN", severity: "limit", message: `mixin config plugin ${cf.name.replace(/\//g, ".")} edits classes directly in ${asm.map((m) => m.name).join("/")}; that part is skipped (its choice of mixins still runs)`, where: { jar: J, cls: cf.name } });
    }
    // A mixin class's superclass constructor is never called (mixins aren't instantiated).
    if (env.base) checkHostSymbols(cf, ownClasses, env.base, ctx, hostMissing, env.providedClasses, gameSubclasses.get(cf.name) ?? (isMixinClass && sup ? sup : undefined));
    if (mixinEntries.has(entry)) {
      const mx = readMixin(cf);
      if (!mx) {
        ctx.add({ rule: "MIXIN_NOT_ANNOTATED", severity: "limit", message: `${cf.name} is listed as a mixin but has no @Mixin`, where: { jar: J, cls: cf.name } });
        continue;
      }
      ctx.mixinClasses++;
      checkMixin(mx, mod.id, J, env, ctx);
    }
  }
  if (gameSubclasses.size) {
    // The client's peers (game subclasses compiled in) stand in for mod classes extending those.
    const supers = [...new Set(gameSubclasses.values())];
    const uncovered = env.base?.peers ? supers.filter((x) => !env.base!.peers!.has(x)) : supers;
    if (uncovered.length)
      ctx.add({
        rule: "GAME_SUBCLASS",
        severity: "limit",
        message: `${[...gameSubclasses.values()].filter((x) => uncovered.includes(x)).length} class(es) extend game classes this client can't subclass live (e.g. ${uncovered.slice(0, 3).map((x) => x.replace(/\//g, ".")).join(", ")}); the features using them won't work`,
        where: { jar: J },
      });
    else
      ctx.add({ rule: "GAME_SUBCLASS", severity: "info", message: `${gameSubclasses.size} class(es) extend game classes (${supers.slice(0, 3).map((x) => x.replace(/\//g, ".")).join(", ")}); the client has live subclasses for all of them`, where: { jar: J } });
  }
  if (hostMissing.size) {
    const byKind = (k: (o: string) => boolean) => [...hostMissing.entries()].filter(([o]) => k(o)).sort((a, b) => b[1] - a[1]);
    const top = (xs: [string, number][]) => xs.slice(0, 3).map(([o]) => o.replace(/\//g, ".")).join(", ");
    const gameLib = byKind((o) => ownerKind(o) === "game" || ownerKind(o) === "library");
    const server = byKind((o) => ownerKind(o) === "server");
    const other = byKind((o) => ownerKind(o) === "other");
    if (gameLib.length)
      ctx.add({
        rule: "HOST_SYMBOL_MISSING",
        severity: env.partial ? "limit" : "catalog",
        message: `calls ${gameLib.length} game or library class(es) this build doesn't expose (e.g. ${top(gameLib)})${env.partial ? "; the parts that use them switch off when reached" : ""}`,
        where: { jar: J },
        alternative: "Request this mod: the missing members are listed in the report.",
      });
    if (server.length)
      ctx.add({ rule: "SERVER_SIDE_CODE", severity: "limit", message: `has integrated-server code (e.g. ${top(server)}); the server runs separately here, so that part doesn't run`, where: { jar: J } });
    if (other.length)
      ctx.add({
        rule: "OTHER_MOD_CLASSES",
        severity: "limit",
        message: `calls classes of other mods or libraries that aren't loaded (e.g. ${top(other)}); optional integrations stay off, required ones fail until that mod is added`,
        where: { jar: J },
      });
  }
  for (const e of mixinEntries) {
    if (!jar.zip.has(e)) ctx.add({ rule: "MIXIN_CLASS_MISSING", severity: "limit", message: `mixin class ${e} listed but not in jar`, where: { jar: J, entry: e } });
  }

  for (const n of jar.nested) if (!bundledFabricApi(n, env)) await scanJar(n, env, ctx);
}

/**
 * A Fabric API module a mod bundles (jar-in-jar: Mod Menu ships fabric-api-base, fabric-screen-api-v1...):
 * when the client provides Fabric API, that copy isn't used (Fabric Loader also keeps one copy of a
 * module), so its classes and mixins aren't the mod's.
 */
export function bundledFabricApi(j: Jar, env: { providedMods: ReadonlyMap<string, string> }): boolean {
  return !!j.mod && env.providedMods.has("fabric-api") && (j.mod.id === "fabric-api" || isFabricApiModule(j.mod.id));
}

// ---------------------------------------------------------------------------------------------

function checkMixin(mx: MixinClass, modId: string, J: string, env: ScanEnv, ctx: Ctx): void {
  const caps = env.caps;
  const where = { jar: J, cls: mx.className };
  ctx.census.push(...censusRecords(modId, mx));

  for (const t of mx.targets) {
    const isGame = t.startsWith("net/minecraft/") || t.startsWith("com/mojang/");
    if (!isGame) {
      ctx.add({ rule: "MIXIN_FOREIGN_TARGET", severity: "limit", message: `mixes into ${t}, which is not Minecraft (another mod or library)`, where });
      continue;
    }
    if (env.base && !env.base.classes.has(t) && t.startsWith("net/minecraft/server/")) {
      ctx.add({ rule: "SERVER_SIDE_CODE", severity: "limit", message: `mixes into integrated-server class ${t}; the server runs separately here, so that part doesn't run`, where });
      continue;
    }
    if (env.base && !env.base.classes.has(t)) {
      ctx.add({
        rule: "MIXIN_TARGET_MISSING",
        severity: mx.pseudo ? "info" : env.partial ? "limit" : "catalog",
        message: `target class ${t} is not in the base build${env.partial && !mx.pseudo ? " (that part stays off)" : ""}`,
        where,
      });
      ctx.missing.add(t);
    }
  }

  for (const inj of mx.injectors) {
    ctx.byKind[inj.kind] = (ctx.byKind[inj.kind] ?? 0) + 1;
    const member = `${inj.handler.name}${inj.handler.desc}`;
    if (!caps.injectors.has(inj.kind)) {
      ctx.add({ rule: "MIXIN_KIND", severity: env.partial ? "limit" : "catalog", message: `uses @${inj.annotation}, not supported live yet${env.partial ? " (that part stays off)" : ""}`, where: { ...where, member } });
      continue;
    }
    const allowed = inj.kind === "inject" ? caps.injectPoints : caps.kindPoints?.[inj.kind];
    let pointOk = true;
    if (allowed) {
      for (const at of inj.at) {
        if (!allowed.has(at.value)) {
          pointOk = false;
          ctx.add({ rule: "INJECT_POINT", severity: env.partial ? "limit" : "catalog", message: `@${inj.annotation} at ${at.value} is not supported live yet${env.partial ? " (that part stays off)" : ""}`, where: { ...where, member } });
        }
      }
    }
    if (env.hooks && pointOk && inj.kind !== "accessor" && inj.kind !== "invoker") {
      for (const t of mx.targets) {
        // Mixins into other mods are MIXIN_FOREIGN_TARGET (a limit): no game hook to look for.
        if (!(t.startsWith("net/minecraft/") || t.startsWith("com/mojang/"))) continue;
        for (const sel of inj.methods) {
          for (const at of atsOf(inj)) {
            if (!hookPositionFor(inj.kind, at)) continue;
            if (matchHooks(env.hooks, t, sel, inj, at).length === 0) {
              const pos = at ? `${at.value}${at.target ? ` ${at.target.raw}` : ""}` : inj.kind === "modifyConstant" ? "CONSTANT" : "METHOD";
              // Mixins into the integrated server's classes: that code runs in a worker here (a limit).
              if (t.startsWith("net/minecraft/server/")) ctx.add({ rule: "SERVER_SIDE_CODE", severity: "limit", message: `mixes into integrated-server code (${t}.${sel.raw}); the server runs separately here, so that part doesn't run`, where: { ...where, member } });
              else ctx.add({ rule: "NO_HOOK", severity: env.partial ? "limit" : "catalog", message: `no hook for ${t}.${sel.raw} at ${pos} in this build${env.partial ? " (that part stays off)" : ""}`, where: { ...where, member } });
              ctx.missing.add(`hook:${t}.${sel.raw}@${pos}`);
            }
          }
        }
      }
    }
    for (const n of inj.notes) ctx.add({ rule: "MIXIN_FEATURE", severity: "limit", message: `@${inj.annotation} ${n}`, where: { ...where, member } });
    for (const sel of inj.methods) {
      if (sel.wildcard) ctx.add({ rule: "MIXIN_WILDCARD", severity: "info", message: `wildcard target "${sel.raw}"`, where: { ...where, member } });
      if (!env.base || sel.wildcard || !sel.desc) continue;
      for (const t of mx.targets) {
        const members = env.base.classes.get(t);
        const key = inj.kind === "accessor" ? null : `${sel.name}${sel.desc}`;
        // A hooked method exists in the build even when it isn't bridged.
        const hooked = key && env.hooks?.some((h) => h.owner === t && h.method === key);
        if (members && key && !members.has(key) && !hooked) {
          ctx.add({ rule: "MIXIN_METHOD_MISSING", severity: env.partial ? "limit" : "catalog", message: `target method ${t}.${key} is not in the base build${env.partial ? " (that part stays off)" : ""}`, where: { ...where, member } });
          ctx.missing.add(`${t}.${key}`);
        }
      }
    }
  }

  if (mx.addedFields.length && !caps.addedFields) {
    ctx.add({ rule: "MIXIN_ADDS_FIELDS", severity: "catalog", message: `adds ${mx.addedFields.length} field(s) to the target`, where });
  }
  if (mx.addedMethods.length && !caps.addedMethods) {
    ctx.add({ rule: "MIXIN_ADDS_METHODS", severity: "catalog", message: `adds ${mx.addedMethods.length} method(s) to the target`, where });
  }
  if (mx.addedInterfaces.length && !mx.isInterface && !caps.addedInterfaces) {
    ctx.add({ rule: "MIXIN_ADDS_INTERFACES", severity: "catalog", message: `makes the target implement ${mx.addedInterfaces.join(", ")}`, where });
  }
  if (mx.unknownAnnotations.length) {
    ctx.add({ rule: "MIXIN_UNKNOWN_ANNOTATION", severity: "limit", message: `unrecognized mixin annotations: ${[...new Set(mx.unknownAnnotations)].join(", ")}`, where });
  }
}

// ---------------------------------------------------------------------------------------------
// API usage rules. Matched against the constant pool, so they catch every reference in the class.

interface ApiRule {
  rule: string;
  severity: Severity;
  /** Matches a referenced class (internal name). */
  cls?: (c: string) => boolean;
  /** Matches a referenced member. */
  member?: (owner: string, name: string) => boolean;
  message: string;
  alternative?: string;
}

// Fabric API / Loader references are judged by the FABRIC_API_MEMBER rule (runtime/fabric.ts), not the bridge.
// Loggers (slf4j, log4j, Mojang LogUtils) are provided by the class library (runtime/jutil.ts).
// LWJGL calls are judged by DIRECT_LWJGL (and the GLFW input shim in runtime/fabric.ts).
const GLFW_ANSWERED = new Set(["glfwGetKey", "glfwGetMouseButton", "glfwGetTime", "glfwGetCurrentContext", "glfwGetKeyName"]);
const NOT_HOST = ["java/", "javax/", "jdk/", "sun/", "com/sun/", "org/spongepowered/", "com/llamalad7/mixinextras/", "net/fabricmc/", "[", "org/slf4j/", "org/apache/logging/log4j/", "com/mojang/logging/LogUtils", "org/lwjgl/"];

/** Every game/library member a class references must exist in the base build's bridge (C2). */
function checkHostSymbols(cf: ClassFile, own: Set<string>, base: BaseIndex, ctx: Ctx, missing: Map<string, number>, provided?: ReadonlySet<string>, gameSuper?: string): void {
  for (const r of cf.cpMembers) {
    if (own.has(r.owner) || NOT_HOST.some((p) => r.owner.startsWith(p)) || provided?.has(r.owner)) continue;
    if (gameSuper && r.owner === gameSuper && r.name === "<init>") continue; // GAME_SUBCLASS reports it
    if (utilProvides(r.owner, r.name, r.desc)) continue; // emulated by the class library (commons-lang...)
    if (guavaFilesProvides(r.owner, r.name)) continue; // Guava Files over mod storage (vfs.ts)
    if (isRenderStateData(r.name, r.desc)) continue; // Fabric's render-state data, injected into game render states (fabric.ts)
    const key = r.desc.startsWith("(") ? r.name + r.desc : `${r.name}:${r.desc}`;
    if (base.classes.get(r.owner)?.has(key)) continue;
    // Members of the game class this mod class extends: its peer reaches them (super calls, inherited fields).
    if (gameSuper && r.owner === gameSuper && base.peers?.has(gameSuper)) continue;
    // Never exposed to mods (safety): calling it fails at run time; the rest of the mod works.
    if (denied(`${r.owner}.${key}`)) {
      ctx.add({ rule: "SAFETY_BLOCKED", severity: "limit", message: `uses ${r.owner.replace(/\//g, ".")}.${r.name}, which mods can never reach here (clipboard, login, opening links or files without asking); that part fails`, where: { cls: cf.name } });
      continue;
    }
    ctx.missing.add(`${r.owner}.${key}`);
    missing.set(r.owner, (missing.get(r.owner) ?? 0) + 1);
  }
}

const startsWithAny = (...p: string[]) => (c: string) => p.some((x) => c.startsWith(x));

export const API_RULES: ApiRule[] = [
  { rule: "NATIVE_LOAD", severity: "unsupported", member: (o, n) => (o === "java/lang/System" || o === "java/lang/Runtime") && (n === "loadLibrary" || n === "load"), message: "loads a native library", alternative: "Needs a browser replacement for the native code (see Substitute Card)." },
  { rule: "NATIVE_BRIDGE", severity: "unsupported", cls: startsWithAny("com/sun/jna/", "jnr/", "java/lang/foreign/"), message: "calls native code through JNA/JNR/FFM" },
  // The user's call (2026-12-04): mods that only reference process starting load; at run time every
  // Process/ProcessBuilder/ProcessHandle use and Runtime.exec is blocked (a SECURITY strike), so no
  // process ever starts (test/jdk-extra.test.ts). Most use it to open a folder or a link.
  { rule: "PROCESS_EXEC", severity: "limit", cls: (c) => c === "java/lang/ProcessBuilder" || c === "java/lang/Process" || c === "java/lang/ProcessHandle", member: (o, n) => o === "java/lang/Runtime" && n === "exec", message: "can start operating-system processes; that is blocked here (the mod is stopped if it tries), no process ever starts" },
  // Lookup.defineClass / defineHiddenClass run here (runtime/mhandles.ts: the bytes become one more
  // interpreted class of the mod); a ClassLoader of its own still can't.
  { rule: "CLASS_DEFINITION", severity: "unsupported", member: (o, n) => (n === "defineClass" || n === "defineHiddenClass") && o !== "java/lang/invoke/MethodHandles$Lookup" && (o.startsWith("java/lang/") || o.endsWith("ClassLoader")), message: "defines classes at runtime" },
  { rule: "CLASS_DEFINITION_LIVE", severity: "info", member: (o, n) => (n === "defineClass" || n === "defineHiddenClass") && o === "java/lang/invoke/MethodHandles$Lookup", message: "defines classes at run time (interpreted like its own classes)" },
  // Blocked at run time like every sandbox escape; bundled libraries (Kotlin coroutines' debug agent) carry such classes unused.
  { rule: "INSTRUMENTATION", severity: "limit", cls: startsWithAny("java/lang/instrument/", "com/sun/tools/attach/"), message: "contains JVM instrumentation/agent code; it never runs here (blocked if reached)" },
  { rule: "VULKAN", severity: "unsupported", cls: startsWithAny("org/lwjgl/vulkan/"), message: "calls Vulkan directly (no browser equivalent)", alternative: "WebGPU port or a catalog substitute." },
  // Blocked at run time (a SECURITY strike if reached); libraries often carry it on a fallback path only.
  { rule: "UNSAFE", severity: "limit", cls: startsWithAny("sun/misc/Unsafe", "jdk/internal/"), message: "uses JVM internals (Unsafe / jdk.internal); blocked if reached" },
  {
    rule: "FABRIC_API_MEMBER",
    severity: "catalog",
    member: (o, n) => o.startsWith("net/fabricmc/") && !fabricMemberSupported(o, n),
    message: "uses a part of Fabric API / Fabric Loader not provided live yet",
    alternative: "Live Mods provides Fabric events, client tick/lifecycle events and loader basics so far.",
  },
  { rule: "FABRIC_LIMITED", severity: "limit", member: (o) => o.startsWith("net/fabricmc/") && fabricMemberLimit(o) !== null, message: "uses Fabric API parts that are accepted but do nothing here (events that don't fire, content registries)" },
  // The GLFW input queries the page answers (runtime/fabric.ts glfwInvokeStatic) are no limit.
  { rule: "DIRECT_LWJGL", severity: "info", member: (o, n) => o === "org/lwjgl/glfw/GLFW" && GLFW_ANSWERED.has(n), message: "reads keys or the mouse through GLFW (answered from the page's input state)" },
  { rule: "DIRECT_LWJGL", severity: "limit", member: (o, n) => o.startsWith("org/lwjgl/") && !o.startsWith("org/lwjgl/vulkan/") && !(o === "org/lwjgl/glfw/GLFW" && GLFW_ANSWERED.has(n)), message: "calls LWJGL directly (GL, OpenAL, native memory...) beyond the GLFW input queries the page answers" },
  { rule: "REFLECTION", severity: "limit", member: (o, n) => (o === "java/lang/Class" && (n === "forName" || n.startsWith("getDeclared") || n === "getMethod" || n === "getField")) || (o === "java/lang/reflect/Method" && n === "invoke") || (o === "java/lang/reflect/Field" && (n.startsWith("get") || n.startsWith("set"))) || (o === "java/lang/invoke/MethodHandles$Lookup" && n.startsWith("find")), message: "uses reflection; works on the mod's own classes (fields, annotations, methods), game classes stay unreachable" },
  { rule: "SERVICE_LOADER", severity: "info", cls: (c) => c === "java/util/ServiceLoader", message: "uses ServiceLoader (providers come from the loaded mods' META-INF/services files)" },
  { rule: "THREADS", severity: "limit", member: (o, n) => o === "java/lang/Thread" && (n === "start" || n === "startVirtualThread" || n === "ofPlatform" || n === "ofVirtual"), message: "starts threads (here a thread's task runs at once on the game thread, like executors and async tasks)" },
  { rule: "NETWORK", severity: "limit", cls: startsWithAny("java/net/Socket", "java/net/ServerSocket", "java/net/DatagramSocket", "java/net/http/", "java/nio/channels/SocketChannel", "java/net/HttpURLConnection"), member: (o, n) => o === "java/net/URL" && (n === "openConnection" || n === "openStream"), message: "makes its own network connections; these are blocked" },
  // java.awt.Color is a value class the runtime provides (jextra.ts): no limit by itself.
  { rule: "DESKTOP_UI", severity: "limit", cls: (c) => startsWithAny("java/awt/", "javax/swing/", "javafx/")(c) && c !== "java/awt/Color", message: "uses desktop UI classes (AWT/Swing/JavaFX)" },
  { rule: "SYSTEM_EXIT", severity: "limit", member: (o, n) => (o === "java/lang/System" || o === "java/lang/Runtime") && (n === "exit" || n === "halt"), message: "can call System.exit (will be blocked)" },
  { rule: "FILE_IO", severity: "info", cls: startsWithAny("java/io/File", "java/nio/file/"), message: "reads or writes files (served from the virtual mod storage)" },
];

/** Rules whose code fails like on a JVM without the native library (partial loading): never loads. */
const NATIVE_FALLBACK = new Set(["NATIVE_LOAD", "NATIVE_BRIDGE", "VULKAN"]);

function checkApis(cf: ClassFile, J: string, ctx: Ctx, caps: EngineCaps, own?: ReadonlySet<string>): void {
  const where = { jar: J, cls: cf.name };
  // A mod's own language adapter is never used: the runtime provides the adapters it supports.
  const adapter = cf.interfaces.includes("net/fabricmc/loader/api/LanguageAdapter");
  for (const m of cf.methods) {
    if (m.access & 0x0100) {
      // Partial loading: calling it throws UnsatisfiedLinkError, as on a JVM without the library (in a
      // mixin class it is a placeholder the mixin replaces and never runs).
      ctx.add({ rule: "NATIVE_METHOD", severity: ctx.partial ? "limit" : "unsupported", message: `declares native method ${m.name}${ctx.partial ? " (calling it fails as without the native library; the mod's fallback runs)" : ""}`, where: { ...where, member: m.name + m.desc } });
      ctx.missing.add(`${cf.name}.${m.name}${m.desc}`);
    }
  }
  for (const rule of API_RULES) {
    let hit: string | null = null;
    if (rule.cls) for (const c of cf.cpClasses) if (rule.cls(c)) { hit = c; break; }
    if (!hit && rule.member) for (const r of cf.cpMembers) if (!own?.has(r.owner) && !(adapter && rule.rule === "FABRIC_API_MEMBER") && rule.member(r.owner, r.name)) { hit = `${r.owner}.${r.name}`; break; }
    if (hit) {
      // Partial loading: a Fabric part not provided live only switches off what calls it.
      // Native code never loads in the browser; with partial loading the mod sees what a JVM without the
      // library shows (UnsatisfiedLinkError / NoClassDefFoundError) and its own fallback runs.
      const severity = ctx.partial && (rule.rule === "FABRIC_API_MEMBER" || NATIVE_FALLBACK.has(rule.rule)) ? "limit" : rule.severity;
      ctx.add({ rule: rule.rule, severity, message: `${rule.message} (${hit})${severity !== rule.severity ? (NATIVE_FALLBACK.has(rule.rule) ? "; never loads in the browser: it fails as on a JVM without it and the mod's own fallback runs" : "; the parts that use it switch off when reached") : ""}`, where, alternative: rule.alternative });
      if (rule.severity === "unsupported") ctx.missing.add(hit);
    }
  }
  for (const b of cf.bootstrapMethods) {
    const owner = b.method?.owner ?? "?";
    if (!caps.bootstraps.has(owner)) {
      ctx.add({ rule: "INDY_BOOTSTRAP", severity: "limit", message: `uses invokedynamic bootstrap ${owner}.${b.method?.name}`, where });
    }
  }
}
