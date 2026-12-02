/**
 * ModRuntime: the live engine for C2 (Wasm base + hooks).
 *
 *   addJar(bytes) -> static verdict -> load classes into a per-mod interpreter -> bind injectors to hooks
 *   game hook site -> fire(hookId, self, args, ret) -> handlers run -> cancel / new return value
 *
 * Safety: every handler call is isolated. Any engine error (watchdog, memory, blocked API, uncaught
 * exception) is a strike; at `strikeLimit` the mod is disabled, its hooks are switched off, and the
 * game carries on. A mod that is over its per-frame time budget for too many frames in a row is also
 * struck. Nothing here runs mod code during scanning.
 */
import { ACC } from "../classfile.ts";
import { openJar, type Jar } from "../jar.ts";
import { readMixin } from "../mixin.ts";
import { scanBytes, CAPS_STAGE1, type EngineCaps, type VerdictReport } from "../scan.ts";
import { box, unbox, JCallbackInfo, CI, CIR } from "./classlib.ts";
import { DEFAULT_LIMITS, Interp, mixinView, type Bridge, type InterpLimits } from "./interp.ts";
import { baseIndexOf, matchHooks, type HookDecl, type HookTable } from "./hooktable.ts";
import { HostError, HostRef, parseMethodDesc } from "./values.ts";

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
}

interface ModState extends ModInfo {
  vm: Interp;
  report: VerdictReport;
  frameMs: number;
  slowFrames: number;
}

interface Binding {
  mod: ModState;
  hook: HookDecl;
  kind: "inject" | "modifyReturnValue";
  mixin: string;
  handler: { name: string; desc: string };
  isStatic: boolean;
  cancellable: boolean;
  priority: number;
  order: number;
}

export interface RuntimeOptions {
  table: HookTable;
  bridge: Bridge;
  minecraftVersion: string;
  providedMods: ReadonlyMap<string, string>;
  caps?: EngineCaps;
  limits?: InterpLimits;
  strikeLimit?: number;
  frameBudgetMs?: number;
  slowFramesToStrike?: number;
  safeMode?: boolean;
  now?: () => number;
  /** Called with the set of hook ids that have at least one active binding, whenever it changes. */
  onHooksChanged?: (active: ReadonlySet<number>) => void;
  onEvent?: (e: { mod: string; type: "loaded" | "rejected" | "strike" | "disabled" | "log"; detail: string }) => void;
}

export interface FireResult {
  cancel: boolean;
  value: unknown;
}

const LOG_LIMIT = 200;

function infoOf({ vm: _vm, report: _r, frameMs: _f, slowFrames: _s, ...info }: ModState): ModInfo {
  return { ...info, errors: [...info.errors], log: [...info.log], hooks: [...info.hooks] };
}

export class ModRuntime {
  private readonly mods: ModState[] = [];
  private readonly byHook = new Map<number, Binding[]>();
  private readonly hooks = new Map<number, HookDecl>();
  private active = new Set<number>();
  private order = 0;
  private readonly now: () => number;

  constructor(readonly opts: RuntimeOptions) {
    for (const h of opts.table.hooks) this.hooks.set(h.id, h);
    this.now = opts.now ?? (() => performance.now());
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

  // ------------------------------------------------------------------------------------------
  // Loading

  async addJar(bytes: Uint8Array, fileName: string): Promise<ModInfo> {
    const { table, caps = CAPS_STAGE1 } = this.opts;
    const report = await scanBytes(bytes, fileName, {
      minecraftVersion: this.opts.minecraftVersion,
      providedMods: this.opts.providedMods,
      caps,
      base: baseIndexOf(table),
      hooks: table.hooks,
    });
    const id = report.mod?.id ?? fileName;
    const vm = new Interp(this.opts.bridge, this.opts.limits ?? DEFAULT_LIMITS, (t) => this.log(mod, t));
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
      vm,
      report,
      frameMs: 0,
      slowFrames: 0,
    };
    const info = () => infoOf(mod);

    if (this.mods.some((m) => m.id === id && m.status !== "rejected")) {
      mod.reason = `a mod with id "${id}" is already loaded`;
      return this.reject(mod, info);
    }
    if (report.verdict === "NOT_SUPPORTED" || report.verdict === "NEEDS_CATALOG_BUILD") return this.reject(mod, info);

    let bindings: Binding[];
    try {
      const jar = await openJar(bytes, fileName);
      bindings = await this.load(mod, jar);
    } catch (err) {
      mod.reason = `failed to load: ${(err as Error).message}`;
      return this.reject(mod, info);
    }

    this.mods.push(mod);
    if (this.opts.safeMode) {
      mod.status = "disabled";
      mod.reason = "safe mode: loaded but not started";
      this.event(mod, "disabled", mod.reason);
      this.pending.set(mod, bindings);
      return info();
    }
    this.activate(mod, bindings);
    return info();
  }

  private readonly pending = new Map<ModState, Binding[]>();

  private reject(mod: ModState, info: () => ModInfo): ModInfo {
    mod.status = "rejected";
    this.mods.push(mod);
    this.event(mod, "rejected", mod.reason);
    return info();
  }

  private activate(mod: ModState, bindings: Binding[]): void {
    for (const b of bindings) {
      const list = this.byHook.get(b.hook.id) ?? [];
      list.push(b);
      list.sort((x, y) => x.priority - y.priority || x.order - y.order);
      this.byHook.set(b.hook.id, list);
    }
    mod.hooks = [...new Set(bindings.map((b) => b.hook.id))].sort((a, b) => a - b);
    mod.status = "active";
    mod.reason = bindings.length ? `bound to ${mod.hooks.length} hook(s)` : "no hooks used";
    this.event(mod, "loaded", mod.reason);
    this.runEntrypoints(mod);
    this.refreshActive();
  }

  /** Load every class (outer + nested jars) into the mod's interpreter and compute bindings. */
  private async load(mod: ModState, root: Jar): Promise<Binding[]> {
    const bindings: Binding[] = [];
    const visit = async (jar: Jar) => {
      const mixinNames = new Set<string>();
      for (const cfg of jar.mixinConfigs) {
        if (cfg.environment === "server") continue;
        for (const simple of [...cfg.common, ...cfg.client]) mixinNames.add((cfg.package ? `${cfg.package}.${simple}` : simple).replace(/\./g, "/"));
      }
      for (const entry of jar.classEntries) {
        const cf = await jar.loadClass(entry);
        mod.vm.addClass(cf);
        if (!mixinNames.has(cf.name)) continue;
        const mx = readMixin(cf);
        if (!mx) continue;
        mod.vm.addMixin(mixinView(mx));
        for (const inj of mx.injectors) {
          if (inj.kind !== "inject" && inj.kind !== "modifyReturnValue") continue; // accessors/invokers go through the bridge
          const handlerMember = cf.methods.find((m) => m.name === inj.handler.name && m.desc === inj.handler.desc)!;
          for (const target of mx.targets) {
            for (const sel of inj.methods) {
              for (const at of inj.at) {
                const hooks = matchHooks(this.opts.table.hooks, target, sel, inj.kind, at.value);
                if (!hooks.length) throw new HostError("UNSUPPORTED", `no hook for ${target}.${sel.raw} at ${at.value}`);
                for (const hook of hooks) {
                  this.checkHandlerShape(inj.kind, hook, inj.handler, cf.name);
                  bindings.push({
                    mod,
                    hook,
                    kind: inj.kind,
                    mixin: cf.name,
                    handler: inj.handler,
                    isStatic: (handlerMember.access & ACC.STATIC) !== 0,
                    cancellable: inj.cancellable,
                    priority: mx.priority ?? 1000,
                    order: this.order++,
                  });
                }
              }
            }
          }
        }
      }
      if (jar.mod) {
        const eps = this.entrypoints.get(mod) ?? {};
        for (const [key, list] of Object.entries(jar.mod.entrypoints)) (eps[key] ??= []).push(...list.map((e) => e.value));
        this.entrypoints.set(mod, eps);
      }
      for (const n of jar.nested) await visit(n);
    };
    await visit(root);
    return bindings;
  }

  private checkHandlerShape(kind: Binding["kind"], hook: HookDecl, h: { name: string; desc: string }, mixin: string): void {
    const target = parseMethodDesc(hook.method.slice(hook.method.indexOf("(")));
    const sig = parseMethodDesc(h.desc);
    const where = `${mixin}.${h.name}${h.desc}`;
    if (kind === "modifyReturnValue") {
      if (sig.params.length !== 1 || sig.params[0] !== target.ret || sig.ret !== target.ret) {
        throw new HostError("UNSUPPORTED", `${where}: @ModifyReturnValue with extra parameters (@Local) is not supported live`);
      }
      return;
    }
    const ciType = target.ret === "V" ? `L${CI};` : `L${CIR};`;
    const expected = [...target.params, ciType];
    if (sig.params.length !== expected.length || sig.params.some((p, i) => p !== expected[i] && !(i === expected.length - 1 && p === `L${CI};`))) {
      throw new HostError("UNSUPPORTED", `${where}: handler parameters don't match the target (local capture is not supported live)`);
    }
  }

  /** Fabric entrypoints: all "main" (ModInitializer.onInitialize), then all "client" (ClientModInitializer.onInitializeClient). */
  private runEntrypoints(mod: ModState): void {
    const eps = this.entrypoints.get(mod) ?? {};
    for (const [key, method] of [["main", "onInitialize"], ["client", "onInitializeClient"]] as const) {
      for (const ep of eps[key] ?? []) {
        const [cls, member] = ep.split("::");
        const internal = cls.replace(/\./g, "/");
        try {
          if (member) mod.vm.call(internal, member, "()V", undefined, []);
          else mod.vm.invokeTop(mod.vm.newInstance(internal), method, "()V", []);
        } catch (err) {
          this.strike(mod, err, `entrypoint ${ep}`);
        }
      }
    }
  }

  private readonly entrypoints = new Map<ModState, Record<string, string[]>>();

  // ------------------------------------------------------------------------------------------
  // Game -> mods

  isHookActive(id: number): boolean {
    return this.active.has(id);
  }

  fire(hookId: number, self: HostRef | null, args: unknown[], ret?: unknown): FireResult {
    const list = this.byHook.get(hookId);
    let value = ret;
    if (!list) return { cancel: false, value };
    const hook = this.hooks.get(hookId)!;
    const targetRet = parseMethodDesc(hook.method.slice(hook.method.indexOf("("))).ret;
    for (const b of list) {
      if (b.mod.status !== "active") continue;
      const t0 = this.now();
      try {
        if (b.kind === "modifyReturnValue") {
          value = b.mod.vm.call(b.mixin, b.handler.name, b.handler.desc, b.isStatic ? undefined : self, [value]);
          continue;
        }
        const returnable = targetRet !== "V";
        const ci = new JCallbackInfo(b.handler.name, hook.cancellable === true && b.cancellable, returnable);
        if (returnable && hook.at !== "HEAD") ci.rv = box(targetRet, value);
        b.mod.vm.call(b.mixin, b.handler.name, b.handler.desc, b.isStatic ? undefined : self, [...args, ci]);
        if (ci.cancelled) {
          if (returnable) value = unbox(targetRet, ci.rv, b.mod.vm);
          return { cancel: true, value };
        }
      } catch (err) {
        this.strike(b.mod, err, `${b.mixin}.${b.handler.name}`);
      } finally {
        const dt = this.now() - t0;
        b.mod.calls++;
        b.mod.totalMs += dt;
        b.mod.frameMs += dt;
      }
    }
    return { cancel: false, value };
  }

  /** Call at the start of each frame. */
  beginFrame(): void {
    for (const m of this.mods) m.frameMs = 0;
  }

  /** Call at the end of each frame: enforces the per-mod frame budget. */
  endFrame(): void {
    const budget = this.opts.frameBudgetMs ?? 1;
    const limit = this.opts.slowFramesToStrike ?? 60;
    for (const m of this.mods) {
      if (m.status !== "active") continue;
      if (m.frameMs > budget) {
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

  // ------------------------------------------------------------------------------------------
  // Control

  setEnabled(id: string, on: boolean): boolean {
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

  private strike(mod: ModState, err: unknown, where: string): void {
    const code = err instanceof HostError ? err.code : "INTERNAL";
    const message = err instanceof Error ? err.message : String(err);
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
    for (const [id, list] of this.byHook) if (list.some((b) => b.mod.status === "active")) next.add(id);
    const changed = next.size !== this.active.size || [...next].some((x) => !this.active.has(x));
    this.active = next;
    if (changed) this.opts.onHooksChanged?.(next);
  }

  private log(mod: ModState, text: string): void {
    mod.log.push(text);
    if (mod.log.length > LOG_LIMIT) mod.log.shift();
    this.event(mod, "log", text);
  }

  private event(mod: ModState, type: "loaded" | "rejected" | "strike" | "disabled" | "log", detail: string): void {
    this.opts.onEvent?.({ mod: mod.id, type, detail });
  }
}
