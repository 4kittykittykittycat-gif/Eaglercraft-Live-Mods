/**
 * Handle-based glue between a compiled game (Wasm or JS) and the runtime.
 *
 * The game never hands real objects to JS. It passes small integer handles, and the bridge calls
 * back into exported game functions with those handles. That works the same for TeaVM's Wasm-GC and
 * JS outputs, and it means a mod can only reach game objects the bridge chooses to expose.
 */
import type { Bridge } from "./interp.ts";
import type { HookTable } from "./hooktable.ts";
import type { ModRuntime } from "./runtime.ts";
import { HostError, HostRef, parseMethodDesc } from "./values.ts";

/** Game-side implementations, keyed "owner.name(desc)" (methods) and "owner.name:desc" (fields). Objects travel as handles. */
export interface BridgeSpec {
  methods: Record<string, (self: number, args: unknown[]) => unknown>;
  fields?: Record<string, { get?: (self: number) => unknown; set?: (self: number, value: unknown) => void }>;
}

export class HandleRefs {
  private readonly refs = new Map<string, HostRef>();
  /** Canonical HostRef per (class, handle), so side tables and identity checks are stable. 0 = null. */
  ref(cls: string, handle: number): HostRef | null {
    if (!handle) return null;
    const k = `${cls}#${handle}`;
    let r = this.refs.get(k);
    if (!r) this.refs.set(k, (r = new HostRef(cls, handle, handle)));
    return r;
  }
  forget(handle: number): void {
    for (const [k, r] of this.refs) if (r.handle === handle) this.refs.delete(k);
  }
}

const unwrap = (v: unknown) => (v instanceof HostRef ? v.handle : v === null ? 0 : v);

function wrap(refs: HandleRefs, desc: string, v: unknown): unknown {
  if (desc.startsWith("L") && desc !== "Ljava/lang/String;") return refs.ref(desc.slice(1, -1), Number(v));
  return v;
}

export function handleBridge(spec: BridgeSpec, refs: HandleRefs): Bridge {
  return {
    invoke(owner, name, desc, self, args) {
      const key = `${owner}.${name}${desc}`;
      const fn = spec.methods[key];
      if (!fn) throw new HostError("UNSUPPORTED", `game method ${key} is not exposed by this build`, key);
      return wrap(refs, parseMethodDesc(desc).ret, fn(self ? (self.handle as number) : 0, args.map(unwrap)));
    },
    getField(owner, name, desc, self) {
      const key = `${owner}.${name}:${desc}`;
      const f = spec.fields?.[key]?.get;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not readable in this build`, key);
      return wrap(refs, desc, f(self ? (self.handle as number) : 0));
    },
    setField(owner, name, desc, self, value) {
      const key = `${owner}.${name}:${desc}`;
      const f = spec.fields?.[key]?.set;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not writable in this build`, key);
      f(self ? (self.handle as number) : 0, unwrap(value));
    },
  };
}

/** What a game's hook sites call. Void hooks return 1 to cancel; value hooks return the (possibly new) value. */
export interface HookGlue {
  fireVoid(id: number, self: number, ...args: unknown[]): number;
  fireValue(id: number, self: number, value: unknown, ...args: unknown[]): unknown;
}

export function hookGlue(runtime: ModRuntime, table: HookTable, refs: HandleRefs): HookGlue {
  const shapes = new Map(
    table.hooks.map((h) => {
      const sig = parseMethodDesc(h.method.slice(h.method.indexOf("(")));
      return [h.id, { owner: h.owner, params: sig.params, ret: sig.ret }] as const;
    }),
  );
  const toArgs = (id: number, raw: unknown[]) => shapes.get(id)!.params.map((p, i) => wrap(refs, p, raw[i]));
  return {
    fireVoid(id, self, ...raw) {
      const s = shapes.get(id)!;
      return runtime.fire(id, refs.ref(s.owner, self), toArgs(id, raw)).cancel ? 1 : 0;
    },
    fireValue(id, self, value, ...raw) {
      const s = shapes.get(id)!;
      const r = runtime.fire(id, refs.ref(s.owner, self), toArgs(id, raw), value);
      return s.ret.startsWith("L") && s.ret !== "Ljava/lang/String;" ? unwrap(r.value) : r.value;
    },
  };
}
