/**
 * Hook table (specs/name-map-and-hook-table.md, C2): the hooks compiled into a base build, plus the
 * members the bridge exposes. Shared by the verdict scanner (NO_HOOK rule) and the runtime binder,
 * so a jar that scans as live-capable always binds.
 *
 * Hook positions:
 *   HEAD / RETURN / TAIL  method entry / each return / last return
 *   INVOKE                one call site inside the method (target + ordinal); the game passes the
 *                         call's receiver and arguments and lets JS decide how the call happens
 *   CONSTANT              one constant load (value + ordinal)
 *   ARG                   one parameter at method entry (for @ModifyVariable at HEAD)
 *   METHOD                the whole method (for @WrapMethod / @Overwrite)
 *   FIELD                 one field read or write (target "Lowner;name:desc", fieldOp get/put): a
 *                         call site whose "call" is the access (@Redirect, @WrapOperation, @Inject...)
 *   NEW                   one object creation (target "Lowner;<init>(desc)V"): a static call site
 *                         returning the new object
 *   STORE / LOAD          one store to / load of a local variable (@ModifyVariable): value in, value out
 * Call sites (INVOKE/FIELD/NEW) and STORE/LOAD can pass local variables (`locals`, resolved by the
 * build from the method's local variable table) for @Local and locals capture.
 */
import { constantOfAt, type AtSpec, type Injector, type InjectorKind, type Selector } from "../mixin.ts";
import type { BaseIndex } from "../scan.ts";
import { parseMethodDesc } from "./values.ts";

export type HookAt = "HEAD" | "CTOR_HEAD" | "RETURN" | "TAIL" | "INVOKE" | "CONSTANT" | "ARG" | "METHOD" | "FIELD" | "NEW" | "STORE" | "LOAD" | "VAR" | "REDIRECT";

/** A local variable a hook site passes to handlers (slot, erased type, name from the local variable table). */
export interface HookLocal {
  slot: number;
  desc: string;
  name?: string;
}

export interface HookConstant {
  int?: number;
  float?: number;
  double?: number;
  long?: string;
  string?: string;
}

export interface HookDecl {
  id: number;
  owner: string; // internal name
  method: string; // name + descriptor
  at: HookAt;
  cancellable?: boolean;
  /** RETURN hook that passes the return value through handlers (@ModifyReturnValue, CIR.setReturnValue). */
  modifyReturn?: boolean;
  static?: boolean;
  /** INVOKE: the called method, "Lowner;name(desc)ret". */
  target?: string;
  /**
   * Lowered from a MixinExtras expression whose context isn't matched: the build keeps the hook only
   * when its site (call, field access, new, constant) is the only one of its kind in the method.
   */
  unique?: boolean;
  /** Made at load time by live weaving (src/weave/live.ts): no flag in the build; the woven copy fires it. */
  live?: boolean;
  /** INVOKE / CONSTANT: which occurrence in the method (0-based). */
  ordinal?: number;
  /** INVOKE: only call sites right after `ldc "<this string>"` (Mixin's INVOKE_STRING). */
  ldc?: string;
  /** INVOKE: true if the call is static (no receiver). */
  targetStatic?: boolean;
  /** CONSTANT: the constant's value. */
  constant?: HookConstant;
  /** ARG: parameter index (0-based, excluding `this`). */
  param?: number;
  /** ARG hooks from a hook list: the parameter's type (the build picks the first parameter of that type). */
  argType?: string;
  /** FIELD: read or write (static or not: targetStatic). */
  fieldOp?: "get" | "put";
  /** In a hook list: pass the site's local variables. In a built table: the locals passed, in order. */
  locals?: boolean | HookLocal[];
  /** STORE/LOAD: the local variable (slot and type; in a hook list slot -1 = by name or type), and which store/load of it (ordinal). */
  local?: HookLocal;
  /** STORE/LOAD in a hook list, by type: which local of that type in scope (Mixin's @ModifyVariable ordinal). */
  localOrdinal?: number;
  /** VAR (@ModifyVariable at a call, field access or return): where the local is changed (target/ordinal as for INVOKE/FIELD). */
  varAt?: "INVOKE" | "INVOKE_ASSIGN" | "FIELD" | "RETURN" | "TAIL";
  /**
   * The official (Mojang) method's local variables in scope at this site, by name in slot order, and
   * their slots there. Mods count locals in the official bytecode (@Local index/ordinal, locals
   * capture); this client compiles patched sources, where slots differ and extra locals can appear.
   */
  officialLocals?: { slot: number; name: string; desc: string; ordinal?: number }[];
}

/**
 * A call site's "call" as a method: INVOKE its target; FIELD get as ()T / (Owner)T, put as (T)V;
 * NEW as a static method (args)Owner. `static` = no receiver.
 */
export function callShape(h: Pick<HookDecl, "at" | "target" | "targetStatic" | "fieldOp">): { owner: string; name: string; desc: string; static: boolean } {
  const t = h.target ?? "";
  if (h.at === "FIELD") {
    const semi = t.indexOf(";");
    const colon = t.indexOf(":", semi);
    const owner = t.slice(1, semi), name = t.slice(semi + 1, colon), type = t.slice(colon + 1);
    return { owner, name, desc: h.fieldOp === "put" ? `(${type})V` : `()${type}`, static: h.targetStatic === true };
  }
  const p = parseTarget(t);
  if (h.at === "NEW") return { owner: p.owner, name: "<init>", desc: `${p.desc.slice(0, p.desc.indexOf(")") + 1)}L${p.owner};`, static: true };
  return { ...p, static: h.targetStatic === true };
}

/** Hook positions that are call sites (INVOKE, FIELD, NEW). */
export const isCallSite = (at: HookAt): boolean => at === "INVOKE" || at === "FIELD" || at === "NEW";

export interface HookTable {
  schema: 1;
  kind: "hooktable";
  baseBuildId: string;
  minecraftVersion: string;
  hooks: HookDecl[];
  /**
   * Hook targets that don't exist in this game version ("owner.name", "owner.*" for a whole class),
   * from the weaver (tools/real/weave-hooks.ts). An optional injection into one is skipped, as Fabric does.
   */
  absent?: string[];
  /** Call targets ("Lowner;name(desc)") that suspend the game's fiber: only before/after changes run live. */
  suspends?: string[];
  /** Hooked game methods ("owner.name(desc)") with no function in the client build: it never runs them. */
  notInClient?: string[];
  /** BaseIndex: class -> member keys the bridge provides ("name(desc)" methods, "name:desc" fields). */
  classes: Record<string, string[]>;
  /**
   * Build-time only (tools/hookgen.ts): calls into Java compiled into the client, always on, not
   * visible to mods. `call` is "pkg/Class.staticMethod", taking (self?, ...params of the hooked method).
   */
  /** Java library methods callable on game-owned objects (e.g. a game List<Component>): owner -> name+desc. */
  jdk?: Record<string, string[]>;
  /** cancel (HEAD, void methods): the call returns boolean; true skips the method. */
  javaHooks?: { owner: string; method: string; at: "HEAD" | "TAIL" | "RETURN"; call: string; modifyReturn?: boolean; cancel?: boolean }[];
  /** Build-time only: members made public (no bridge), for Java compiled into the client. */
  widen?: Record<string, string[]>;
  /**
   * Peers (subclasses compiled into the client standing in for mod classes): in a hook list, keys to
   * build on top of the built-in ones; in a built table, the keys the client has. A key is the
   * supertypes joined by "&" (superclass first, java/lang/Object when only interfaces).
   */
  peers?: string[];
  /**
   * Mods' access wideners' "extendable" entries the build applied ("class owner" / "method owner name
   * desc"): those game classes and methods aren't final in this client, so peers can extend them.
   */
  extendable?: string[];
}

export function baseIndexOf(t: HookTable): BaseIndex {
  const peers = new Set<string>();
  for (const k of t.peers ?? []) {
    const parts = k.split("&");
    if (parts[0] !== "java/lang/Object") peers.add(parts[0]);
    else if (parts.length === 2) peers.add(parts[1]);
  }
  return { baseBuildId: t.baseBuildId, classes: new Map(Object.entries(t.classes).map(([k, v]) => [k, new Set(v)])), ...(t.peers ? { peers } : {}), ...(t.extendable ? { extendable: new Set(t.extendable) } : {}) };
}

const methodName = (key: string) => key.slice(0, key.indexOf("("));

/** Mixin kinds that operate on one call site. */
export const CALL_SITE_KINDS: ReadonlySet<InjectorKind> = new Set<InjectorKind>([
  "redirect",
  "wrapOperation",
  "modifyArg",
  "modifyArgs",
  "modifyExpressionValue",
  "wrapWithCondition",
  "modifyReceiver",
]);

/** Which hook position an injector needs, or null if it can't be expressed as a hook. */
export function hookPositionFor(kind: InjectorKind, at: AtSpec | null): HookAt | null {
  const v = at?.value;
  const site = v === "INVOKE" || v === "INVOKE_STRING" || v === "INVOKE_ASSIGN" ? "INVOKE" : v === "FIELD" ? "FIELD" : v === "NEW" ? "NEW" : null;
  if (kind === "modifyExpressionValue" && v === "CONSTANT") return "CONSTANT";
  // A local read/write from a MixinExtras expression (mixinexpr.ts): the LOAD/STORE hook.
  if (at?.local && ((kind === "inject" && (v === "LOAD" || v === "STORE")) || (kind === "modifyExpressionValue" && v === "LOAD"))) return v;
  // CTOR_HEAD: a constructor right after its super()/this() call. CONSTANT: before the constant is loaded (the CONSTANT hook).
  if (kind === "inject") return v === "HEAD" || v === "RETURN" || v === "TAIL" || v === "CTOR_HEAD" || v === "CONSTANT" ? v : site;
  // TAIL (the last return) binds to the RETURN hook, which changes the value after the method returns
  // from any of its returns: the same for single-return methods; for others a limit (every return).
  if (kind === "modifyReturnValue") return v === "RETURN" || v === "TAIL" ? "RETURN" : null;
  if (kind === "modifyArg" || kind === "modifyArgs") return site === "INVOKE" || site === "NEW" ? site : null;
  if (kind === "modifyReceiver") return site === "INVOKE" || site === "FIELD" ? site : null;
  if (CALL_SITE_KINDS.has(kind)) return site;
  if (kind === "modifyVariable") return v === "HEAD" ? "ARG" : v === "STORE" || v === "LOAD" ? v : v === "INVOKE" || v === "INVOKE_ASSIGN" || v === "FIELD" || v === "RETURN" || v === "TAIL" ? "VAR" : null;
  if (kind === "modifyConstant") return "CONSTANT";
  if (kind === "wrapMethod" || kind === "overwrite") return "METHOD";
  return null;
}

/** The @At specs an injector binds at; at-less kinds (constant, method) bind once with null. */
export function atsOf(inj: Injector): (AtSpec | null)[] {
  return inj.kind === "modifyConstant" || inj.kind === "wrapMethod" || inj.kind === "overwrite" || inj.at.length === 0 ? [null] : inj.at;
}

/** FIELD: "Lowner;name:desc" against a selector (owner and type optional). */
function sameField(hookTarget: string | undefined, sel: Selector | undefined): boolean {
  if (!hookTarget || !sel) return false;
  const semi = hookTarget.indexOf(";");
  const colon = hookTarget.indexOf(":", semi);
  const owner = hookTarget.slice(1, semi), name = hookTarget.slice(semi + 1, colon), desc = hookTarget.slice(colon + 1);
  return (!sel.owner || sel.owner === owner) && sel.name === name && (!sel.desc || sel.desc === desc);
}

/** NEW: the class ("Lowner;", "owner", or a constructor selector "Lowner;<init>(desc)V"). */
function sameNew(hookTarget: string | undefined, sel: Selector | undefined): boolean {
  if (!hookTarget || !sel) return false;
  const t = parseTarget(hookTarget);
  const raw = sel.raw.trim();
  if (!raw.includes("(")) return raw.replace(/^L|;$/g, "").replace(/\./g, "/") === t.owner;
  // "(args)Lpkg/Thing;": the constructor's arguments, the class as the return type.
  const ctor = /^(\([^)]*\))L([^;]+);$/.exec(raw);
  if (ctor) return ctor[2] === t.owner && `${ctor[1]}V` === t.desc;
  return (!sel.owner || sel.owner === t.owner) && (!sel.desc || sel.desc === t.desc);
}

/** STORE/LOAD: the @ModifyVariable selects this hook's local (index, name, or the only one of its type). */
function localMatches(inj: Injector, h: HookDecl, at?: AtSpec | null): boolean {
  // An expression's local (@Definition's @Local) or @ModifyVariable's (its handler's type, index/name/ordinal).
  const l = at?.local;
  const type = l ? l.type : parseMethodDesc(inj.handler.desc).params[0];
  const index = l ? l.index : typeof inj.extra.index === "number" && inj.extra.index >= 0 ? inj.extra.index : undefined;
  // @ModifyVariable's name is a String[] (any of them); @Local's a String.
  const rawName = l ? l.name : inj.extra.name;
  const names = (Array.isArray(rawName) ? rawName : [rawName]).filter((n): n is string => typeof n === "string" && n.length > 0);
  const ordinal = l ? l.ordinal : typeof inj.extra.ordinal === "number" && inj.extra.ordinal >= 0 ? inj.extra.ordinal : undefined;
  if (h.local!.desc !== type) return false;
  // Mods count in the official method; this client's may have other slots (see officialLocals).
  const official = h.officialLocals?.length === 1 && h.officialLocals[0].name === h.local!.name ? h.officialLocals[0] : null;
  if (index !== undefined) return index === (official ? official.slot : h.local!.slot);
  if (names.length) return names.includes(h.local!.name ?? "");
  if (ordinal !== undefined) return (official?.ordinal ?? h.localOrdinal) === ordinal;
  return official ? official.ordinal === 0 : h.localOrdinal === undefined;
}

function sameTarget(hookTarget: string | undefined, sel: Selector | undefined): boolean {
  if (!hookTarget || !sel) return false;
  const h = parseTarget(hookTarget);
  return (!sel.owner || sel.owner === h.owner) && sel.name === h.name && (!sel.desc || sel.desc === h.desc);
}

export function parseTarget(t: string): { owner: string; name: string; desc: string } {
  const semi = t.indexOf(";");
  const paren = t.indexOf("(");
  return { owner: t.slice(1, semi), name: t.slice(semi + 1, paren), desc: t.slice(paren) };
}

function constantMatches(hook: HookConstant | undefined, spec: unknown): boolean {
  if (!hook || !Array.isArray(spec) || spec.length === 0) return false;
  return spec.some((s: Record<string, unknown>) => {
    if ("intValue" in s) return hook.int === s.intValue;
    if ("floatValue" in s) return hook.float === s.floatValue;
    if ("doubleValue" in s) return hook.double === s.doubleValue;
    if ("longValue" in s) return hook.long === String(s.longValue);
    if ("stringValue" in s) return hook.string === s.stringValue;
    return false;
  });
}

/**
 * For @ModifyVariable at HEAD: which parameter of `methodDesc` the handler targets.
 * Mixin rules: explicit `index` (local-variable slot), else `ordinal` among params of the handler's
 * type, else the only param of that type. Returns -1 if it can't be resolved unambiguously.
 */
export function argTarget(inj: Injector, methodDesc: string, isStatic: boolean): number {
  const type = parseMethodDesc(inj.handler.desc).params[0];
  const params = parseMethodDesc(methodDesc).params;
  const index = typeof inj.extra.index === "number" ? inj.extra.index : -1;
  if (index >= 0) {
    let slot = isStatic ? 0 : 1;
    for (let i = 0; i < params.length; i++) {
      if (slot === index) return params[i] === type ? i : -1;
      slot += params[i] === "J" || params[i] === "D" ? 2 : 1;
    }
    return -1;
  }
  const ofType = params.map((p, i) => (p === type ? i : -1)).filter((i) => i >= 0);
  const ordinal = typeof inj.extra.ordinal === "number" ? inj.extra.ordinal : -1;
  if (ordinal >= 0) return ofType[ordinal] ?? -1;
  return ofType.length === 1 ? ofType[0] : -1;
}

const CI_DESC = "Lorg/spongepowered/asm/mixin/injection/callback/CallbackInfo;";
const CIR_DESC = "Lorg/spongepowered/asm/mixin/injection/callback/CallbackInfoReturnable;";

/**
 * Whether a handler's parameters single out this hooked method among overloads: an @Inject handler
 * that takes the method's arguments then the right CallbackInfo; a @ModifyReturnValue handler of its
 * return type. Other kinds, and argument-less @Inject handlers, can't tell overloads apart (false).
 */
function handlerFits(inj: Injector, h: HookDecl): boolean {
  const hp = parseMethodDesc(inj.handler.desc).params;
  const t = parseMethodDesc(h.method.slice(h.method.indexOf("(")));
  if (inj.kind === "inject") {
    const ci = t.ret === "V" ? CI_DESC : CIR_DESC;
    return t.params.length > 0 && hp.length > t.params.length && t.params.every((p, i) => hp[i] === p) && (hp[t.params.length] === ci || hp[t.params.length] === CI_DESC);
  }
  if (inj.kind === "modifyReturnValue") return hp[0] === t.ret;
  return false;
}

/** Hooks that one injector (for one target class, method selector and @At) binds to. */
export function matchHooks(hooks: readonly HookDecl[], target: string, sel: Selector, inj: Injector, at: AtSpec | null): HookDecl[] {
  const pos = hookPositionFor(inj.kind, at);
  if (!pos) return [];
  let found = hooks.filter((h) => h.owner === target && h.at === pos && (sel.desc ? h.method === sel.name + sel.desc : methodName(h.method) === sel.name));
  // A name without a descriptor and several overloads (constructors too): the ones the handler's own
  // parameters fit (a handler written for one overload names its arguments); still several: ambiguous
  // ("<init>" with an argument-less handler: every constructor).
  if (!sel.desc && new Set(found.map((h) => h.method)).size > 1) {
    const fit = found.filter((h) => handlerFits(inj, h));
    if (fit.length) found = fit;
    if (sel.name !== "<init>" && !sel.multi && new Set(found.map((h) => h.method)).size > 1) return [];
  }
  if (inj.kind === "modifyReturnValue") found = found.filter((h) => h.modifyReturn === true);
  const ordinalOk = (h: HookDecl) => at?.ordinal === undefined || at.ordinal < 0 || h.ordinal === at.ordinal;
  if (pos === "INVOKE") {
    const ldc = at?.value === "INVOKE_STRING" ? ldcOf(at) : undefined;
    found = found.filter((h) => sameTarget(h.target, at?.target) && h.ldc === ldc && ordinalOk(h));
  }
  if (pos === "FIELD") {
    const op = at?.opcode;
    const want = op === 0xb4 || op === 0xb2 ? "get" : op === 0xb5 || op === 0xb3 ? "put" : undefined;
    found = found.filter((h) => sameField(h.target, at?.target) && (!want || h.fieldOp === want) && (op === undefined || (op === 0xb2 || op === 0xb3) === (h.targetStatic === true)) && ordinalOk(h));
  }
  if (pos === "NEW") found = found.filter((h) => sameNew(h.target, at?.target) && ordinalOk(h));
  if (pos === "STORE" || pos === "LOAD") found = found.filter((h) => !!h.local && localMatches(inj, h, at) && ordinalOk(h));
  if (pos === "VAR") {
    const v = at?.value;
    found = found.filter(
      (h) =>
        h.varAt === v &&
        !!h.local &&
        localMatches(inj, h, at) &&
        (v === "INVOKE" || v === "INVOKE_ASSIGN" ? sameTarget(h.target, at?.target) && ordinalOk(h) : v === "FIELD" ? sameField(h.target, at?.target) && ordinalOk(h) : v === "RETURN" ? ordinalOk(h) : true),
    );
  }
  if (pos === "CONSTANT") {
    // @ModifyConstant: its @Constant list and ordinal; @ModifyExpressionValue: the @At's args and ordinal.
    const spec = inj.kind === "modifyConstant" ? inj.extra.constant : at ? [constantOfAt(at) ?? {}] : undefined;
    const ord = inj.kind === "modifyConstant" ? inj.extra.ordinal : at?.ordinal;
    found = found.filter((h) => constantMatches(h.constant, spec) && (typeof ord !== "number" || ord < 0 || h.ordinal === ord));
  }
  if (pos === "ARG") found = found.filter((h) => h.param === argTarget(inj, h.method.slice(h.method.indexOf("(")), h.static === true));
  return found;
}

/** INVOKE_STRING's string: @At(args = "ldc=..."). */
export function ldcOf(at: AtSpec): string | undefined {
  const a = at.args.find((x) => x.startsWith("ldc="));
  return a === undefined ? undefined : a.slice(4);
}

/**
 * Game methods that really pause the game (they wait for the browser: a world starting or saving, a
 * frame, a click or key that can start a world). TeaVM marks most game methods async (773 of 818
 * hooked ones), so the build's "suspends" flag on a redirect slot can't tell these apart: live weaving
 * refused 293 parts on it (run 48540185602). Compiled hooks already call async-marked game methods from
 * the page; a woven copy runs only while the game's fiber runs normally. These stay refused.
 */
const PAUSING_OWNERS = ["net/minecraft/client/gui/screens/worldselection/", "net/minecraft/world/level/storage/LevelStorageSource", "net/minecraft/client/server/IntegratedServer", "net/minecraft/server/MinecraftServer", "net/lax1dude/"];
const PAUSING_METHODS = new Set([
  "net/minecraft/client/Minecraft.run",
  "net/minecraft/client/Minecraft.runTick",
  "net/minecraft/client/Minecraft.renderFrame",
  "net/minecraft/client/Minecraft.disconnect",
  "net/minecraft/client/Minecraft.disconnectWithProgressScreen",
  "net/minecraft/client/Minecraft.disconnectWithSavingScreen",
  "net/minecraft/client/Minecraft.doWorldLoad",
  "net/minecraft/client/Minecraft.setScreen",
  "net/minecraft/client/Minecraft.stop",
  "net/minecraft/client/Minecraft.destroy",
  "net/minecraft/client/Minecraft.close",
  "net/minecraft/client/Options.save",
  "net/minecraft/client/MouseHandler.onButton",
  "net/minecraft/client/MouseHandler.eaglerPumpEvents",
  "net/minecraft/client/KeyboardHandler.keyPress",
  "net/minecraft/client/KeyboardHandler.eaglerPumpEvents",
]);
const PAUSING_NAMES = new Set(["mouseClicked", "mouseReleased", "keyPressed", "onPress", "onClick", "onClose", "removed", "tick"]);
/** Whether a game method (owner, "name(desc)") is one that really pauses the game (see above). */
export function reallyPauses(owner: string, method: string): boolean {
  const name = method.slice(0, method.indexOf("("));
  if (PAUSING_OWNERS.some((p) => owner.startsWith(p))) return true;
  if (PAUSING_METHODS.has(`${owner}.${name}`)) return true;
  // A screen's input handlers and lifecycle can start or leave a world.
  return owner.startsWith("net/minecraft/client/gui/screens/") && PAUSING_NAMES.has(name);
}
