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
import { parseTarget } from "./hooktable.ts";

/** Game-side implementations, keyed "owner.name(desc)" (methods) and "owner.name:desc" (fields). Objects travel as handles. */
export interface BridgeSpec {
  methods: Record<string, (self: number, args: unknown[]) => unknown>;
  /** "owner.<init>(desc)V" -> makes the object, returns its handle. */
  ctors?: Record<string, (args: unknown[]) => unknown>;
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
    construct(owner, desc, args) {
      const key = `${owner}.<init>${desc}`;
      const fn = spec.ctors?.[key];
      if (!fn) throw new HostError("UNSUPPORTED", `new ${owner.replace(/\//g, ".")}${desc} is not exposed by this build`, key);
      return refs.ref(owner, Number(fn(args.map(unwrap))));
    },
    setField(owner, name, desc, self, value) {
      const key = `${owner}.${name}:${desc}`;
      const f = spec.fields?.[key]?.set;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not writable in this build`, key);
      f(self ? (self.handle as number) : 0, unwrap(value));
    },
  };
}

/** What a game's hook sites call. Values cross as raw game values: numbers, strings, object handles. */
export interface HookGlue {
  /** HEAD/RETURN/TAIL with void result: returns 1 to cancel. */
  fireVoid(id: number, self: number, ...args: unknown[]): number;
  /** RETURN with value (@ModifyReturnValue): returns the (possibly new) value. */
  fireValue(id: number, self: number, value: unknown, ...args: unknown[]): unknown;
  /** INVOKE call site: returns the call's value. Afterwards takeCancel() says whether to return from the enclosing method. */
  fireCall(id: number, self: number, receiver: number, args: unknown[], enclosing: unknown[]): unknown;
  fireConst(id: number, self: number, value: unknown, enclosing: unknown[]): unknown;
  fireArg(id: number, self: number, value: unknown, enclosing: unknown[]): unknown;
  /** METHOD (@WrapMethod/@Overwrite): returns the method's result. */
  fireMethod(id: number, self: number, args: unknown[]): unknown;
  /** 1 if the last fireCall asked to return from the enclosing method (then cancelValue() is the value). */
  takeCancel(): number;
  cancelValue(): unknown;
}

/**
 * The game's "do the real thing" functions for INVOKE and METHOD hooks, by hook id.
 * INVOKE: (receiverHandle, rawArgs) -> raw result. METHOD: (selfHandle, rawArgs) -> raw result.
 */
export type Originals = Record<number, (handle: number, args: unknown[]) => unknown>;

export function hookGlue(runtime: ModRuntime, table: HookTable, refs: HandleRefs, originals: Originals = {}): HookGlue {
  const shapes = new Map(
    table.hooks.map((h) => {
      const sig = parseMethodDesc(h.method.slice(h.method.indexOf("(")));
      const t = h.target ? parseTarget(h.target) : null;
      return [h.id, { owner: h.owner, params: sig.params, ret: sig.ret, t, tsig: t ? parseMethodDesc(t.desc) : null }] as const;
    }),
  );
  const wrapAll = (descs: string[], raw: unknown[]) => descs.slice(0, raw.length).map((p, i) => wrap(refs, p, raw[i]));
  const out = (desc: string, v: unknown) => (desc.startsWith("L") && desc !== "Ljava/lang/String;" ? unwrap(v) : v);
  const orig = (id: number) => {
    const f = originals[id];
    if (!f) throw new HostError("INTERNAL", `game has no original for hook ${id}`);
    return f;
  };
  let cancelled = false;
  let cancelVal: unknown;
  return {
    fireVoid(id, self, ...raw) {
      const s = shapes.get(id)!;
      const r = runtime.fire(id, refs.ref(s.owner, self), wrapAll(s.params, raw));
      if (r.cancel) cancelVal = out(s.ret, r.value); // HEAD cancel on a non-void method: the site reads cancelValue()
      return r.cancel ? 1 : 0;
    },
    fireValue(id, self, value, ...raw) {
      const s = shapes.get(id)!;
      const r = runtime.fire(id, refs.ref(s.owner, self), wrapAll(s.params, raw), wrap(refs, s.ret, value));
      return out(s.ret, r.value);
    },
    fireCall(id, self, receiver, rawArgs, rawEnclosing) {
      const s = shapes.get(id)!;
      const t = s.t!, tsig = s.tsig!;
      const original = orig(id);
      const r = runtime.fireCall(
        id,
        refs.ref(s.owner, self),
        receiver ? refs.ref(t.owner, receiver) : null,
        wrapAll(tsig.params, rawArgs),
        wrapAll(s.params, rawEnclosing),
        (recv, xs) => wrap(refs, tsig.ret, original(Number(unwrap(recv)), xs.map(unwrap))),
      );
      cancelled = r.cancel;
      cancelVal = r.cancelValue;
      return r.cancel ? undefined : out(tsig.ret, r.value);
    },
    fireConst(id, self, value, rawEnclosing) {
      const s = shapes.get(id)!;
      return runtime.fireConst(id, refs.ref(s.owner, self), value, wrapAll(s.params, rawEnclosing));
    },
    fireArg(id, self, value, rawEnclosing) {
      const s = shapes.get(id)!;
      const h = table.hooks.find((x) => x.id === id)!;
      const p = s.params[h.param ?? 0];
      return out(p, runtime.fireArg(id, refs.ref(s.owner, self), wrap(refs, p, value), wrapAll(s.params, rawEnclosing)));
    },
    fireMethod(id, self, rawArgs) {
      const s = shapes.get(id)!;
      const original = orig(id);
      const r = runtime.fireMethod(id, refs.ref(s.owner, self), wrapAll(s.params, rawArgs), (xs) => wrap(refs, s.ret, original(self, xs.map(unwrap))));
      return out(s.ret, r);
    },
    takeCancel() {
      const c = cancelled;
      cancelled = false;
      return c ? 1 : 0;
    },
    cancelValue() {
      return cancelVal;
    },
  };
}
