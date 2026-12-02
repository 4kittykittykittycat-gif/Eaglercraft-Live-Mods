/**
 * Hook table (specs/name-map-and-hook-table.md, C2): the hooks compiled into a base build, plus the
 * members the bridge exposes. Shared by the verdict scanner (NO_HOOK rule) and the runtime binder,
 * so a jar that scans as live-capable always binds.
 */
import type { InjectorKind, Selector } from "../mixin.ts";
import type { BaseIndex } from "../scan.ts";

export type HookAt = "HEAD" | "RETURN" | "TAIL";

export interface HookDecl {
  id: number;
  owner: string; // internal name
  method: string; // name + descriptor
  at: HookAt;
  cancellable?: boolean;
  /** RETURN hook that passes the return value through handlers (@ModifyReturnValue, CIR.setReturnValue). */
  modifyReturn?: boolean;
  static?: boolean;
}

export interface HookTable {
  schema: 1;
  kind: "hooktable";
  baseBuildId: string;
  minecraftVersion: string;
  hooks: HookDecl[];
  /** BaseIndex: class -> member keys the bridge provides ("name(desc)" methods, "name:desc" fields). */
  classes: Record<string, string[]>;
}

export function baseIndexOf(t: HookTable): BaseIndex {
  return { baseBuildId: t.baseBuildId, classes: new Map(Object.entries(t.classes).map(([k, v]) => [k, new Set(v)])) };
}

const methodName = (key: string) => key.slice(0, key.indexOf("("));

/** Which @At values each injector kind can use, and how they map onto hook positions. */
export function hookPositionFor(kind: InjectorKind, at: string): HookAt | null {
  if (kind === "inject") return at === "HEAD" || at === "RETURN" || at === "TAIL" ? at : null;
  if (kind === "modifyReturnValue") return at === "RETURN" ? "RETURN" : null;
  return null;
}

/** Hooks that a selector + position could bind to. Name-only selectors must resolve to exactly one method. */
export function matchHooks(hooks: readonly HookDecl[], target: string, sel: Selector, kind: InjectorKind, at: string): HookDecl[] {
  const pos = hookPositionFor(kind, at);
  if (!pos) return [];
  const found = hooks.filter(
    (h) =>
      h.owner === target &&
      h.at === pos &&
      (sel.desc ? h.method === sel.name + sel.desc : methodName(h.method) === sel.name) &&
      (kind !== "modifyReturnValue" || h.modifyReturn === true),
  );
  if (!sel.desc && new Set(found.map((h) => h.method)).size > 1) return []; // ambiguous overloads
  return found;
}
