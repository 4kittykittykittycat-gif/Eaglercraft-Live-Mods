/**
 * ModRuntime: the live engine for C2 (Wasm base + hooks).
 *
 *   addJar(bytes) -> static verdict -> load classes into a per-mod interpreter -> bind injectors to hooks
 *   game hook sites call:
 *     fire(id, self, args, ret)                       HEAD / RETURN / TAIL  (@Inject, @ModifyReturnValue)
 *     fireCall(id, self, recv, args, enclosing, orig) INVOKE call sites      (@Redirect, @WrapOperation, @ModifyArg(s),
 *                                                                            @ModifyExpressionValue, @WrapWithCondition,
 *                                                                            @ModifyReceiver, @Inject at INVOKE)
 *     fireConst(id, self, value, enclosing)           CONSTANT               (@ModifyConstant)
 *     fireArg(id, self, value, enclosing)             ARG                    (@ModifyVariable at HEAD)
 *     fireMethod(id, self, args, orig)                METHOD                 (@WrapMethod, @Overwrite)
 *
 * Safety: every handler call is isolated. Any engine error (watchdog, memory, blocked API, uncaught
 * exception) is a strike, and the call FAILS OPEN: the vanilla behaviour runs instead (original call,
 * unmodified value). At `strikeLimit` the mod is disabled and its hooks switched off. A mod that is
 * over its per-frame time budget for too many frames in a row is also struck.
 */
import { JLocalRef, newStringSet } from "./jutil.ts";
import { ACC } from "../classfile.ts";
import { openJar, type EntrypointRef, type FabricModJson, type Jar } from "../jar.ts";
import { readMixin, type AtSpec, type Injector } from "../mixin.ts";
import { bundledFabricApi, scanBytes, CAPS_LIVE, type EngineCaps, type VerdictReport } from "../scan.ts";
import { box, unbox, JArgs, JCallbackInfo, JList, JOperation, CI, CIR } from "./classlib.ts";
import { callListener, eventsForHook, isFabricApiModule, CLIENT_COMMANDS_CB, JClientCommandSource, JFabricEvent, type FabricModInfo, type FabricServices } from "./fabric.ts";
import { Vfs } from "./vfs.ts";

const PROVIDED_NAMES: Record<string, string> = { minecraft: "Minecraft", java: "Java", fabricloader: "Fabric Loader", "fabric-api": "Fabric API (Live Mods edition)" };
import { DEFAULT_LIMITS, Interp, mixinView, type Bridge, type InterpLimits } from "./interp.ts";
import { argTarget, atsOf, baseIndexOf, callShape, isCallSite, matchHooks, type HookDecl, type HookTable } from "./hooktable.ts";
import { HostError, HostRef, JavaThrow, JObject, defaultValue, parseMethodDesc, type MethodSig } from "./values.ts";
import { LiveWeaver, type LiveGame } from "../weave/live.ts";

export type ModStatus = "active" | "disabled" | "rejected";

export interface ModError {
  code: string;
  message: string;
  where: string;
}

export interface ModInfo {
  id: string;
  name: string;
  fileName: string;
  sha256: string;
  verdict: VerdictReport["verdict"];
  status: ModStatus;
  reason: string;
  strikes: number;
  errors: ModError[];
  calls: number;
  totalMs: number;
  hooks: number[];
  log: string[];
  /**
   * Parts of the mod switched off while the rest runs (partial loading): changes with no hook in this
   * build, and handlers or listeners that reached a game member the build doesn't expose.
   */
  partsOff?: string[];
}

/** Jar resources a mod can read through its class loader (text-like; images and sounds stay out). */
const RESOURCE_EXT = /\.(json|json5|jsonc|properties|txt|toml|cfg|conf|yml|yaml|lang|mcmeta|csv|xml|snbt|md)$/i;

/** A mixin config plugin's answers (see ModRuntime.mixinPlugin). */
interface MixinPlugin {
  extra: string[];
  apply(target: string, mixin: string): boolean;
}

interface ModState extends ModInfo {
  /** MixinExtras @Share references ("namespace:name"). */
  shares?: Map<string, JLocalRef>;
  /**
   * Its entrypoint failed (a strike there): the mod's setup stopped half way, so objects it hands the
   * game in place of the game's own (a render pipeline, a texture) may never have been made. Its hooks
   * that replace or change a game call are switched off (REPLACING_ROLES); the game makes its own calls.
   */
  setupFailed?: boolean;
  /**
   * Loaded in a batch whose entrypoints haven't run yet (addJars): its mixin handlers wait. On Fabric a
   * mod's entrypoints run before the game reaches the code its mixins change; here the game keeps running
   * while the rest of the batch loads, and handlers that read what onInitialize sets up struck out first
   * (Bobby, Dynamic FPS, Shoulder Surfing, Xaero's maps: "... because value is null", run 49045084209).
   */
  awaitingInit?: boolean;
  vm: Interp;
  report: VerdictReport;
  frameMs: number;
  slowFrames: number;
}

type Role =
  | "inject"
  | "modifyReturnValue"
  | "injectBefore"
  | "injectAfter"
  | "redirect"
  | "wrapOperation"
  | "modifyArg"
  | "modifyArgs"
  | "modifyExpressionValue"
  | "wrapWithCondition"
  | "modifyReceiver"
  | "modifyConstant"
  | "modifyVariable"
  | "wrapMethod"
  | "overwrite";

interface Binding {
  mod: ModState;
  hook: HookDecl;
  role: Role;
  mixin: string;
  handler: { name: string; desc: string };
  isStatic: boolean;
  cancellable: boolean;
  /** Switched off by itself (partial loading: it reached a game member this build doesn't expose). */
  off?: boolean;
  priority: number;
  order: number;
  /** How many of the enclosing method's parameters the handler captures after its required ones. */
  enclosing: number;
  /** @ModifyArg: which call argument, and whether the handler takes all of them. */
  argIndex?: number;
  fullArgs?: boolean;
  /** Extra handler arguments when they aren't a plain enclosing-argument prefix (@Local, locals capture). */
  extras?: Extra[];
  /** @Inject handler that takes only the CallbackInfo, not the target's arguments (Mixin allows that). */
  noArgs?: boolean;
}

/** Built-in registries opened while entrypoints run (name in BuiltInRegistries, intrusive holders). */
const LIVE_REGISTRIES: [string, boolean][] = [
  ["ITEM", true], ["BLOCK", true], ["ENTITY_TYPE", true], ["FLUID", true], ["GAME_EVENT", true],
  ["BLOCK_ENTITY_TYPE", false], ["MENU", false], ["SOUND_EVENT", false], ["PARTICLE_TYPE", false],
  ["CREATIVE_MODE_TAB", false], ["DATA_COMPONENT_TYPE", false], ["RECIPE_SERIALIZER", false], ["RECIPE_TYPE", false],
  ["MOB_EFFECT", false], ["POTION", false], ["ATTRIBUTE", false], ["CUSTOM_STAT", false], ["STAT_TYPE", false],
  ["ARMOR_MATERIAL", false], ["LOOT_FUNCTION_TYPE", false], ["LOOT_CONDITION_TYPE", false], ["ENCHANTMENT_EFFECT_COMPONENT_TYPE", false],
  ["COMMAND_ARGUMENT_TYPE", false], ["FEATURE", false], ["STRUCTURE_TYPE", false], ["TRIGGER_TYPES", false], ["SENSOR_TYPE", false], ["MEMORY_MODULE_TYPE", false],
];

export interface RuntimeOptions {
  /** Open the built-in registries while entrypoints run (default on; see ModRuntime.openRegistries). */
  liveRegistries?: boolean;
  /** The game's Minecraft instance as a handle (for Fabric's CLIENT_STARTED). */
  minecraft?: () => HostRef | null;
  /** GLFW key (or -1 - mouse button) held right now, for mods that read input through GLFW. */
  keyDown?: (glfwKey: number) => boolean;
  table: HookTable;
  bridge: Bridge;
  minecraftVersion: string;
  providedMods: ReadonlyMap<string, string>;
  caps?: EngineCaps;
  limits?: InterpLimits;
  strikeLimit?: number;
  /**
   * Partial loading (default on): a mod whose missing pieces are per feature (a change with no hook
   * here, a call to a game member this build doesn't expose) runs without those features instead of
   * being refused. A part that reaches a missing member is switched off by itself, with no strike.
   */
  partial?: boolean;
  frameBudgetMs?: number;
  slowFramesToStrike?: number;
  safeMode?: boolean;
  now?: () => number;
  /** Virtual mod storage (config folder) shared by all mods; a fresh in-memory one if not given. */
  vfs?: Vfs;
  /** Called with the set of hook ids that have at least one active binding, whenever it changes. */
  /**
   * Active hooks changed. `split`: the active call-site hooks whose handlers all inject before/after or
   * change the call's value, so the game makes the call itself (javagen SPLIT; see fireCallPre/Post).
   */
  onHooksChanged?: (active: ReadonlySet<number>, split: ReadonlySet<number>) => void;
  onEvent?: (e: { mod: string; type: "loaded" | "rejected" | "strike" | "disabled" | "log"; detail: string }) => void;
  /**
   * Which realm this runtime is in (TASKS-90 D2): "client" (the page; default) or "server" (the
   * integrated server's worker, its own module). The server runs "main" entrypoints only, and mixins
   * into client-only classes stay out there (the page has them); the client leaves net/minecraft/server.
   */
  side?: "client" | "server";
  /**
   * Live weaving (src/weave/live.ts): the game's class bytes and its redirect slots. With it, a mixin
   * whose target has no compiled hook is woven into the game method's bytecode at load time instead of
   * staying off.
   */
  live?: LiveGame;
}

export interface FireResult {
  cancel: boolean;
  value: unknown;
}

/** Result of a call-site hook: the call's value, or "return from the enclosing method" (cancel). */
export interface CallResult {
  value: unknown;
  cancel: boolean;
  cancelValue?: unknown;
}

const LOG_LIMIT = 200;
/** Log rate limits per mod (log()): the same line at most LOG_REPEAT times, at most LOG_BURST lines shown, per LOG_WINDOW_MS. */
const LOG_WINDOW_MS = 10_000;
const LOG_REPEAT = 20;
const LOG_BURST = 300;
const descOf = (method: string) => method.slice(method.indexOf("("));

function infoOf({ vm: _vm, report: _r, frameMs: _f, slowFrames: _s, ...info }: ModState): ModInfo {
  return { ...info, errors: [...info.errors], log: [...info.log], hooks: [...info.hooks] };
}

/**
 * Mod hooks that, once they run, stop every world from loading: kept off until their cause is fixed (the
 * rest of the mod runs). Architectury's @ModifyArg on Entity.setLevelCallback swaps in its own wrapper of
 * the entity's EntityInLevelCallback, a mod object the game's compiled code can't hold: Entity.setPosRaw
 * then traps "illegal cast" on the first player position packet. It only runs once SectionPos.asLong is
 * bridged (run 49172694746's every-mod members; run 49425135269's build-must lines: 9 of 10 shards without
 * a world, while lab/bisect-h without those lines loaded every world it measured).
 */
const KNOWN_WORLD_BREAKERS = new Map<string, string>([
  ["dev/architectury/mixin/fabric/MixinEntity.modifyLevelCallback_setLevelCallback", "kept off: the game can't hold Architectury's level-callback wrapper (Entity.setPosRaw illegal cast, run 49425135269)"],
]);

export class ModRuntime {
  private readonly mods: ModState[] = [];
  private readonly byHook = new Map<number, Binding[]>();
  private readonly hooks = new Map<number, HookDecl>();
  private readonly pending = new Map<ModState, Binding[]>();
  private readonly entrypoints = new Map<ModState, Record<string, EntrypointRef[]>>();
  /** Jars turned away only because a mod they need isn't loaded yet: retried when one loads. */
  /** Jars rejected only for missing mods, with the mod ids they need; retried once those are in. */
  private readonly waiting = new Map<string, { bytes: Uint8Array; fileName: string; needs: string[] }>();
  /** Classes of active mods, callable by other mods (library mods' APIs). First one wins. */
  /** META-INF/services providers of all loaded mods: service (internal name) -> provider classes. */
  private readonly services = new Map<string, { cls: string; mod: ModState }[]>();
  /** Classes mods can call across mods (library APIs) -> the interpreter that owns them. */
  private readonly shared = new Map<string, Interp>();
  /** fabric.mod.json details by mod (for FabricLoader.getModContainer / getAllMods). */
  private readonly modJson = new Map<ModState, FabricModJson>();
  readonly vfs: Vfs;
  private active = new Set<number>();
  private split = new Set<number>();
  private order = 0;
  private weaver: LiveWeaver | null = null;
  private liveVm: Interp | null = null;
  private readonly now: () => number;
  /** Fabric API events (fabric.ts), shared by all mods; and which hook fires which built-in event. */
  private readonly fabricEvents = new Map<string, JFabricEvent>();
  private readonly eventHooks = new Map<number, { key: string; at: "HEAD" | "TAIL" }[]>();

  constructor(readonly opts: RuntimeOptions) {
    for (const h of opts.table.hooks) {
      this.hooks.set(h.id, h);
      if (h.at === "HEAD" || h.at === "TAIL" || h.at === "RETURN") {
        const at = h.at === "HEAD" ? "HEAD" : "TAIL";
        const keys = eventsForHook(h.owner, h.method, at);
        if (keys.length) this.eventHooks.set(h.id, keys.map((key) => ({ key, at })));
      }
    }
    this.now = opts.now ?? (() => performance.now());
    this.vfs = opts.vfs ?? new Vfs();
  }

  /** What Fabric API calls in one mod's code can reach (fabric.ts). */
  private fabricServices(mod: ModState): FabricServices {
    return {
      modId: mod.id,
      events: this.fabricEvents,
      isModLoaded: (id) => this.opts.providedMods.has(id) || (this.opts.providedMods.has("fabric-api") && isFabricApiModule(id)) || this.mods.some((m) => m.status === "active" && (m.id === id || !!m.report.mod?.provides?.includes(id))),
      listenersChanged: () => this.refreshActive(),
      minecraft: () => this.opts.minecraft?.() ?? null,
      commandDispatcher: () => this.commandDispatcher,
      keyDown: (k) => this.opts.keyDown?.(k) ?? false,
      call: (modId, run) => {
        const m = this.mods.find((x) => x.id === modId) ?? mod;
        this.guardMod(m, `Fabric event listener`, run);
      },
      mods: () => {
        const out: FabricModInfo[] = [...this.opts.providedMods].map(([id, version]) => ({ id, name: PROVIDED_NAMES[id] ?? id, version, description: "", authors: [] }));
        for (const m of this.mods) {
          if (m.status === "rejected" || (m !== mod && m.status !== "active")) continue;
          const j = this.modJson.get(m);
          out.push({ id: m.id, name: j?.name ?? m.name, version: j?.version ?? m.report.mod?.version ?? "0", description: j?.description ?? "", authors: j?.authors ?? [], custom: j?.custom, contact: j?.contact, license: j?.license, icon: j?.icon });
        }
        return out;
      },
      ownEntrypoints: (key) => {
        const out: unknown[] = [];
        for (const ep of this.entrypoints.get(mod)?.[key] ?? []) out.push(this.entrypointObject(mod, ep));
        return out;
      },
    };
  }

  /** Built-in Fabric events attached to this hook, at this end of the method. */
  private fireEvents(hookId: number, at: "HEAD" | "TAIL", self: HostRef | null, args: unknown[] = [], ret?: unknown): void {
    const method = this.hooks.get(hookId)?.method ?? "";
    for (const { key, at: when } of this.eventHooks.get(hookId) ?? []) {
      if (when !== at) continue;
      const e = this.fabricEvents.get(key);
      if (!e?.builtin) continue;
      for (const l of e.listeners) {
        const m = this.mods.find((x) => x.id === l.modId);
        if (!m || m.status !== "active") continue;
        const b = e.builtin;
        const largs = b.listenerArgs ? b.listenerArgs(self, args, ret, method, this.opts.minecraft?.() ?? null) : [self];
        this.guardMod(m, `${key.slice(key.lastIndexOf("/") + 1)} listener`, () => callListener(l.vm, l.fn, b, largs));
      }
    }
  }

  list(): ModInfo[] {
    return this.mods.map(infoOf);
  }

  report(id: string): VerdictReport | undefined {
    return this.mods.find((m) => m.id === id)?.report;
  }

  activeHooks(): ReadonlySet<number> {
    return this.active;
  }

  /** Active call-site hooks the game can run split (the original call made in Java, not from the page). */
  splitHooks(): ReadonlySet<number> {
    return this.split;
  }

  isHookActive(id: number): boolean {
    return this.active.has(id);
  }

  // ------------------------------------------------------------------------------------------
  // Loading

  async addJar(bytes: Uint8Array, fileName: string): Promise<ModInfo> {
    const { table, caps = CAPS_LIVE } = this.opts;
    // Mods loaded live count as installed for other mods' dependencies (a library mod first, then its users).
    const providedMods = new Map(this.opts.providedMods);
    // A mod's "provides" ids count as installed too (Balm provides balm-fabric), as on Fabric.
    for (const m of this.mods) if (m.status === "active" && m.report.mod) for (const pid of [m.report.mod.id, ...(m.report.mod.provides ?? [])]) providedMods.set(pid, m.report.mod.version);
    const base = baseIndexOf(table);
    const report = await scanBytes(bytes, fileName, {
      minecraftVersion: this.opts.minecraftVersion,
      providedMods,
      providedClasses: new Set(this.shared.keys()),
      caps,
      base,
      hooks: table.hooks,
      partial: this.opts.partial !== false,
    });
    const id = report.mod?.id ?? fileName;
    const mod: ModState = {
      id,
      name: report.mod?.name ?? id,
      fileName,
      sha256: report.jar.sha256,
      verdict: report.verdict,
      status: "rejected",
      reason: report.summary,
      strikes: 0,
      errors: [],
      calls: 0,
      totalMs: 0,
      hooks: [],
      log: [],
      vm: null as unknown as Interp,
      report,
      frameMs: 0,
      slowFrames: 0,
    };
    mod.vm = new Interp(this.opts.bridge, this.opts.limits ?? DEFAULT_LIMITS, (t) => this.log(mod, t));
    mod.vm.fabric = this.fabricServices(mod);
    mod.vm.vfs = this.vfs;
    mod.vm.gameClass = (n) => base.classes.has(n) || !!base.peers?.has(n) || this.shared.has(n);
    mod.vm.bridgeKnows = (key) => {
      const dot = key.indexOf(".");
      return !!base.classes.get(key.slice(0, dot))?.has(key.slice(dot + 1));
    };
    mod.vm.gameEnumConstants = (n) => {
      const own = `:L${n};`;
      const names = [...(base.classes.get(n) ?? [])].filter((k) => k.endsWith(own) && !k.includes("("));
      if (!names.length) return null;
      try {
        const values = names.map((k) => this.opts.bridge.getField(n, k.slice(0, -own.length), own.slice(1), null));
        // In ordinal order (the build lists them in declaration order; sort anyway when it can tell).
        // Static fields of its own type also make a plain class look like one (TextColor, KeyMapping...):
        // Enum.ordinal throwing (ClassCastException) on them says it isn't an enum. Run 47835564290: five
        // mods (Gson-saved configs, InvMove, Fzzy Config...) got Enum.name/ordinal called on those.
        try {
          const ords = values.map((v) => Number(this.opts.bridge.invoke("java/lang/Enum", "ordinal", "()I", v as HostRef, [])));
          if (ords.every((o) => Number.isInteger(o))) return values.map((v, i) => [ords[i], v] as const).sort((a, b) => a[0] - b[0]).map((x) => x[1]);
          return null;
        } catch (e) {
          // No Enum.ordinal in this build: keep the listed order. Anything else: not an enum.
          if (e instanceof HostError && e.code === "UNSUPPORTED") return values;
          return null;
        }
      } catch {
        return null;
      }
    };
    // One provider per class: a library bundled in several jars (JEI's MezzConfig) is one library on
    // Fabric, which loads one copy; the asking mod's own copy first.
    mod.vm.serviceProviders = (svc) => {
      const list = (this.services.get(svc) ?? []).filter((p) => p.mod === mod || p.mod.status === "active");
      return [...new Set([...list.filter((p) => p.mod === mod), ...list.filter((p) => p.mod !== mod)].map((p) => p.cls))];
    };

    // Fabric loads one copy of a mod id (a library bundled in one jar and shipped on its own, a jar
    // added twice): the second jar is that same mod, already running, not an error.
    const loaded = this.mods.find((m) => m.id === id && m.status !== "rejected");
    if (loaded) {
      this.log(loaded, `${fileName}: the same mod id again; one copy runs, as on Fabric`);
      return infoOf(loaded);
    }
    if (report.verdict === "NOT_SUPPORTED" || report.verdict === "NEEDS_CATALOG_BUILD") {
      const blocking = report.findings.filter((f) => f.severity === "catalog" || f.severity === "unsupported");
      if (blocking.length && blocking.every((f) => f.rule === "MISSING_DEPENDENCY")) {
        const needs = blocking.map((f) => /requires mod "([^"]+)"/.exec(f.message)?.[1]).filter((x): x is string => !!x);
        this.waiting.set(id, { bytes, fileName, needs: needs.length === blocking.length ? needs : [] });
        mod.reason = `${report.summary} (it loads by itself once that mod is added)`;
      }
      return this.reject(mod);
    }
    this.waiting.delete(id);

    let bindings: Binding[];
    try {
      // Other mods' classes this one may call, already while loading (a mixin config plugin may);
      // its own classes win on a name clash.
      for (const vm of new Set(this.shared.values())) mod.vm.importFrom(vm);
      bindings = await this.load(mod, await openJar(bytes, fileName));
      this.checkConflicts(bindings);
      // Partial loading that left nothing: every change it makes is off and it has no setup of its own.
      if (mod.partsOff?.length && !bindings.length && !Object.values(this.entrypoints.get(mod) ?? {}).some((l) => l.length)) {
        mod.reason = `none of its changes can hook into this build (${mod.partsOff.slice(0, 2).join("; ")})`;
        return this.reject(mod);
      }
    } catch (err) {
      mod.reason = `failed to load: ${(err as Error).message}`;
      return this.reject(mod);
    }

    this.dropRejected(id);
    this.mods.push(mod);
    if (ALL_OR_NOTHING.has(id) && mod.partsOff?.length) {
      mod.status = "disabled";
      mod.reason = `its parts only work together and ${mod.partsOff.length} can't hook in here (${mod.partsOff.slice(0, 2).join("; ")})`;
      this.event(mod, "disabled", mod.reason);
      this.pending.set(mod, bindings);
      return infoOf(mod);
    }
    if (this.opts.safeMode) {
      mod.status = "disabled";
      mod.reason = "safe mode: loaded but not started";
      this.event(mod, "disabled", mod.reason);
      this.pending.set(mod, bindings);
      return infoOf(mod);
    }
    this.activate(mod, bindings);
    await this.retryWaiting();
    return infoOf(mod);
  }

  /** A mod became active: jars that were waiting for a dependency get another go. */
  private async retryWaiting(): Promise<void> {
    // Only a jar whose missing mods are all here now: retrying every waiting jar after each load
    // re-scanned them all, again and again (the server worker spent minutes on it at world load).
    const have = (dep: string) => this.opts.providedMods.has(dep) || this.mods.some((m) => m.status === "active" && (m.report.mod?.id === dep || !!m.report.mod?.provides?.includes(dep)));
    for (const [id, jar] of [...this.waiting]) {
      if (!this.waiting.has(id)) continue;
      if (jar.needs.length && !jar.needs.every(have)) continue;
      this.waiting.delete(id);
      const old = this.mods.findIndex((m) => m.id === id && m.status === "rejected");
      if (old >= 0) this.mods.splice(old, 1);
      await this.addJar(jar.bytes, jar.fileName);
    }
  }

  /**
   * Earlier rejected records of this mod id go when it loads again (a library arrived, a re-import): one
   * record per mod, its latest outcome (run 48689518846: Cut Through showed "requires puzzleslib" next to
   * its real record, and the score read the stale one).
   */
  private dropRejected(id: string): void {
    for (let i = this.mods.length - 1; i >= 0; i--) if (this.mods[i].id === id && this.mods[i].status === "rejected") this.mods.splice(i, 1);
  }

  private reject(mod: ModState): ModInfo {
    mod.status = "rejected";
    this.dropRejected(mod.id);
    this.mods.push(mod);
    this.event(mod, "rejected", mod.reason);
    return infoOf(mod);
  }

  /** Mixin can't apply two @Redirects (or two @Overwrites) to the same target; neither can we. */
  private checkConflicts(bindings: Binding[]): void {
    for (const b of bindings) {
      if (b.role !== "redirect" && b.role !== "overwrite") continue;
      const other = this.byHook.get(b.hook.id)?.find((x) => x.role === b.role && x.mod.status !== "rejected");
      if (other) throw new HostError("MIXIN", `@${b.role === "redirect" ? "Redirect" : "Overwrite"} conflicts with ${other.mod.id} on ${b.hook.owner}.${b.hook.method}`);
    }
  }

  /** A mod's classes become callable by other mods (already loaded ones too). */
  private share(mod: ModState): void {
    const fresh = mod.vm.ownClassNames().filter((n) => !this.shared.has(n));
    for (const n of fresh) this.shared.set(n, mod.vm);
    if (!fresh.length) return;
    for (const m of this.mods) if (m !== mod && m.status !== "rejected") m.vm.importFrom(mod.vm);
  }

  private activate(mod: ModState, bindings: Binding[]): void {
    this.share(mod);
    for (const b of bindings) {
      const list = this.byHook.get(b.hook.id) ?? [];
      list.push(b);
      list.sort((x, y) => x.priority - y.priority || x.order - y.order);
      this.byHook.set(b.hook.id, list);
    }
    mod.hooks = [...new Set(bindings.map((b) => b.hook.id))].sort((a, b) => a - b);
    mod.status = "active";
    mod.reason = bindings.length ? `bound to ${mod.hooks.length} hook(s)` : "no hooks used";
    if (this.batch) mod.awaitingInit = true;
    this.event(mod, "loaded", mod.reason);
    if (this.batch) this.batch.push(mod);
    else this.runEntrypoints(mod);
    this.refreshActive();
  }

  /** Mods loaded in a batch wait for their entrypoints until the whole batch is in (endBatch). */
  private batch: ModState[] | null = null;

  /**
   * Loads several jars as Fabric starts a game: every mod is in before any entrypoint runs (so
   * isModLoaded sees optional integrations like cloth-config), then every `main` entrypoint, then
   * every `client` one, in load order.
   */
  async addJars(jars: { bytes: Uint8Array; fileName: string }[]): Promise<ModInfo[]> {
    const outer = this.batch === null;
    if (outer) this.batch = [];
    const infos: ModInfo[] = [];
    try {
      for (const j of jars) infos.push(await this.addJar(j.bytes, j.fileName));
    } finally {
      if (outer) {
        const mods = this.batch ?? [];
        this.batch = null;
        // Handlers run from a mod's own setup on (its mixins apply while its entrypoints run, as on Fabric).
        for (const phase of this.opts.side === "server" ? (["main"] as const) : (["main", "client"] as const))
          for (const mod of mods)
            if (mod.status === "active") {
              if (mod.awaitingInit) {
                mod.awaitingInit = false;
                this.refreshActive();
              }
              this.runEntrypoints(mod, phase);
            }
        for (const mod of mods) mod.awaitingInit = false;
        this.refreshActive();
      }
    }
    return infos.map((i) => this.list().find((m) => m.id === i.id) ?? i);
  }

  /** Load every class (outer + nested jars) into the mod's interpreter and compute bindings. */
  private async load(mod: ModState, root: Jar): Promise<Binding[]> {
    const bindings: Binding[] = [];
    const liveTouched = new Set<string>();
    const resources = new Map<string, Uint8Array>();
    const resourceBytes = { n: 0 };
    mod.vm.ownResource = (name) => resources.get(name) ?? null;
    const visit = async (jar: Jar) => {
      // Class bytes first, parsed when first used (a bundled library's classes mostly never run);
      // a mixin config plugin (mod code) then decides which mixins apply.
      for (const entry of jar.classEntries) mod.vm.addLazyClass(entry.slice(0, -6), await jar.readEntry(entry));
      // The jar's own text resources (configs, lang, JSON): ClassLoader.getResourceAsStream reads these.
      for (const r of jar.resources) {
        if (!RESOURCE_EXT.test(r) || r.startsWith("META-INF/jars/") || resourceBytes.n > 4 << 20) continue;
        try {
          const b = await jar.zip.read(r);
          if (b.length > 512 << 10) continue;
          resourceBytes.n += b.length;
          if (!resources.has(r)) resources.set(r, b);
        } catch {
          // unreadable entry: as if absent
        }
      }
      // META-INF/services: java.util.ServiceLoader providers (multi-loader mods find their platform code this way).
      for (const r of jar.resources) {
        if (!r.startsWith("META-INF/services/") || r.endsWith("/")) continue;
        try {
          const service = r.slice(18).replace(/\./g, "/");
          const text = await jar.zip.readText(r);
          for (const line of text.split(/\r?\n/)) {
            const cls = line.replace(/#.*/, "").trim();
            if (cls) (this.services.get(service) ?? this.services.set(service, []).get(service)!).push({ cls: cls.replace(/\./g, "/"), mod });
          }
        } catch (err) {
          this.log(mod, `service file ${r} unreadable (${(err as Error).message})`);
        }
      }
      const mixinNames = new Map<string, MixinPlugin | null>();
      const defaultRequire = new Map<string, number | undefined>();
      const absent = new Set(this.opts.table.absent ?? []);
      // Each realm applies its own side's mixins (TASKS-90 D2): the page common + client, the integrated
      // server's worker common + server, as Fabric does on a client and on a dedicated server.
      const onServer = this.opts.side === "server";
      for (const cfg of jar.mixinConfigs) {
        if (cfg.environment === (onServer ? "client" : "server")) continue;
        const sided = onServer ? cfg.server : cfg.client;
        let plugin: MixinPlugin | null = null;
        if (cfg.plugin) {
          // acceptTargets gets the classes this config's mixins target.
          const targets = new Set<string>();
          for (const simple of [...cfg.common, ...sided]) {
            const cf = mod.vm.ownClass((cfg.package ? `${cfg.package}.${simple}` : simple).replace(/\./g, "/"))?.cf;
            for (const t of (cf && readMixin(cf)?.targets) || []) targets.add(t);
          }
          plugin = this.mixinPlugin(mod, cfg.plugin, cfg.package, [...targets]);
        }
        for (const simple of [...cfg.common, ...sided, ...(plugin?.extra ?? [])]) {
          const n = (cfg.package ? `${cfg.package}.${simple}` : simple).replace(/\./g, "/");
          mixinNames.set(n, plugin);
          defaultRequire.set(n, cfg.defaultRequire);
        }
      }
      for (const name of mixinNames.keys()) {
        const cf = mod.vm.ownClass(name)?.cf;
        if (!cf) continue;
        const read = readMixin(cf);
        if (!read) continue;
        const plugin = mixinNames.get(cf.name);
        const mx = plugin ? { ...read, targets: read.targets.filter((t) => plugin.apply(t, cf.name)) } : read;
        if (!mx.targets.length) {
          this.log(mod, `mixin ${cf.name.replace(/\//g, ".")} not applied (its config plugin said no)`);
          continue;
        }
        mod.vm.addMixin(mixinView(mx));
        for (const inj of mx.injectors) {
          if (inj.kind === "accessor" || inj.kind === "invoker") continue; // reached through the bridge
          const member = cf.methods.find((m) => m.name === inj.handler.name && m.desc === inj.handler.desc)!;
          const known = KNOWN_WORLD_BREAKERS.get(`${cf.name}.${inj.handler.name}`);
          if (known) {
            partOff(mod, `${shortName(cf.name)}.${inj.handler.name} (${known})`.slice(0, 200));
            this.log(mod, `part off: ${cf.name}.${inj.handler.name}: ${known}`);
            continue;
          }
          for (const target of mx.targets) {
            for (const sel of inj.methods) {
              for (const at of atsOf(inj)) {
                let hooks = matchHooks(this.opts.table.hooks, target, sel, inj, at);
                // A compiled hook that doesn't pass the locals the handler asks for (@Local, locals
                // capture): live weaving reads them from the real frame, so the site is woven instead
                // (run 48946330725: about 30 mods' parts were off with "this build doesn't pass local
                // variables"). If live weaving can't, the compiled hook's own refusal stands.
                if (hooks.length && hooks.every((h) => !h.live) && hooks.some((h) => lacksLocals(inj, h, at))) {
                  const live = this.liveWeaver();
                  const got = live ? await live.sites(target, sel, inj, at) : null;
                  if (got && "hooks" in got) {
                    hooks = got.hooks;
                    for (const k of got.keys) liveTouched.add(k);
                    this.log(mod, `${target}.${sel.raw}: woven live for its locals (the build's hook doesn't pass them)`);
                  } else {
                    // Why not: the next run's fix map needs it (a slot, a float return, a server method...).
                    this.log(mod, `${target}.${sel.raw}: locals: live weaving can't take it: ${got ? got.reason : "no live weaver"}`);
                  }
                }
                if (!hooks.length) {
                  // Mixins into other mods (optional integrations) and into the integrated server
                  // (it runs in a worker) have nothing to bind to here: those parts stay off, as the
                  // verdict says (MIXIN_FOREIGN_TARGET / SERVER_SIDE_CODE). Game targets must bind.
                  const server = this.opts.side === "server";
                  const clientOnly = target.startsWith("net/minecraft/client/") || target.startsWith("com/mojang/blaze3d/");
                  const ours = (target.startsWith("net/minecraft/") || target.startsWith("com/mojang/")) && (server ? !clientOnly : !target.startsWith("net/minecraft/server/"));
                  if (!ours) {
                    const why = server && clientOnly ? "client code (the page has it, not the server)" : target.startsWith("net/minecraft/server/") ? "integrated-server code" : "another mod's class";
                    this.log(mod, `skipped ${target}.${sel.raw}: ${why} (not loaded here)`);
                    continue;
                  }
                  // Not in this game version: Fabric skips an optional injection (require 0: the
                  // injector's own, else its config's defaultRequire, else Mixin's default 0) without a
                  // word, so the mod works fully there; a required one is a real part off.
                  if (absent.has(`${target}.${sel.name}`) || absent.has(`${target}.*`)) {
                    const req = inj.extra.require !== undefined ? Number(inj.extra.require) : (defaultRequire.get(cf.name) ?? 0);
                    if (!(req > 0)) {
                      this.log(mod, `skipped ${target}.${sel.raw}: not in this game version (an optional injection, skipped as Fabric does)`);
                      continue;
                    }
                    partOff(mod, `${shortName(target)}.${sel.name} (@${inj.annotation ?? inj.kind}: required, not in this game version)`);
                    this.log(mod, `part off: ${target}.${sel.raw} is required by the mod and not in this game version`);
                    continue;
                  }
                  // Live weaving: the game method's own bytecode gets the site (src/weave/live.ts).
                  const live = this.liveWeaver();
                  const got = live ? await live.sites(target, sel, inj, at) : { reason: "no hook in this build" };
                  if ("hooks" in got) {
                    hooks = got.hooks;
                    for (const k of got.keys) liveTouched.add(k);
                  } else {
                    // The official game method has no such site: Fabric fails the same injection there,
                    // and skips it without a word when it is optional (require 0), as for a missing method.
                    if (got.reason.includes("no matching site in the game method") || got.reason.includes("no such method in the game class")) {
                      const req = inj.extra.require !== undefined ? Number(inj.extra.require) : (defaultRequire.get(cf.name) ?? 0);
                      if (!(req > 0)) {
                        this.log(mod, `skipped ${target}.${sel.raw}: no such site in the official game code (an optional injection, skipped as Fabric does)`);
                        continue;
                      }
                    }
                    if (this.opts.partial === false) throw new HostError("UNSUPPORTED", `no hook for ${target}.${sel.raw} (${inj.kind})`);
                    // Partial loading: this change stays off; the rest of the mod runs.
                    partOff(mod, `${shortName(target)}.${sel.name} (@${inj.annotation ?? inj.kind}: ${got.reason})`.slice(0, 480));
                    this.log(mod, `part off: no hook for ${target}.${sel.raw} (${inj.kind}): ${got.reason}`);
                    continue;
                  }
                }
                for (const hook of hooks) {
                  let shaped: Binding;
                  try {
                  const role = roleOf(inj, hook, at);
                  shaped = {
                    mod,
                    hook,
                    role,
                    mixin: cf.name,
                    handler: inj.handler,
                    isStatic: (member.access & ACC.STATIC) !== 0,
                    cancellable: inj.cancellable,
                    priority: mx.priority ?? 1000,
                    order: this.order++,
                    ...shapeOf(role, hook, inj, `${cf.name}.${inj.handler.name}${inj.handler.desc}`),
                  };
                  } catch (err) {
                    // Partial loading: a handler this runtime can't attach (its shape, an injector kind or
                    // point not supported live) stays off; the rest of the mod runs.
                    if (this.opts.partial === false || !(err instanceof HostError)) throw err;
                    partOff(mod, `${shortName(target)}.${sel.name} (@${inj.annotation ?? inj.kind}: ${err.message.replace(/^.*?: /, "")})`.slice(0, 200));
                    this.log(mod, `part off: ${err.message}`);
                    continue;
                  }
                  // A call that suspends (TeaVM async: it waits for the next frame, IndexedDB...) can only
                  // run in the game itself (split path): a handler that runs it from the page (wrap,
                  // redirect, an original call) broke the game's fiber for every mod (lab/eighty run
                  // 48108208550: Minecraft.runTick -> renderFrame, "illegal cast"; main 48017414837
                  // shard 9: Options.save). That handler stays off; the rest of the mod runs.
                  if (hook.at === "INVOKE" && hook.target && suspends(hook.target, this.opts.table) && !SPLIT_ROLES.has(shaped.role) && !(shaped.role === "wrapWithCondition" && parseMethodDesc(callShape(hook).desc).ret === "V")) {
                    if (this.opts.partial === false) throw new HostError("UNSUPPORTED", `${hook.target} can suspend; only changes before or after it run live`);
                    partOff(mod, `${shortName(target)}.${sel.name} (@${inj.annotation ?? inj.kind}: the call it changes can pause the game; only changes before or after it run live)`.slice(0, 200));
                    this.log(mod, `part off: ${hook.target} can suspend (it waits for the browser); a ${shaped.role} handler can't run it from the page`);
                    continue;
                  }
                  bindings.push(shaped);
                }
              }
            }
          }
        }
      }
      if (jar.mod) {
        if (!this.modJson.has(mod)) this.modJson.set(mod, jar.mod);
        const eps = this.entrypoints.get(mod) ?? {};
        for (const [key, list] of Object.entries(jar.mod.entrypoints)) (eps[key] ??= []).push(...list);
        this.entrypoints.set(mod, eps);
      }
      for (const n of jar.nested) if (!bundledFabricApi(n, this.opts)) await visit(n);
    };
    await visit(root);
    // Live weaving: each game method this mod's mixins reached gets its woven copy (with every mod's
    // sites on it). One that can't keep this mod's new sites off: those parts stay off.
    for (const k of liveTouched) {
      const ids = new Set(this.weaver!.pendingIds(k));
      let why = await this.weaver!.weave(k);
      if (!why) continue;
      if (this.opts.partial === false) throw new HostError("UNSUPPORTED", `live weaving ${k}: ${why}`);
      // A method the client build doesn't contain at all: only the integrated server (its own worker)
      // runs it, and mixins don't reach that worker yet. Still a part off (world generation mods need it),
      // said as what it is.
      if (this.opts.table.notInClient?.includes(k)) why = "server-side: only the integrated server's worker runs it (its mixins apply there)";
      for (let i = bindings.length - 1; i >= 0; i--) if (ids.has(bindings[i].hook.id)) bindings.splice(i, 1);
      const dot = k.lastIndexOf(".", k.indexOf("("));
      partOff(mod, `${shortName(k.slice(0, dot))}.${k.slice(dot + 1, k.indexOf("("))} (no hook in this build; live weaving: ${why})`.slice(0, 200));
      this.log(mod, `part off: live weaving ${k}: ${why}`);
    }
    return bindings;
  }

  /** The live weaver, when the page gives the game's classes and redirect slots (opts.live). */
  private liveWeaver(): LiveWeaver | null {
    if (this.weaver || !this.opts.live) return this.weaver;
    const table = this.opts.table;
    const base = baseIndexOf(table);
    const bridge = this.opts.bridge;
    const note = (text: string) => this.opts.onEvent?.({ mod: "live-weaving", type: "log", detail: text });
    this.weaver = new LiveWeaver({
      game: this.opts.live,
      table,
      addHooks: (d) => this.addHooks(d),
      fire: (id, self, args, ret) => this.fire(id, self as HostRef | null, args, ret),
      fireCall: (id, self, receiver, args, enclosing, original, locals) => this.fireCall(id, self as HostRef | null, receiver, args, enclosing, original, locals),
      fireMethod: (id, self, args, original) => this.fireMethod(id, self as HostRef | null, args, original),
      fireArg: (id, self, value, enclosing) => this.fireArg(id, self as HostRef | null, value, enclosing),
      fireConst: (id, self, value, enclosing, locals) => this.fireConst(id, self as HostRef | null, value, enclosing, locals),
      isGame: (owner) => owner.startsWith("net/minecraft/") || owner.startsWith("com/mojang/"),
      knows: (owner, member) => !!base.classes.get(owner)?.has(member) || !!bridge.has?.(owner, member),
      vm: () => {
        if (!this.liveVm) {
          // Game code runs longer than a handler: a larger instruction budget per call.
          const limits = this.opts.limits ?? DEFAULT_LIMITS;
          const vm = new Interp(bridge, { ...limits, maxInstructions: limits.maxInstructions * 10, maxDepth: Math.max(limits.maxDepth, 400) }, note);
          vm.vfs = this.vfs;
          vm.directSuper = true;
          vm.gameClass = (n) => base.classes.has(n) || n.startsWith("net/minecraft/") || n.startsWith("com/mojang/");
          vm.bridgeKnows = (key) => {
            const dot = key.indexOf(".");
            return !!base.classes.get(key.slice(0, dot))?.has(key.slice(dot + 1)) || !!bridge.has?.(key.slice(0, dot), key.slice(dot + 1));
          };
          this.liveVm = vm;
        }
        return this.liveVm;
      },
      log: note,
      broken: (ids, why) => {
        for (const id of ids)
          for (const b of this.bindingsFor(id)) {
            partOff(b.mod, `${shortName(b.hook.owner)}.${b.hook.method.slice(0, b.hook.method.indexOf("("))} (${why})`.slice(0, 200));
            this.log(b.mod, `part off: ${why}`);
          }
      },
    });
    return this.weaver;
  }

  /**
   * A game method's redirect slot handed a call (live weaving): runs its woven copy. Throws when it
   * can't; the game then runs its own method for that call.
   */
  runRedirect(slotId: number, self: HostRef | null, args: unknown[]): unknown {
    if (!this.weaver) throw new HostError("INTERNAL", `no live weaving for slot ${slotId}`);
    return this.weaver.run(slotId, self, args);
  }

  /**
   * A mixin config plugin (IMixinConfigPlugin), run as mod code: onLoad, getMixins (extra mixins) and
   * shouldApplyMixin per target. preApply/postApply get ASM class trees, which don't exist here: not
   * called (the scan says so). A plugin that fails to load leaves the config's mixins as listed.
   */
  private mixinPlugin(mod: ModState, plugin: string, pkg: string | null, targets: string[] = []): MixinPlugin | null {
    const cls = plugin.replace(/\./g, "/");
    try {
      const obj = mod.vm.newInstance(cls);
      // Mixin's order: onLoad, getRefMapperConfig, acceptTargets, getMixins, then shouldApplyMixin.
      mod.vm.invokeTop(obj, "onLoad", "(Ljava/lang/String;)V", [pkg ?? ""]);
      try {
        mod.vm.invokeTop(obj, "getRefMapperConfig", "()Ljava/lang/String;", []);
        const mine = newStringSet(targets.map((t) => t.replace(/\//g, ".")));
        mod.vm.invokeTop(obj, "acceptTargets", "(Ljava/util/Set;Ljava/util/Set;)V", [mine, newStringSet([])]);
      } catch (err) {
        this.log(mod, `mixin plugin ${plugin}: acceptTargets failed (${(err as Error).message})`);
      }
      const list = mod.vm.invokeTop(obj, "getMixins", "()Ljava/util/List;", []);
      const extra = list instanceof JList ? list.items.map((x) => mod.vm.str(x)) : [];
      const answers = new Map<string, boolean>();
      return {
        extra,
        apply: (target, mixin) => {
          const key = `${target} ${mixin}`;
          let yes = answers.get(key);
          if (yes === undefined) {
            try {
              yes = !!mod.vm.invokeTop(obj, "shouldApplyMixin", "(Ljava/lang/String;Ljava/lang/String;)Z", [target.replace(/\//g, "."), mixin.replace(/\//g, ".")]);
            } catch (err) {
              this.log(mod, `mixin plugin ${plugin}.shouldApplyMixin failed for ${mixin} (${(err as Error).message}); not applied`);
              yes = false;
            }
            answers.set(key, yes);
          }
          return yes;
        },
      };
    } catch (err) {
      this.log(mod, `mixin plugin ${plugin} didn't load (${(err as Error).message}); its config's mixins apply as listed`);
      return null;
    }
  }

  /** Fabric entrypoints: all "main" (ModInitializer.onInitialize), then all "client" (ClientModInitializer.onInitializeClient). */
  private runEntrypoints(mod: ModState, only?: "main" | "client"): void {
    const eps = this.entrypoints.get(mod) ?? {};
    for (const [key, method] of [["main", "onInitialize"], ["client", "onInitializeClient"]] as const) {
      if (only && key !== only) continue;
      if (key === "client" && this.opts.side === "server") continue;
      for (const ep of eps[key] ?? []) {
        try {
          this.runEntrypoint(mod, ep, method);
        } catch (err) {
          this.strike(mod, err, `entrypoint ${ep.value}`);
          const stop = setupStopReason(err);
          if (stop && mod.status === "active") {
            mod.status = "disabled";
            mod.reason = stop;
            this.event(mod, "disabled", stop);
            this.refreshActive();
            return;
          }
          this.setupFailed(mod);
        }
      }
    }
  }

  /**
   * The Kotlin language adapter's `object` (a singleton: a static INSTANCE field of its own type),
   * or null. fabric-language-kotlin also accepts plain classes and top-level functions (FileKt::fn).
   */
  private kotlinObject(mod: ModState, ep: EntrypointRef, internal: string): unknown {
    if (ep.adapter !== "kotlin") return null;
    const cf = mod.vm.modClass(internal)?.cf;
    const f = cf?.fields.find((x) => x.name === "INSTANCE" && x.access & ACC.STATIC && x.desc === `L${internal};`);
    return f ? mod.vm.getStaticField(internal, "INSTANCE") : null;
  }

  /** An entrypoint as an object: a Kotlin object, a static field ("Class::FIELD"), or a new instance. */
  private entrypointObject(mod: ModState, ep: EntrypointRef): unknown {
    const [cls, member] = ep.value.split("::");
    const internal = cls.replace(/\./g, "/");
    if (!member) return this.kotlinObject(mod, ep, internal) ?? mod.vm.newInstance(internal);
    const cf = mod.vm.modClass(internal)?.cf;
    if (cf?.fields.some((f) => f.name === member && f.access & ACC.STATIC)) return mod.vm.getStaticField(internal, member);
    // A Kotlin object's property (getter).
    const obj = this.kotlinObject(mod, ep, internal);
    const getter = `get${member[0].toUpperCase()}${member.slice(1)}`;
    if (obj && cf?.methods.some((m) => m.name === getter && m.desc.startsWith("()"))) return mod.vm.invokeTop(obj, getter, cf.methods.find((m) => m.name === getter && m.desc.startsWith("()"))!.desc, []);
    throw new HostError("UNSUPPORTED", `entrypoint ${ep.value} is a method reference; only "main"/"client" entrypoints can be methods here`);
  }

  /**
   * Registries open while an entrypoint runs (Fabric: mods register content in onInitialize, before
   * the game freezes its registries; here the game is already running). Each built-in registry's
   * `frozen` flag is cleared, and the intrusive-holder map that Item/Block/EntityType constructors need
   * is given back; both are put back afterwards. Run 48978382008: "Registry is already frozen" and
   * "This registry can't create intrusive holders" stopped 7 mods (compasses, Easy Anvils...). Content
   * added this way is client-only (the integrated server's worker has its own registries) and gets no
   * tags. `liveRegistries: false` turns it off; a build whose bridge lacks the fields skips it.
   */
  private readonly registryWarned = new Set<string>();
  private openRegistries(mod: ModState): (() => void) | null {
    if (this.opts.liveRegistries === false || this.opts.side === "server") return null;
    const vm = mod.vm;
    const REG = "net/minecraft/core/MappedRegistry";
    const opened: { reg: unknown; holders: boolean }[] = [];
    for (const [name, intrusive] of LIVE_REGISTRIES) {
      try {
        // ITEM/BLOCK/ENTITY_TYPE/FLUID/GAME_EVENT are DefaultedRegistry fields (run 48999130076 read them
        // as Registry, found nothing, and the window never opened).
        const reg = vm.getGameField("net/minecraft/core/registries/BuiltInRegistries", name, intrusive ? "Lnet/minecraft/core/DefaultedRegistry;" : "Lnet/minecraft/core/Registry;", null);
        if (!reg || !vm.getGameField(REG, "frozen", "Z", reg)) continue;
        let holders = false;
        if (intrusive && vm.getGameField(REG, "unregisteredIntrusiveHolders", "Ljava/util/Map;", reg) === null) {
          // A game-side map (java.util classes aren't in the bridge; Guava's factory is). Items, blocks and
          // entity types keep Object's identity equals, so a HashMap acts as the IdentityHashMap the game uses.
          vm.setGameField(REG, "unregisteredIntrusiveHolders", "Ljava/util/Map;", reg, vm.invokeStaticGame("com/google/common/collect/Maps", "newHashMap", "()Ljava/util/HashMap;", []));
          holders = true;
        }
        vm.setGameField(REG, "frozen", "Z", reg, 0);
        opened.push({ reg, holders });
      } catch (err) {
        // this registry (or the build's bridge for it) isn't reachable: left as it is
        if (!this.registryWarned.has(name)) {
          this.registryWarned.add(name);
          // The page console (ingame*/console.log), not the mod's log: a build without these is normal in tests.
          console.warn(`[livemods] registry window: ${name} stays frozen (${err instanceof Error ? err.message : String(err)})`);
        }
      }
    }
    if (!opened.length) return null;
    return () => {
      for (const { reg, holders } of opened) {
        try {
          vm.setGameField(REG, "frozen", "Z", reg, 1);
          // Constructed but never registered objects keep their map (dropping it would fail them later).
          if (holders) {
            const m = vm.getGameField(REG, "unregisteredIntrusiveHolders", "Ljava/util/Map;", reg);
            if (m !== null && !(vm.callVirtual(m, "size", "()I", []) as number)) vm.setGameField(REG, "unregisteredIntrusiveHolders", "Ljava/util/Map;", reg, null);
          }
        } catch {
          // best effort
        }
      }
    };
  }

  /** Runs one "main"/"client" entrypoint: `method` on its object, or the named method ("Class::method"). */
  private runEntrypoint(mod: ModState, ep: EntrypointRef, method: string): void {
    const close = this.openRegistries(mod);
    try {
      this.runEntrypointNow(mod, ep, method);
    } finally {
      close?.();
    }
  }

  private runEntrypointNow(mod: ModState, ep: EntrypointRef, method: string): void {
    const [cls, member] = ep.value.split("::");
    const internal = cls.replace(/\./g, "/");
    if (!member) {
      mod.vm.invokeTop(this.entrypointObject(mod, ep), method, "()V", []);
      return;
    }
    const cf = mod.vm.modClass(internal)?.cf;
    const m = cf?.methods.find((x) => x.name === member && x.desc === "()V");
    if (m && m.access & ACC.STATIC) {
      mod.vm.call(internal, member, "()V", undefined, []);
      return;
    }
    if (cf?.fields.some((f) => f.name === member && f.access & ACC.STATIC)) {
      mod.vm.invokeTop(mod.vm.getStaticField(internal, member), method, "()V", []);
      return;
    }
    // An instance method: on the Kotlin object, or on a new instance (Fabric's default adapter).
    mod.vm.invokeTop(this.kotlinObject(mod, ep, internal) ?? mod.vm.newInstance(internal), member, "()V", []);
  }

  // ------------------------------------------------------------------------------------------
  // Calling handlers

  private bindingsFor(id: number): Binding[] {
    const list = this.byHook.get(id);
    return list ? list.filter((b) => this.live(b)) : [];
  }

  /** A binding that runs: its mod is active, it wasn't switched off, and it doesn't replace a game call after the mod's setup failed. */
  private live(b: Binding): boolean {
    return this.on(b.mod) && !b.off && !(b.mod.setupFailed && REPLACING_ROLES.has(b.role));
  }

  /** A mod whose handlers run: active, and not waiting for its batch's entrypoints (awaitingInit). */
  private on(m: ModState): boolean {
    return m.status === "active" && !m.awaitingInit;
  }

  /**
   * A mod whose entrypoint failed (run 47451603696: Puzzle's splash setup threw half way; its
   * @WrapOperation on the loading screen's logo blit then drew with objects that were never made and
   * the game died in Render Frame). Its call replacements and changes are switched off, once, logged.
   */
  private setupFailed(mod: ModState): void {
    if (mod.setupFailed) return;
    mod.setupFailed = true;
    const off = [...this.byHook.values()].flat().filter((b) => b.mod === mod && REPLACING_ROLES.has(b.role));
    if (off.length) {
      const names = [...new Set(off.map((b) => b.handler.name))];
      this.log(mod, `limit: its setup failed, so ${off.length} hook(s) that replace or change game calls are off and the game makes its own calls (${names.slice(0, 4).join(", ")}${names.length > 4 ? ", ..." : ""})`);
    }
    this.refreshActive();
  }

  /** Run mod code outside a mixin binding (event listeners) with the same accounting and strikes. */
  private guardMod(mod: ModState, where: string, run: () => unknown): void {
    if (mod.status !== "active" || this.offWhere.get(mod)?.has(where)) return;
    const t0 = this.now();
    const g0 = this.gameMs;
    try {
      run();
    } catch (err) {
      this.strike(mod, err, where);
    } finally {
      const dt = this.now() - t0 - (this.gameMs - g0);
      mod.calls++;
      mod.totalMs += dt;
      mod.frameMs += dt;
    }
  }

  // ------------------------------------------------------------------------------------------
  // Client commands (Fabric's ClientCommandRegistrationCallback)

  private commandDispatcher: HostRef | null = null;
  private commandSourceObj: { source: JClientCommandSource; vm: Interp } | null = null;

  /** Whether an active mod registered client commands (the game then asks before sending a command). */
  hasClientCommands(): boolean {
    const e = this.fabricEvents.get(`${CLIENT_COMMANDS_CB}.EVENT`);
    return !!e?.listeners.some((l) => this.mods.some((m) => m.id === l.modId && m.status === "active"));
  }

  /** The game made its client command dispatcher: each mod registers its commands into it. */
  registerClientCommands(dispatcher: HostRef, buildContext: HostRef | null = null): void {
    this.commandDispatcher = dispatcher;
    const key = `${CLIENT_COMMANDS_CB}.EVENT`;
    const e = this.fabricEvents.get(key);
    if (!e?.builtin) return;
    for (const l of e.listeners) {
      const m = this.mods.find((x) => x.id === l.modId);
      if (!m || m.status !== "active") continue;
      // registryAccess: the world's CommandBuildContext when the game passed one (item/block arguments need it).
      this.guardMod(m, "client commands", () => callListener(l.vm, l.fn, e.builtin!, [dispatcher, buildContext]));
    }
  }

  /** What client commands run with (FabricClientCommandSource), and an interpreter to hand it to the game. */
  commandSource(chat: (component: unknown, error: boolean) => void): { source: JClientCommandSource; vm: Interp } | null {
    if (this.commandSourceObj) return this.commandSourceObj;
    const e = this.fabricEvents.get(`${CLIENT_COMMANDS_CB}.EVENT`);
    const vm = e?.listeners.find((l) => this.mods.some((m) => m.id === l.modId && m.status === "active"))?.vm as Interp | undefined;
    if (!vm) return null;
    return (this.commandSourceObj = { source: new JClientCommandSource(chat), vm });
  }

  /** Whether an active mod has its own settings screen (a Mod Menu "modmenu" entrypoint). */
  private readonly hasConfigCache = new WeakMap<ModState, boolean>();

  /**
   * Whether a mod has its own settings screen: a Mod Menu entrypoint that overrides
   * getModConfigScreenFactory. JamLib's only provides screens for other mods
   * (getProvidedConfigScreenFactories), so its "settings" button opened nothing (HANDOFF §8.6).
   */
  hasConfigScreen(id: string): boolean {
    const mod = this.mods.find((m) => m.id === id && m.status === "active");
    if (!mod) return false;
    const eps = this.entrypoints.get(mod)?.modmenu ?? [];
    if (!eps.length) return false;
    const cached = this.hasConfigCache.get(mod);
    if (cached !== undefined) return cached;
    const desc = "()Lcom/terraformersmc/modmenu/api/ConfigScreenFactory;";
    let yes = false;
    for (const ep of eps) {
      try {
        const api = this.entrypointObject(mod, ep);
        if (api instanceof JObject && mod.vm.modImplements(api, "getModConfigScreenFactory", desc)) yes = true;
      } catch {
        yes = true; // let the button show it: opening reports the error
      }
    }
    this.hasConfigCache.set(mod, yes);
    return yes;
  }

  /**
   * A mod's settings screen, the way Mod Menu gets it: ModMenuApi.getModConfigScreenFactory()
   * .create(parent). Returns the mod's screen object (its peer is what the game shows), or null.
   */
  configScreen(id: string, parent: unknown): unknown {
    const mod = this.mods.find((m) => m.id === id && m.status === "active");
    if (!mod) return null;
    let out: unknown = null;
    const API = "com/terraformersmc/modmenu/api/ModMenuApi";
    const FACTORY = "com/terraformersmc/modmenu/api/ConfigScreenFactory";
    const SCREEN = "Lnet/minecraft/client/gui/screens/Screen;";
    this.guardMod(mod, "config screen", () => {
      for (const ep of this.entrypoints.get(mod)?.modmenu ?? []) {
        const api = this.entrypointObject(mod, ep);
        const getter = "getModConfigScreenFactory";
        const gdesc = `()L${FACTORY};`;
        if (!(api instanceof JObject) || !mod.vm.modImplements(api, getter, gdesc)) continue;
        const factory = mod.vm.peerInvoke(api, API, getter, gdesc, []);
        if (factory === null || factory === undefined) continue;
        const screen = mod.vm.peerInvoke(factory, FACTORY, "create", `(${SCREEN})${SCREEN}`, [parent]);
        if (screen !== null && screen !== undefined) {
          out = screen;
          return;
        }
      }
    });
    return out;
  }

  /**
   * The game calling a mod object's method through its peer (a mod screen's render, a button
   * callback): same accounting and strikes; a failing or switched-off mod gets the game's own code.
   */
  runFor<T>(vm: unknown, where: string, run: () => T, fallback: () => T): T {
    const mod = this.mods.find((m) => m.vm === vm);
    if (!mod) return fallback();
    if (mod.status !== "active" || this.offWhere.get(mod)?.has(where)) return fallback();
    const t0 = this.now();
    let ok = false;
    let out: T | undefined;
    try {
      out = run();
      ok = true;
    } catch (err) {
      this.strike(mod, err, where);
    } finally {
      const dt = this.now() - t0;
      mod.calls++;
      mod.totalMs += dt;
      mod.frameMs += dt;
    }
    return ok ? (out as T) : fallback();
  }

  /**
   * The interpreter of the handler that ran last (started or finished): values the hook glue hands
   * the game after a fire* call (or to an original call from inside a wrapper) came from it, and
   * converting a mod collection or object needs it (handles.ts unwrapValue).
   */
  private valueVm: Interp | null = null;
  /** Listeners and peer callbacks switched off by partial loading, per mod. */
  private readonly offWhere = new WeakMap<ModState, Set<string>>();

  /**
   * Turns a handler's value into a game value (convert gets the interpreter that made it). A value
   * the game can't take strikes that mod and gives the fallback (usually the game's own value), so
   * the game never receives an interpreter object, a wrong handle or a half-converted value: in the
   * Wasm build that would be a null the game didn't expect (§8.0) or a trap.
   */
  toGame<T>(where: string, convert: (vm: Interp | undefined) => T, fallback: () => T): T {
    const vm = this.valueVm ?? undefined;
    try {
      return convert(vm);
    } catch (err) {
      const mod = vm && this.mods.find((m) => m.vm === vm);
      if (mod) this.strike(mod, err, where);
      else console.warn(`[modlab] ${where}: ${err instanceof Error ? err.message : String(err)}`);
      return fallback();
    }
  }

  /** Run one handler; on any engine error strike the mod and return the fail-open fallback. */
  private guard<T>(b: Binding, run: () => T, fallback: () => T): T {
    const t0 = this.now();
    const g0 = this.gameMs;
    let ok = false;
    let out: T | undefined;
    this.valueVm = b.mod.vm;
    try {
      out = run();
      ok = true;
    } catch (err) {
      const where = `${b.mixin}.${b.handler.name}`;
      if (this.missingMember(err)) {
        // Partial loading: this handler alone goes off (the game's own behaviour there), no strike.
        b.off = true;
        this.partOffAt(b.mod, err, where);
        this.refreshActive();
      } else this.strike(b.mod, err, where);
    } finally {
      this.valueVm = b.mod.vm; // a nested handler (a wrapped operation) may have run in another mod
      const dt = this.now() - t0 - (this.gameMs - g0);
      b.mod.calls++;
      b.mod.totalMs += dt;
      b.mod.frameMs += dt;
    }
    return ok ? (out as T) : fallback();
  }

  /** A binding's extra handler arguments: enclosing arguments (a prefix, or picked) and locals. */
  private extra(b: Binding, enclosing: unknown[], locals: unknown[]): unknown[] {
    if (!b.extras) return b.enclosing ? enclosing.slice(0, b.enclosing) : [];
    return b.extras.map((x) => {
      if (x.from === "share") {
        // Kept per mod across calls (the game is single-threaded; MixinExtras makes one per call of
        // the target, so a handler that reads before any write sees the last call's value here).
        const shares = (b.mod.shares ??= new Map<string, JLocalRef>());
        let r = shares.get(x.key!);
        if (!r) shares.set(x.key!, (r = new JLocalRef(x.init ?? null, () => {})));
        return r;
      }
      const v = x.from === "enc" ? enclosing[x.i] : x.from === "none" ? null : locals[x.i];
      // MixinExtras LocalRef: reads work; a write can't reach the game's local here (a limit, logged).
      return x.ref ? new JLocalRef(v, () => this.log(b.mod, `limit: ${b.handler.name} wrote a local through a LocalRef; the game's local keeps its value`)) : v;
    });
  }

  private invoke(b: Binding, self: HostRef | null, args: unknown[]): unknown {
    return b.mod.vm.call(b.mixin, b.handler.name, b.handler.desc, b.isStatic ? undefined : self, args);
  }

  // ------------------------------------------------------------------------------------------
  // HEAD / RETURN / TAIL

  /**
   * Hook sites made at run time (live weaving: src/weave/sites.ts) instead of by the build. They join
   * the table, so mods loaded afterwards bind to them as to compiled hooks. Ids must be new.
   */
  addHooks(decls: HookDecl[]): void {
    for (const h of decls) {
      if (this.hooks.has(h.id)) throw new HostError("INTERNAL", `hook ${h.id} already exists`);
      this.hooks.set(h.id, h);
      this.opts.table.hooks.push(h);
      if (h.at === "HEAD" || h.at === "TAIL" || h.at === "RETURN") {
        const at = h.at === "HEAD" ? "HEAD" : "TAIL";
        const keys = eventsForHook(h.owner, h.method, at);
        if (keys.length) this.eventHooks.set(h.id, keys.map((key) => ({ key, at })));
      }
    }
  }

  fire(hookId: number, self: HostRef | null, args: unknown[], ret?: unknown): FireResult {
    this.valueVm = null; // values handed back belong to this hook's handlers only (not an earlier hook's mod)
    const hook = this.hooks.get(hookId)!;
    const events = this.eventHooks.has(hookId);
    if (events && hook.at === "HEAD") this.fireEvents(hookId, "HEAD", self, args);
    const r = this.fireBindings(hookId, hook, self, args, ret);
    if (events && hook.at !== "HEAD" && !r.cancel) this.fireEvents(hookId, "TAIL", self, args, r.value);
    return r;
  }

  private fireBindings(hookId: number, hook: HookDecl, self: HostRef | null, args: unknown[], ret?: unknown): FireResult {
    let value = ret;
    const list = this.bindingsFor(hookId);
    if (!list.length) return { cancel: false, value };
    const targetRet = parseMethodDesc(descOf(hook.method)).ret;
    for (const b of list) {
      if (!this.on(b.mod)) continue;
      if (b.role === "modifyReturnValue") {
        const v = value;
        value = this.guard(b, () => this.invoke(b, self, [v, ...this.extra(b, args, [])]), () => v);
        continue;
      }
      const returnable = targetRet !== "V";
      const ci = new JCallbackInfo(b.handler.name, hook.cancellable === true && b.cancellable, returnable);
      if (returnable && hook.at !== "HEAD") ci.rv = box(targetRet, value);
      this.guard(b, () => this.invoke(b, self, [...(b.noArgs ? [] : args), ci, ...this.extra(b, args, [])]), () => undefined);
      if (ci.cancelled) {
        if (returnable) value = cancelReturn(targetRet, ci.rv, b.mod.vm);
        return { cancel: true, value };
      }
    }
    return { cancel: false, value };
  }

  // ------------------------------------------------------------------------------------------
  // INVOKE (call sites)

  /**
   * Order, for one execution of the call:
   *   @Inject(shift BEFORE) -> @ModifyReceiver -> @ModifyArg/@ModifyArgs -> @WrapWithCondition
   *   -> [@WrapOperation chain (first applied = innermost) around @Redirect or the original call]
   *   -> @ModifyExpressionValue -> @Inject(shift AFTER)
   * Within each step, priority then load order.
   */
  fireCall(hookId: number, self: HostRef | null, receiver: unknown, args: unknown[], enclosing: unknown[], original: (receiver: unknown, args: unknown[]) => unknown, locals: unknown[] = []): CallResult {
    this.valueVm = null;
    const list = this.bindingsFor(hookId);
    if (!list.length) return { value: original(receiver, args), cancel: false };
    // The game's own call: its value is nobody's (nested hooks it fires may have run other mods).
    const game = original;
    original = (r, xs) => {
      const v = game(r, xs);
      this.valueVm = null;
      return v;
    };
    const hook = this.hooks.get(hookId)!;
    const target = callShape(hook);
    const tsig = parseMethodDesc(target.desc);
    const esig = parseMethodDesc(descOf(hook.method));
    const hasRecv = !target.static;
    const recvDesc = `L${target.owner};`;
    const enc = (b: Binding) => this.extra(b, enclosing, locals);
    const of = (...roles: Role[]) => list.filter((b) => roles.includes(b.role));

    const injects = (role: "injectBefore" | "injectAfter"): CallResult | null => {
      for (const b of of(role)) {
        if (!this.on(b.mod)) continue;
        const ci = new JCallbackInfo(b.handler.name, hook.cancellable === true && b.cancellable, esig.ret !== "V");
        this.guard(b, () => this.invoke(b, self, [...(b.noArgs ? [] : enclosing), ci, ...enc(b)]), () => undefined);
        if (ci.cancelled) return { value: undefined, cancel: true, cancelValue: esig.ret === "V" ? undefined : cancelReturn(esig.ret, ci.rv, b.mod.vm) };
      }
      return null;
    };

    const before = injects("injectBefore");
    if (before) return before;

    let recv = receiver;
    for (const b of of("modifyReceiver")) {
      const r0 = recv;
      recv = this.guard(b, () => this.invoke(b, self, [r0, ...args, ...enc(b)]), () => r0);
    }

    let a = [...args];
    for (const b of of("modifyArg", "modifyArgs")) {
      if (b.role === "modifyArgs") {
        const view = new JArgs([...a], tsig.params);
        if (this.guard(b, () => (this.invoke(b, self, [view, ...enc(b)]), true), () => false)) a = view.values;
      } else {
        const i = b.argIndex!;
        const old = a[i];
        const input = b.fullArgs ? [...a, ...enc(b)] : [old, ...enc(b)];
        a[i] = this.guard(b, () => this.invoke(b, self, input), () => old);
      }
    }

    let run = true;
    for (const b of of("wrapWithCondition")) {
      if (!this.guard(b, () => this.invoke(b, self, [...(hasRecv ? [recv] : []), ...a, ...enc(b)]) !== 0, () => true)) {
        run = false;
        break;
      }
    }

    let value: unknown = tsig.ret === "V" ? undefined : defaultValue(tsig.ret);
    if (run) {
      const redirect = of("redirect")[0];
      let core: (r: unknown, xs: unknown[]) => unknown = redirect
        ? (r, xs) => this.guard(redirect, () => this.invoke(redirect, self, [...(hasRecv ? [r] : []), ...xs, ...enc(redirect)]), () => original(r, xs))
        : original;
      for (const w of of("wrapOperation")) {
        const inner = core;
        core = (r, xs) => {
          // A wrapper that already ran the original and then failed: the game gets that result; the
          // original (a click, a screen change) never runs twice (run 47328598759's Create New World).
          let ran = false;
          let result: unknown;
          return this.guard(
            w,
            () => {
              const given = [...(hasRecv ? [r] : []), ...xs];
              const descs = [...(hasRecv ? [recvDesc] : []), ...tsig.params];
              const op = new JOperation((all0) => {
                const all = this.keepGameArgs(w, hookId, all0, given, descs);
                ran = true;
                return (result = this.asGame(() => (hasRecv ? inner(all[0], all.slice(1)) : inner(null, all))));
              }, descs, tsig.ret);
              return this.invoke(w, self, [...(hasRecv ? [r] : []), ...xs, op, ...enc(w)]);
            },
            () => (ran ? result : inner(r, xs)),
          );
        };
      }
      value = core(recv, a);
    }

    for (const b of of("modifyExpressionValue")) {
      const v = value;
      value = this.guard(b, () => this.invoke(b, self, [v, ...enc(b)]), () => v);
    }

    return injects("injectAfter") ?? { value, cancel: false };
  }

  private readonly nullArgWarned = new Set<string>();

  /**
   * A @WrapOperation that hands the game's call a null object where the game gave a real one: on the
   * JVM the mod passes its own object there (a render pipeline, a texture id); here it is null only
   * because the mod's setup failed earlier (a strike in its entrypoint). The game would take the null
   * and fail later, outside the mod's call (a render-frame NullPointerException that ends the game:
   * Puzzle's splash screen, run 47433261755). The game's own value is kept instead, logged once (a limit).
   */
  private keepGameArgs(b: Binding, hookId: number, all: unknown[], given: unknown[], descs: string[]): unknown[] {
    let out = all;
    for (let i = 0; i < descs.length && i < all.length; i++) {
      const d = descs[i];
      if ((d[0] !== "L" && d[0] !== "[") || (all[i] !== null && all[i] !== undefined) || given[i] === null || given[i] === undefined) continue;
      if (out === all) out = [...all];
      out[i] = given[i];
      const key = `${b.mod.id}|${hookId}|${i}`;
      if (!this.nullArgWarned.has(key)) {
        this.nullArgWarned.add(key);
        this.log(b.mod, `limit: ${b.handler.name} passed null for argument ${i} (${d}) of the game's call; the game's own value is used (the mod's object was never made here)`);
      }
    }
    return out;
  }

  /**
   * Split call site, before the game's own call (made in Java): @Inject before it. A cancel returns from
   * the enclosing method (cancelValue: its return value).
   */
  /**
   * Split call site, before the game's own call: @Inject before it, then @WrapWithCondition on a void
   * call (`skip`: a condition said no, so the game leaves the call out). The game makes the call itself.
   */
  fireCallPre(hookId: number, self: HostRef | null, enclosing: unknown[], locals: unknown[] = [], receiver: unknown = null, args: unknown[] = []): { cancel: boolean; cancelValue?: unknown; skip?: boolean } {
    this.valueVm = null;
    const hook = this.hooks.get(hookId)!;
    const esig = parseMethodDesc(descOf(hook.method));
    const list = this.bindingsFor(hookId);
    for (const b of list) {
      if (b.role !== "injectBefore" || !this.on(b.mod)) continue;
      const ci = new JCallbackInfo(b.handler.name, hook.cancellable === true && b.cancellable, esig.ret !== "V");
      this.guard(b, () => this.invoke(b, self, [...(b.noArgs ? [] : enclosing), ci, ...this.extra(b, enclosing, locals)]), () => undefined);
      if (ci.cancelled) return { cancel: true, cancelValue: esig.ret === "V" ? undefined : cancelReturn(esig.ret, ci.rv, b.mod.vm) };
    }
    const hasRecv = !callShape(hook).static;
    for (const b of list) {
      if (b.role !== "wrapWithCondition" || !this.on(b.mod)) continue;
      if (!this.guard(b, () => this.invoke(b, self, [...(hasRecv ? [receiver] : []), ...args, ...this.extra(b, enclosing, locals)]) !== 0, () => true)) return { cancel: false, skip: true };
    }
    return { cancel: false };
  }

  /** Split call site, after the game's own call: @ModifyExpressionValue on its value, then @Inject after it. */
  fireCallPost(hookId: number, self: HostRef | null, value: unknown, enclosing: unknown[], locals: unknown[] = []): CallResult {
    this.valueVm = null;
    const hook = this.hooks.get(hookId)!;
    const esig = parseMethodDesc(descOf(hook.method));
    let v = value;
    const list = this.bindingsFor(hookId);
    for (const b of list) {
      if (b.role !== "modifyExpressionValue" || !this.on(b.mod)) continue;
      const old = v;
      v = this.guard(b, () => this.invoke(b, self, [old, ...this.extra(b, enclosing, locals)]), () => old);
    }
    for (const b of list) {
      if (b.role !== "injectAfter" || !this.on(b.mod)) continue;
      const ci = new JCallbackInfo(b.handler.name, hook.cancellable === true && b.cancellable, esig.ret !== "V");
      this.guard(b, () => this.invoke(b, self, [...(b.noArgs ? [] : enclosing), ci, ...this.extra(b, enclosing, locals)]), () => undefined);
      if (ci.cancelled) return { value: undefined, cancel: true, cancelValue: esig.ret === "V" ? undefined : cancelReturn(esig.ret, ci.rv, b.mod.vm) };
    }
    return { value: v, cancel: false };
  }

  // ------------------------------------------------------------------------------------------
  // CONSTANT / ARG / METHOD

  fireConst(hookId: number, self: HostRef | null, value: unknown, enclosing: unknown[], locals: unknown[] = []): unknown {
    this.valueVm = null;
    let v = value;
    for (const b of this.bindingsFor(hookId)) {
      if (b.role === "inject") {
        // @Inject at CONSTANT: runs before the constant is used; the value isn't changed. A cancel can't
        // return from the game method here: it is ignored and logged (a limit).
        if (!this.on(b.mod)) continue;
        const ci = new JCallbackInfo(b.handler.name, b.cancellable, parseMethodDesc(descOf(this.hooks.get(hookId)!.method)).ret !== "V");
        this.guard(b, () => this.invoke(b, self, [...(b.noArgs ? [] : enclosing), ci, ...this.extra(b, enclosing, locals)]), () => undefined);
        if (ci.cancelled) this.log(b.mod, `limit: ${b.handler.name} cancelled at a constant; ignored (the game method can't return there)`);
        continue;
      }
      const old = v;
      v = sameKind(old, this.guard(b, () => this.invoke(b, self, [old, ...this.extra(b, enclosing, locals)]), () => old));
    }
    return v;
  }

  fireArg(hookId: number, self: HostRef | null, value: unknown, enclosing: unknown[]): unknown {
    return this.fireConst(hookId, self, value, enclosing);
  }

  /** @Overwrite replaces the body (highest priority wins); @WrapMethod chains around it (first applied = innermost). */
  fireMethod(hookId: number, self: HostRef | null, args: unknown[], original: (args: unknown[]) => unknown): unknown {
    this.valueVm = null;
    const list = this.bindingsFor(hookId);
    if (!list.length) return original(args);
    const hook = this.hooks.get(hookId)!;
    const esig = parseMethodDesc(descOf(hook.method));
    const ow = list.filter((b) => b.role === "overwrite").at(-1);
    let core: (xs: unknown[]) => unknown = ow ? (xs) => this.guard(ow, () => this.invoke(ow, self, xs), () => original(xs)) : original;
    for (const w of list.filter((b) => b.role === "wrapMethod")) {
      const inner = core;
      core = (xs) => {
        let ran = false;
        let result: unknown;
        return this.guard(w, () => this.invoke(w, self, [...xs, new JOperation((all) => ((ran = true), (result = this.asGame(() => inner(all)))), esig.params, esig.ret)]), () => (ran ? result : inner(xs)));
      };
    }
    return core(args);
  }

  // ------------------------------------------------------------------------------------------
  // Frames, control

  private frameStart = -1;

  /**
   * Time spent in the game's own work that a mod's handler asked for (a wrapped operation's original
   * call, a @WrapMethod's inner body): the game would have done it anyway, so it isn't the mod's frame
   * time (run 49198757832: Entity Culling, Gamma Utils, Zoomify, Resourceful Lib, Drippy Loading Screen
   * struck "over the 1 ms frame budget" with the game's own rendering inside their wrappers).
   */
  private gameMs = 0;
  private asGame<T>(fn: () => T): T {
    const t0 = this.now();
    try {
      return fn();
    } finally {
      this.gameMs += this.now() - t0;
    }
  }

  /** Call at the start of each frame. */
  beginFrame(): void {
    for (const m of this.mods) m.frameMs = 0;
    this.frameStart = this.now();
  }

  /**
   * Call at the end of each frame: enforces the per-mod frame budget. A browser frame can span many
   * game ticks when the page is slow (CI, a busy device), so a mod is over budget only if it also
   * took more than a quarter of the real time that passed.
   */
  endFrame(): void {
    const budget = this.opts.frameBudgetMs ?? 1;
    const limit = this.opts.slowFramesToStrike ?? 60;
    const elapsed = this.frameStart >= 0 ? this.now() - this.frameStart : 0;
    const allowed = Math.max(budget, elapsed * 0.25);
    for (const m of this.mods) {
      if (m.status !== "active") continue;
      if (m.frameMs > allowed) {
        if (++m.slowFrames >= limit) {
          m.slowFrames = 0;
          this.strike(m, new HostError("BUDGET", `over the ${budget} ms frame budget for ${limit} frames in a row`), "frame budget");
        }
      } else {
        m.slowFrames = 0;
      }
    }
  }

  /** A game object went away: drop fields mixins attached to it. */
  forget(key: string | number): void {
    for (const m of this.mods) m.vm.forget(key);
  }

  setEnabled(id: string, on: boolean): boolean {
    if (!on) this.waiting.delete(id); // switched off while waiting for a dependency: stop waiting
    const mod = this.mods.find((m) => m.id === id && m.status !== "rejected");
    if (!mod) return false;
    if (on && mod.status === "disabled") {
      const pending = this.pending.get(mod);
      if (pending) {
        this.pending.delete(mod);
        mod.strikes = 0;
        this.activate(mod, pending);
        return true;
      }
      mod.status = "active";
      mod.strikes = 0;
      mod.reason = "re-enabled";
    } else if (!on && mod.status === "active") {
      mod.status = "disabled";
      mod.reason = "disabled by player";
    }
    this.refreshActive();
    return true;
  }

  /** A call to a game member this build doesn't expose, with partial loading on. */
  private missingMember(err: unknown): boolean {
    if (this.opts.partial === false || !(err instanceof HostError)) return false;
    if (err.code === "UNSUPPORTED") return /is not (exposed by|readable in|writable in|available in) this build|is not available$/.test(err.message);
    // Native code the mod didn't catch the failure of (UnsatisfiedLinkError / NoClassDefFoundError).
    return err.code === "UNCAUGHT" && /java\.lang\.(UnsatisfiedLinkError|NoClassDefFoundError)/.test(err.message);
  }

  /** Records a part switched off at run time (once per place), without a strike. */
  private partOffAt(mod: ModState, err: unknown, where: string): void {
    const what = err instanceof HostError ? (err.symbol ?? err.message) : String(err);
    const label = `${shortName(where)} (needs ${String(what).replace(/\//g, ".")})`;
    if (mod.partsOff?.includes(label)) return;
    partOff(mod, label);
    this.event(mod, "log", `part off: ${where}: ${err instanceof Error ? err.message : String(err)}`);
    if (ALL_OR_NOTHING.has(mod.id) && mod.status === "active") {
      mod.status = "disabled";
      mod.reason = `its parts only work together and ${label} is off`;
      this.event(mod, "disabled", mod.reason);
      this.refreshActive();
    }
  }

  private strike(mod: ModState, err: unknown, where: string): void {
    if (this.missingMember(err) && !where.startsWith("entrypoint ")) {
      // Listeners and peer callbacks: the part is off; it stays off for the session (offWhere).
      this.partOffAt(mod, err, where);
      (this.offWhere.get(mod) ?? this.offWhere.set(mod, new Set()).get(mod)!).add(where);
      return;
    }
    // A Java exception that got here without passing a top-level call is the mod's own, uncaught.
    const code = err instanceof HostError ? err.code : err instanceof JavaThrow ? "UNCAUGHT" : "INTERNAL";
    const trace = err instanceof HostError || err instanceof JavaThrow ? err.trace : [];
    const jmsg = err instanceof JavaThrow ? err.obj.fields.get("@message") : undefined;
    const text = err instanceof JavaThrow ? `uncaught ${err.obj.cls.name.replace(/\//g, ".")}${jmsg != null ? `: ${String(jmsg)}` : ""}` : err instanceof Error ? err.message : String(err);
    const message = text + (trace.length ? ` (at ${trace.slice(0, 4).join(" < ")})` : "");
    mod.strikes++;
    mod.errors.push({ code, message, where });
    if (mod.errors.length > 20) mod.errors.shift();
    this.event(mod, "strike", `${code} in ${where}: ${message}`);
    if (mod.strikes >= (this.opts.strikeLimit ?? 3) && mod.status === "active") {
      mod.status = "disabled";
      mod.reason = `disabled after ${mod.strikes} strikes (last: ${code})`;
      this.event(mod, "disabled", mod.reason);
      this.refreshActive();
    }
  }

  private refreshActive(): void {
    const next = new Set<number>();
    for (const [id, list] of this.byHook) if (list.some((b) => this.live(b))) next.add(id);
    for (const [id, evs] of this.eventHooks) {
      const live = evs.some(({ key }) => this.fabricEvents.get(key)?.listeners.some((l) => this.mods.some((m) => m.id === l.modId && m.status === "active")));
      if (live) next.add(id);
    }
    // Split call sites: every live binding injects before/after or modifies the value (no handler needs
    // the original inside the page). A call that suspends (TeaVM async) must not run under a JS frame.
    const split = new Set<number>();
    for (const id of next) {
      const hook = this.hooks.get(id);
      if (!hook || !hook.target || !(hook.at === "INVOKE" || hook.at === "FIELD" || hook.at === "NEW")) continue;
      const live = (this.byHook.get(id) ?? []).filter((b) => this.live(b));
      // @WrapWithCondition only on void calls (the game leaves the call out when a condition says no).
      const voidCall = parseMethodDesc(callShape(hook).desc).ret === "V";
      if (live.length && live.every((b) => SPLIT_ROLES.has(b.role) || (voidCall && b.role === "wrapWithCondition"))) split.add(id);
    }
    const same = (a: Set<number>, b: Set<number>) => a.size === b.size && [...a].every((x) => b.has(x));
    const changed = !same(next, this.active) || !same(split, this.split);
    this.active = next;
    this.split = split;
    if (changed) this.opts.onHooksChanged?.(next, split);
  }

  /** Per mod: lines seen in the current window (text -> count) and lines held back (HANDOFF §8.5). */
  private readonly logWindows = new WeakMap<ModState, { start: number; total: number; lines: Map<string, number>; held: number }>();

  /**
   * A mod's log line. A mod that logs the same line every frame (Advancement Plaques: 1,466 times in
   * one run) would bury the console and cost time: within a 10 s window the same line shows at most
   * LOG_REPEAT times and a mod at most LOG_BURST lines; the rest are counted and summed up in one line
   * when the window ends.
   */
  private log(mod: ModState, text: string): void {
    const now = this.now();
    let w = this.logWindows.get(mod);
    if (!w || now - w.start >= LOG_WINDOW_MS) {
      if (w && w.held) this.emitLog(mod, `(${w.held} more log line(s) held back in ${LOG_WINDOW_MS / 1000} s: repeated or too many)`);
      this.logWindows.set(mod, (w = { start: now, total: 0, lines: new Map(), held: 0 }));
    }
    const n = (w.lines.get(text) ?? 0) + 1;
    if (w.lines.size < 1000 || w.lines.has(text)) w.lines.set(text, n);
    if (n > LOG_REPEAT || w.total >= LOG_BURST) {
      w.held++;
      return;
    }
    w.total++; // lines shown: held-back copies don't use up the burst
    if (n === LOG_REPEAT) text += ` (repeated ${LOG_REPEAT} times; holding back more copies for a while)`;
    this.emitLog(mod, text);
  }

  private emitLog(mod: ModState, text: string): void {
    mod.log.push(text);
    if (mod.log.length > LOG_LIMIT) mod.log.shift();
    this.event(mod, "log", text);
  }

  private event(mod: ModState, type: "loaded" | "rejected" | "strike" | "disabled" | "log", detail: string): void {
    this.opts.onEvent?.({ mod: mod.id, type, detail });
  }
}

/** Roles a split call site can run (none of them needs the original call inside the page). */
const SPLIT_ROLES: ReadonlySet<Role> = new Set<Role>(["injectBefore", "injectAfter", "modifyExpressionValue"]);
/**
 * Calls seen to suspend the game's fiber (TeaVM async) when run from a page frame; plus the hook
 * table's own list ("suspends": call targets, "Lowner;name(desc)"), when the build provides one.
 */
const SUSPENDING_CALLS: ReadonlySet<string> = new Set([
  "Lnet/minecraft/client/Minecraft;renderFrame(Z)V",
  "Lnet/minecraft/client/Options;save()V",
]);
/**
 * Calls by name (any descriptor): a screen's click or key press can start a world, which waits for the
 * browser. Under a page frame (architectury's MouseHandler @WrapOperation on Screen.mouseClicked) the
 * original came back empty, the handler threw, and the game trapped on the value: no shard reached a
 * world (runs 48468515039, 48533115965).
 */
const SUSPENDING_NAMES: readonly string[] = ["Lnet/minecraft/client/gui/screens/Screen;mouseClicked(", "Lnet/minecraft/client/gui/screens/Screen;keyPressed(", "Lnet/minecraft/client/gui/screens/Screen;mouseReleased("];
function suspends(target: string, table: HookTable): boolean {
  return SUSPENDING_CALLS.has(target) || SUSPENDING_NAMES.some((p) => target.startsWith(p)) || (table.suspends ?? []).includes(target);
}
/**
 * The value a cancelled hook returns from a method of type `desc`. A cancel with no return value set
 * returns the default, as Mixin's getReturnValueZ/I/... do: false/0 for primitives, null for objects
 * (WaveyCapes cancels LivingEntityRenderer.addLayer, a boolean method, with ci.cancel(): unboxing the
 * missing value threw NullPointerException outside the mod's guard and the game failed to create its
 * avatar models, run 47565209156).
 */
export function cancelReturn(desc: string, rv: unknown, vm: Interp): unknown {
  if (rv === null || rv === undefined) return desc.length === 1 ? defaultValue(desc) : null;
  return unbox(desc, rv, vm);
}

/**
 * Why a mod whose entrypoint failed can't run at all (it is turned off rather than left half set up),
 * or null when it can keep going with its setup incomplete. Runs 47451603696: Advancement Plaques'
 * config needs sun.misc.Unsafe (blocked), then threw NullPointerException every frame; the compasses
 * make their items after the game's registries are closed.
 */
export function setupStopReason(err: unknown): string | null {
  if (err instanceof HostError && err.code === "SECURITY") {
    const what = /blocked: ([^ (]+)/.exec(err.message)?.[1] ?? "something";
    const plain = /the player's account/.test(err.message)
      ? "access to the player's account"
      : /Unsafe|getDeclared|reflect|MethodHandle|Lookup|setAccessible/.test(what)
      ? "reflection into Java or the game"
      : /Process/.test(what)
        ? "starting programs"
        : /System\.exit|Runtime\.(exit|halt)/.test(what)
          ? "closing the game"
          : what;
    return `turned off: its setup needs ${plain} (${what}), which live mods block for safety`;
  }
  const text = err instanceof JavaThrow ? String(err.obj.fields.get("@message") ?? "") : err instanceof Error ? err.message : "";
  if (/intrusive holders|registry is already frozen|Registry is already frozen/i.test(text)) return "turned off: it adds items or blocks, which live mods can't add to a running game yet";
  return null;
}

/** Roles that replace a game call or change what it gets or gives (off when the mod's setup failed). */
const REPLACING_ROLES: ReadonlySet<Role> = new Set<Role>(["redirect", "wrapOperation", "wrapMethod", "overwrite", "modifyArg", "modifyArgs", "modifyReceiver", "wrapWithCondition", "modifyExpressionValue", "modifyReturnValue", "modifyVariable", "modifyConstant"]);

// ---------------------------------------------------------------------------------------------
// Binding helpers

/** The handler needs locals this (compiled) hook doesn't pass: shaping it says so. */
function lacksLocals(inj: Injector, hook: HookDecl, at: AtSpec | null): boolean {
  try {
    shapeOf(roleOf(inj, hook, at), hook, inj, "");
    return false;
  } catch (err) {
    return err instanceof HostError && /doesn't pass local variables/.test(err.message);
  }
}

function roleOf(inj: Injector, hook: HookDecl, at: AtSpec | null): Role {
  if (inj.kind === "inject") return isCallSite(hook.at) ? (at?.shift === "AFTER" || at?.value === "INVOKE_ASSIGN" ? "injectAfter" : "injectBefore") : "inject";
  return inj.kind as Role;
}

const same = (a: string[], b: string[]) => a.length === b.length && a.every((x, i) => x === b[i]);

const INT_LIKE = new Set(["I", "Z", "B", "C", "S"]);
/** A local of type `have` can fill a handler parameter of type `want` (frames only know "int" for booleans etc.). */
const localFits = (have: string, want: string) => have === want || (INT_LIKE.has(have) && INT_LIKE.has(want)) || (want === "Ljava/lang/Object;" && (have.startsWith("L") || have.startsWith("[")));

/** One extra handler argument: an enclosing-method argument, or a local variable the site passes. */
/** "none": a local this build's code doesn't keep at the site (a loop's hidden iterator): null. */
type Extra = { from: "enc" | "local" | "none" | "share"; i: number; ref?: boolean; key?: string; init?: unknown };

/** The locals a handler can pick from at this hook: the site's captured locals, else the method's arguments. */
function localsOf(hook: HookDecl): { slot: number; desc: string; name?: string; from: "enc" | "local"; i: number; arg: boolean }[] {
  const e = parseMethodDesc(descOf(hook.method));
  const argSlots: number[] = [];
  let slot = hook.static ? 0 : 1;
  for (const p of e.params) {
    argSlots.push(slot);
    slot += p === "J" || p === "D" ? 2 : 1;
  }
  const firstLocal = slot;
  if (Array.isArray(hook.locals)) return hook.locals.map((l, i) => ({ ...l, from: "local" as const, i, arg: l.slot < firstLocal }));
  return e.params.map((p, i) => ({ slot: argSlots[i], desc: p, from: "enc" as const, i, arg: true }));
}

/**
 * Checks the handler's parameters against what this role passes, and works out its extra
 * parameters: a prefix of the enclosing method's arguments (Mixin), @Local parameters (MixinExtras),
 * or @Inject(locals = CAPTURE_*) locals. Throws on mismatch so a bad handler is a load-time
 * rejection, never a mid-frame crash.
 */
function shapeOf(role: Role, hook: HookDecl, inj: Injector, where: string): Pick<Binding, "enclosing" | "argIndex" | "fullArgs" | "extras" | "noArgs"> {
  const h = parseMethodDesc(inj.handler.desc);
  const e = parseMethodDesc(descOf(hook.method));
  const site = isCallSite(hook.at) && hook.target ? callShape(hook) : null;
  const t: MethodSig | null = site ? parseMethodDesc(site.desc) : null;
  const recv = site && !site.static ? [`L${site.owner};`] : [];
  const fail = (why: string): never => {
    throw new HostError("UNSUPPORTED", `${where}: ${why}`);
  };
  const localParams = new Map((inj.localParams ?? []).map((l) => [l.param, l]));
  const shareParams = new Map((inj.shareParams ?? []).map((l) => [l.param, l]));
  const mixinName = where.slice(0, where.lastIndexOf(".", where.indexOf("(")));
  const capturedLocals = Array.isArray(hook.locals);
  /** The handler's parameters after `from`: enclosing arguments (a prefix), @Local picks, or captured locals. */
  const extrasFrom = (from: string[] | number, capture = false): Extra[] | undefined => {
    const start = typeof from === "number" ? from : from.length;
    const rest = h.params.slice(start);
    if (!rest.length) return undefined;
    const all = localsOf(hook);
    // The official method's locals at this site (when the build knows them): mods count those, so
    // locals only this client's patched code has are left out, and @Local(index) means the official slot.
    const official = hook.officialLocals?.length ? hook.officialLocals : null;
    const locals = official ? all.filter((l) => l.arg || official.some((o) => o.name === (l.name ?? ""))) : all;
    // Unnamed locals ("" officially, no name here) line up in order.
    const unnamed = locals.filter((l) => !l.arg && !l.name);
    const unnamedK = (o: { slot: number }) => official!.filter((x) => !x.name && x.slot < o.slot).length;
    const lineUp = (o: { slot: number; name: string }) => (o.name ? locals.find((l) => !l.arg && l.name === o.name) : unnamed[unnamedK(o)]);
    const capOrder = official ? official.map(lineUp) : null;
    const out: Extra[] = [];
    let enc = 0;
    let cap = locals.findIndex((l) => !l.arg); // CAPTURE: the locals after the method's arguments, in slot order
    let capK = 0;
    for (let k = 0; k < rest.length; k++) {
      const type = rest[k];
      // @Share: one reference per (namespace, name) the mod's handlers pass around; starts at 0/null.
      const sp = shareParams.get(start + k);
      if (sp) {
        const m = /Local(\w*)Ref;$/.exec(sp.type);
        const kind = m ? m[1] : "";
        const init = kind === "" ? null : kind === "Long" ? 0n : 0;
        out.push({ from: "share", i: 0, key: `${sp.namespace ?? mixinName}:${sp.name}`, init });
        continue;
      }
      const lp = localParams.get(start + k);
      if (lp) {
        const pool = locals.filter((l) => (lp.argsOnly ? l.arg : true));
        let pick: (typeof locals)[number] | undefined;
        if (lp.index !== undefined && lp.index >= 0) {
          const o = official?.find((x) => x.slot === lp.index);
          pick = o ? lineUp(o) : pool.find((l) => l.slot === lp.index);
          if (pick && !pool.includes(pick)) pick = undefined;
        }
        else if (lp.name) pick = pool.find((l) => l.name === lp.name);
        else {
          const ofType = pool.filter((l) => localFits(l.desc, lp.type) && (l.desc === lp.type || !pool.some((x) => x.desc === lp.type)));
          if (lp.ordinal !== undefined && lp.ordinal >= 0) pick = ofType[lp.ordinal];
          else if (ofType.length === 1) pick = ofType[0];
          else if (ofType.length > 1) fail(`@Local ${lp.type} is ambiguous here (${ofType.length} locals of that type; give an ordinal)`);
        }
        if (!pick && !lp.name && (lp.index === undefined || lp.index < 0)) {
          // A @Local by type that is one of the enclosing method's own arguments, when the locals passed
          // at this point don't list the arguments: the argument itself (YACL's ScreenDirection in
          // ContainerEventHandler.nextFocusPathInDirection, run 49045084209).
          const args = e.params.map((p, i) => [p, i] as const).filter(([p]) => localFits(p, lp.type) && (p === lp.type || !e.params.includes(lp.type)));
          const want = lp.ordinal !== undefined && lp.ordinal >= 0 ? args[lp.ordinal] : args.length === 1 ? args[0] : undefined;
          if (want && !lp.ref) {
            out.push({ from: "enc", i: want[1] });
            continue;
          }
        }
        if (!pick) fail(capturedLocals ? `@Local ${lp.type} not found at this point` : `@Local ${lp.type}: this build doesn't pass local variables at ${hook.owner}.${hook.method} (${hook.at})`);
        if (!localFits(pick!.desc, lp.type)) fail(`@Local is ${pick!.desc}, handler wants ${lp.type}`);
        out.push({ from: pick!.from, i: pick!.i, ...(lp.ref ? { ref: true } : {}) });
        continue;
      }
      if (capture) {
        if (!capturedLocals) fail(`locals capture: this build doesn't pass local variables at ${hook.owner}.${hook.method} (${hook.at})`);
        // Skip second halves are not listed; take locals in slot order (the official method's order
        // when the build knows it).
        const o = capOrder ? official![capK] : undefined;
        const l = capOrder ? capOrder[capK++] : cap >= 0 ? locals[cap] : undefined;
        // A for-each loop's hidden iterator (unnamed officially) that this client's code keeps
        // elsewhere: handlers capture it to reach the locals after it and don't use it (Enchantment
        // Descriptions' unsortedEnchantment, run 47451603696). It comes as null.
        if (!l && o && !o.name && /^L(java\/util\/|it\/unimi\/dsi\/fastutil\/).*Iterator;$/.test(o.desc) && /Iterator;$/.test(type)) {
          out.push({ from: "none", i: 0 });
          cap++;
          continue;
        }
        if (!l) fail(`locals capture: handler wants more locals than are visible here`);
        // The same hidden for-each iterator where this client's frame has the loop's element next (the
        // official order lines the iterator up with it): the handler gets null for the iterator and the
        // element for its next parameter (Enchantment Descriptions' sortedEnchantment, run 49045084209).
        if (/Iterator;$/.test(type) && !localFits(l!.desc, type) && k + 1 < rest.length && localFits(l!.desc, rest[k + 1])) {
          out.push({ from: "none", i: 0 });
          if (capOrder) capK--;
          continue;
        }
        // An unnamed local's type comes from a stack map frame, which can be less specific than what
        // Mixin infers from the code (Iterator vs ObjectIterator): any reference type fits it.
        const loose = !l!.name && /^[L[]/.test(l!.desc) && /^[L[]/.test(type);
        if (!localFits(l!.desc, type) && !loose) fail(`locals capture: local ${l!.name ?? l!.slot} is ${l!.desc}, handler wants ${type}`);
        out.push({ from: l!.from, i: l!.i });
        cap++;
        continue;
      }
      if (e.params[enc] !== type) fail("extra parameters aren't the enclosing method's arguments or @Local variables");
      out.push({ from: "enc", i: enc++ });
    }
    return out;
  };
  /** Required params, then extras; the handler returns `ret`. */
  const withExtras = (required: string[], ret: string) => {
    if (h.ret !== ret) fail(`returns ${h.ret}, expected ${ret}`);
    if (!same(h.params.slice(0, required.length), required)) fail(`parameters don't match (expected ${required.join("")} first)`);
    const extras = extrasFrom(required);
    // Plain enclosing-prefix handlers keep the fast path (enclosing.slice).
    const plain = !extras || extras.every((x, k) => x.from === "enc" && x.i === k);
    return plain ? { enclosing: extras?.length ?? 0 } : { enclosing: 0, extras };
  };
  switch (role) {
    case "inject":
    case "injectBefore":
    case "injectAfter": {
      const ci = e.ret === "V" ? `L${CI};` : `L${CIR};`;
      const n = e.params.length;
      // Just the CallbackInfo (then locals, if captured): Mixin lets a handler leave out the target's arguments.
      if (n > 0 && h.ret === "V" && (h.params[0] === ci || h.params[0] === `L${CI};`) && !same(h.params.slice(0, n), e.params)) {
        const extras = extrasFrom(1, !!inj.localsCapture);
        return { enclosing: 0, noArgs: true, ...(extras ? { extras } : {}) };
      }
      if (!same(h.params.slice(0, n), e.params) || h.ret !== "V") fail("handler parameters don't match the target");
      if (h.params[n] !== ci && h.params[n] !== `L${CI};`) fail("handler parameters don't match the target (expected a CallbackInfo after the arguments)");
      const extras = extrasFrom(n + 1, !!inj.localsCapture);
      return { enclosing: 0, ...(extras ? { extras } : {}) };
    }
    case "modifyReturnValue":
      return withExtras([e.ret], e.ret);
    case "redirect":
      return withExtras([...recv, ...t!.params], t!.ret);
    case "wrapOperation": {
      const op = h.params[recv.length + t!.params.length] ?? "";
      if (!op.startsWith("Lcom/llamalad7/mixinextras/") || !op.endsWith("/Operation;")) fail("expected an Operation parameter after the call's arguments");
      return withExtras([...recv, ...t!.params, op], t!.ret);
    }
    case "wrapWithCondition":
      return withExtras([...recv, ...t!.params], "Z");
    case "modifyReceiver":
      return withExtras([...recv, ...t!.params], recv[0] ?? fail("@ModifyReceiver on a static call"));
    case "modifyArgs":
      return withExtras(["Lorg/spongepowered/asm/mixin/injection/invoke/arg/Args;"], "V");
    case "modifyArg": {
      const tp = t!.params;
      const index = typeof inj.extra.index === "number" ? inj.extra.index : -1;
      if (h.params.length >= tp.length && tp.length > 1 && same(h.params.slice(0, tp.length), tp)) {
        if (index < 0) fail("@ModifyArg taking all arguments needs an index");
        return { ...withExtras(tp, tp[index]), argIndex: index, fullArgs: true };
      }
      const type = h.params[0];
      const candidates = tp.map((p, i) => (p === type ? i : -1)).filter((i) => i >= 0);
      const i = index >= 0 ? (tp[index] === type ? index : fail(`argument ${index} isn't ${type}`)) : candidates.length === 1 ? candidates[0] : fail(`ambiguous @ModifyArg: ${candidates.length} arguments of type ${type}`);
      return { ...withExtras([type], type), argIndex: i, fullArgs: false };
    }
    case "modifyConstant":
    case "modifyExpressionValue": {
      if (inj.kind === "modifyExpressionValue" && (hook.at === "LOAD" || hook.at === "STORE")) {
        const p = hook.local?.desc ?? fail("no local variable");
        return withExtras([p], p);
      }
      if (inj.kind === "modifyExpressionValue" && hook.at !== "CONSTANT") return withExtras([t!.ret], t!.ret);
      const c = hook.constant ?? {};
      const type = c.int !== undefined ? "I" : c.float !== undefined ? "F" : c.double !== undefined ? "D" : c.long !== undefined ? "J" : "Ljava/lang/String;";
      return withExtras([type], type);
    }
    case "modifyVariable": {
      if (hook.at === "STORE" || hook.at === "LOAD" || hook.at === "VAR") {
        const p = hook.local?.desc ?? fail("no local variable");
        return withExtras([p], p);
      }
      const p = e.params[hook.param ?? -1] ?? fail("no such parameter");
      if (argTarget(inj, descOf(hook.method), hook.static === true) !== hook.param) fail("parameter doesn't match");
      return withExtras([p], p);
    }
    case "wrapMethod": {
      const op = h.params[e.params.length] ?? "";
      if (!op.endsWith("/Operation;")) fail("expected the method's arguments then an Operation");
      return withExtras([...e.params, op], e.ret);
    }
    case "overwrite":
      if (inj.handler.desc !== descOf(hook.method)) fail("@Overwrite signature doesn't match the target");
      return { enclosing: 0 };
  }
}

/** "net/minecraft/client/gui/Gui" -> "Gui", "a.b.C.method" -> "C.method". */
function shortName(s: string): string {
  const parts = s.split(/[/.]/);
  return parts.length >= 2 && /^[a-z]/.test(parts[parts.length - 1]) && parts.length > 2 ? `${parts[parts.length - 2]}.${parts[parts.length - 1]}` : parts[parts.length - 1];
}

/**
 * Mods whose parts only work together: one part off and the rest breaks the game, so the whole mod
 * stays off instead (it can be switched on by hand). Packet Fixer raised the NBT and packet size limits
 * while its chunk-packet and channel parts couldn't hook in: the client threw out every chunk packet
 * ("Tried to read NBT tag that was too big") and left the world (run 48946330725, shard 7: no world).
 */
export const ALL_OR_NOTHING = new Set(["packetfixer"]);

function partOff(mod: ModInfo, label: string): void {
  const list = (mod.partsOff ??= []);
  if (!list.includes(label) && list.length < 50) list.push(label);
}

/**
 * A changed constant/variable keeps the game's type at the boundary: a long stays a BigInt, an int a
 * number. A handler of another numeric type (an int @ModifyConstant bound to a long constant of the same
 * value) returned -1 for NbtAccounter.defaultQuota's long, and Wasm threw "Cannot convert -1 to a BigInt"
 * out of the game (run 48689518846, shard 8: no world).
 */
export function sameKind(old: unknown, v: unknown): unknown {
  if (typeof old === "bigint" && typeof v === "number") return Number.isFinite(v) ? BigInt(Math.trunc(v)) : old;
  if (typeof old === "number" && typeof v === "bigint") return Number(BigInt.asIntN(32, v));
  if ((typeof old === "bigint" || typeof old === "number") && (v === null || v === undefined)) return old;
  return v;
}
