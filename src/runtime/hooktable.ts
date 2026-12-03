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
 */
import type { AtSpec, Injector, InjectorKind, Selector } from "../mixin.ts";
import type { BaseIndex } from "../scan.ts";
import { parseMethodDesc } from "./values.ts";

export type HookAt = "HEAD" | "RETURN" | "TAIL" | "INVOKE" | "CONSTANT" | "ARG" | "METHOD";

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
}

export interface HookTable {
  schema: 1;
  kind: "hooktable";
  baseBuildId: string;
  minecraftVersion: string;
  hooks: HookDecl[];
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
}

export function baseIndexOf(t: HookTable): BaseIndex {
  const peers = new Set<string>();
  for (const k of t.peers ?? []) {
    const parts = k.split("&");
    if (parts[0] !== "java/lang/Object") peers.add(parts[0]);
    else if (parts.length === 2) peers.add(parts[1]);
  }
  return { baseBuildId: t.baseBuildId, classes: new Map(Object.entries(t.classes).map(([k, v]) => [k, new Set(v)])), ...(t.peers ? { peers } : {}) };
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
  if (kind === "inject") return v === "HEAD" || v === "RETURN" || v === "TAIL" ? v : v === "INVOKE" || v === "INVOKE_STRING" ? "INVOKE" : null;
  if (kind === "modifyReturnValue") return v === "RETURN" ? "RETURN" : null;
  if (CALL_SITE_KINDS.has(kind)) return v === "INVOKE" ? "INVOKE" : null;
  if (kind === "modifyVariable") return v === "HEAD" ? "ARG" : null;
  if (kind === "modifyConstant") return "CONSTANT";
  if (kind === "wrapMethod" || kind === "overwrite") return "METHOD";
  return null;
}

/** The @At specs an injector binds at; at-less kinds (constant, method) bind once with null. */
export function atsOf(inj: Injector): (AtSpec | null)[] {
  return inj.kind === "modifyConstant" || inj.kind === "wrapMethod" || inj.kind === "overwrite" || inj.at.length === 0 ? [null] : inj.at;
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

/** Hooks that one injector (for one target class, method selector and @At) binds to. */
export function matchHooks(hooks: readonly HookDecl[], target: string, sel: Selector, inj: Injector, at: AtSpec | null): HookDecl[] {
  const pos = hookPositionFor(inj.kind, at);
  if (!pos) return [];
  let found = hooks.filter((h) => h.owner === target && h.at === pos && (sel.desc ? h.method === sel.name + sel.desc : methodName(h.method) === sel.name));
  if (!sel.desc && sel.name !== "<init>" && new Set(found.map((h) => h.method)).size > 1) return []; // ambiguous overloads ("<init>": every constructor)
  if (inj.kind === "modifyReturnValue") found = found.filter((h) => h.modifyReturn === true);
  if (pos === "INVOKE") {
    const ldc = at?.value === "INVOKE_STRING" ? ldcOf(at) : undefined;
    found = found.filter((h) => sameTarget(h.target, at?.target) && h.ldc === ldc && (at?.ordinal === undefined || at.ordinal < 0 || h.ordinal === at.ordinal));
  }
  if (pos === "CONSTANT") found = found.filter((h) => constantMatches(h.constant, inj.extra.constant) && (typeof inj.extra.ordinal !== "number" || inj.extra.ordinal < 0 || h.ordinal === inj.extra.ordinal));
  if (pos === "ARG") found = found.filter((h) => h.param === argTarget(inj, h.method.slice(h.method.indexOf("(")), h.static === true));
  return found;
}

/** INVOKE_STRING's string: @At(args = "ldc=..."). */
export function ldcOf(at: AtSpec): string | undefined {
  const a = at.args.find((x) => x.startsWith("ldc="));
  return a === undefined ? undefined : a.slice(4);
}
