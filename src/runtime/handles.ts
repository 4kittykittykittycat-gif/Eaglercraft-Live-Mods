/**
 * Handle-based glue between a compiled game (Wasm or JS) and the runtime.
 *
 * The game never hands real objects to JS. It passes small integer handles, and the bridge calls
 * back into exported game functions with those handles. That works the same for TeaVM's Wasm-GC and
 * JS outputs, and it means a mod can only reach game objects the bridge chooses to expose.
 */
import type { Bridge, Interp } from "./interp.ts";
import type { HookTable } from "./hooktable.ts";
import type { ModRuntime } from "./runtime.ts";
import type { PeerHost } from "./peers.ts";
import { GameThrow, HostError, HostRef, JLambda, JObject, JavaThrow, parseMethodDesc } from "./values.ts";
import { JFile, JPath, JReader, JWriter } from "./vfs.ts";
import { callShape, isCallSite } from "./hooktable.ts";

/** Game-side implementations, keyed "owner.name(desc)" (methods) and "owner.name:desc" (fields). Objects travel as handles. */
export interface BridgeSpec {
  methods: Record<string, (self: number, args: unknown[]) => unknown>;
  /** "owner.<init>(desc)V" -> makes the object, returns its handle. */
  ctors?: Record<string, (args: unknown[]) => unknown>;
  fields?: Record<string, { get?: (self: number) => unknown; set?: (self: number, value: unknown) => void }>;
}

export class HandleRefs {
  private readonly refs = new Map<string, HostRef>();
  /** Mod values behind peer handles: when the game hands one back (mc.screen), mod code gets its own object. */
  readonly peerTargets = new Map<number, unknown>();
  /** Set by PeerHost: turns mod objects and lambdas into game objects. */
  peers: PeerHost | null = null;
  /** Set by the page when the client has them: game-side text readers/writers for mod files (vfs.ts). */
  io: { reader(text: string): number; writer(): number; writerText(h: number): string } | null = null;
  /** Set by the page when the build has it: the last Java exception a bridge export saw ("class\nmessage"), then cleared. */
  lastError: (() => string | null) | null = null;
  /** Writers handed to the game during one bridge call: their text goes back into the mod's writer after it. */
  readonly pendingWriters: { h: number; w: JWriter }[] = [];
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

const STRING = "Ljava/lang/String;";

/** Interpreter value -> raw game value for a parameter of type `desc` (mod objects and lambdas become their peers). */
export function unwrapValue(refs: HandleRefs, v: unknown, desc: string | undefined, vm?: Interp): unknown {
  if (v instanceof HostRef) return v.handle;
  // A mod file's reader/writer (vfs.ts) where the game wants java.io.Reader/Writer: a game-side copy.
  if (v instanceof JReader && refs.io && (desc === "Ljava/io/Reader;" || desc === "Ljava/lang/Object;" || desc === "Ljava/lang/Readable;")) {
    const text = v.text.slice(v.pos);
    v.pos = v.text.length;
    return refs.io.reader(text);
  }
  if (v instanceof JWriter && refs.io && (desc === "Ljava/io/Writer;" || desc === "Ljava/lang/Appendable;" || desc === "Ljava/lang/Object;")) {
    const h = refs.io.writer();
    refs.pendingWriters.push({ h, w: v });
    return h;
  }
  if (v === null || v === undefined) return desc && desc.length === 1 ? 0 : 0;
  if (v instanceof JObject || v instanceof JLambda) {
    if (v instanceof JObject && v.host) return v.host.handle;
    const type = desc?.startsWith("L") && desc !== STRING ? desc.slice(1, -1) : "java/lang/Object";
    const h = refs.peers?.handleFor(v, type, vm) ?? 0;
    if (h) return h;
    const what = v instanceof JObject ? v.cls.name.replace(/\//g, ".") : `a lambda (${v.iface.replace(/\//g, ".")})`;
    throw new HostError("UNSUPPORTED", `${what} can't be passed to the game as ${type.replace(/\//g, ".")} in this build`);
  }
  if (desc?.startsWith("L") && desc !== STRING && typeof v === "object") {
    const h = refs.peers?.handleFor(v, desc.slice(1, -1), vm) ?? 0;
    if (h) return h;
  }
  return v;
}

/** Raw game value -> interpreter value for type `desc` (handles become HostRefs, or the mod object behind a peer). */
export function wrapValue(refs: HandleRefs, desc: string, v: unknown): unknown {
  // Files and paths the game hands out (Minecraft.gameDirectory...) are the mod's virtual game folder:
  // mods never reach the device's files (vfs.ts).
  if ((desc === "Ljava/io/File;" || desc === "Ljava/nio/file/Path;") && Number(v)) return desc === "Ljava/io/File;" ? new JFile("/") : new JPath("/");
  if (desc.startsWith("L") && desc !== STRING) {
    const h = Number(v);
    const t = refs.peerTargets.get(h);
    if (t !== undefined) return t;
    return refs.ref(desc.slice(1, -1), h);
  }
  return v;
}

const wrap = wrapValue;

/**
 * Runs a call into the game; a Java exception the game throws comes back as a GameThrow (class and
 * message), which mod code can catch like the JVM would let it. Runtime errors pass through.
 */
export function gameCall<T>(refs: HandleRefs, f: () => T): T {
  try {
    return f();
  } catch (e) {
    if (e instanceof HostError || e instanceof JavaThrow || e instanceof GameThrow || !refs.lastError) throw e;
    let text: string | null = null;
    try {
      text = refs.lastError();
    } catch {
      text = null;
    }
    if (!text) throw e;
    const nl = text.indexOf("\n");
    throw new GameThrow((nl < 0 ? text : text.slice(0, nl)).replace(/\./g, "/"), nl < 0 ? null : text.slice(nl + 1));
  }
}

export function handleBridge(spec: BridgeSpec, refs: HandleRefs): Bridge {
  return {
    get peer() {
      return refs.peers ?? undefined;
    },
    invoke(owner, name, desc, self, args, vm) {
      const key = `${owner}.${name}${desc}`;
      const fn = spec.methods[key];
      if (!fn) throw new HostError("UNSUPPORTED", `game method ${key} is not exposed by this build`, key);
      const sig = parseMethodDesc(desc);
      const mark = refs.pendingWriters.length;
      try {
        const raw = args.map((a, i) => unwrapValue(refs, a, sig.params[i], vm));
        return wrap(refs, sig.ret, gameCall(refs, () => fn(self ? (self.handle as number) : 0, raw)));
      } finally {
        // Text the game wrote into a stand-in writer goes back into the mod's writer.
        for (const { h, w } of refs.pendingWriters.splice(mark)) w.buf += refs.io!.writerText(h);
      }
    },
    getField(owner, name, desc, self) {
      const key = `${owner}.${name}:${desc}`;
      const f = spec.fields?.[key]?.get;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not readable in this build`, key);
      return wrap(refs, desc, gameCall(refs, () => f(self ? (self.handle as number) : 0)));
    },
    construct(owner, desc, args, vm) {
      const key = `${owner}.<init>${desc}`;
      const fn = spec.ctors?.[key];
      if (!fn) throw new HostError("UNSUPPORTED", `new ${owner.replace(/\//g, ".")}${desc} is not exposed by this build`, key);
      const ps = parseMethodDesc(desc).params;
      const raw = args.map((a, i) => unwrapValue(refs, a, ps[i], vm));
      return refs.ref(owner, Number(gameCall(refs, () => fn(raw))));
    },
    setField(owner, name, desc, self, value, vm) {
      const key = `${owner}.${name}:${desc}`;
      const f = spec.fields?.[key]?.set;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not writable in this build`, key);
      const raw = unwrapValue(refs, value, desc, vm);
      gameCall(refs, () => f(self ? (self.handle as number) : 0, raw));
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
  fireCall(id: number, self: number, receiver: number, args: unknown[], enclosing: unknown[], locals?: unknown[]): unknown;
  /** CONSTANT / STORE / LOAD: value in, value out (locals: the site's local variables, if the build passes them). */
  fireConst(id: number, self: number, value: unknown, enclosing: unknown[], locals?: unknown[]): unknown;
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
      const t = h.target && isCallSite(h.at) ? callShape(h) : null;
      const c = h.constant;
      const valueDesc = h.at === "STORE" || h.at === "LOAD" ? (h.local?.desc ?? "I") : c?.string !== undefined ? STRING : "I";
      const locals = Array.isArray(h.locals) ? h.locals.map((l) => l.desc) : [];
      return [h.id, { owner: h.owner, params: sig.params, ret: sig.ret, t, tsig: t ? parseMethodDesc(t.desc) : null, valueDesc, locals }] as const;
    }),
  );
  const wrapAll = (descs: string[], raw: unknown[]) => descs.slice(0, raw.length).map((p, i) => wrap(refs, p, raw[i]));
  const out = (desc: string, v: unknown) => (desc.startsWith("L") && desc !== STRING ? unwrapValue(refs, v, desc) : v);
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
    fireCall(id, self, receiver, rawArgs, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const t = s.t!, tsig = s.tsig!;
      const original = orig(id);
      const r = runtime.fireCall(
        id,
        refs.ref(s.owner, self),
        receiver ? refs.ref(t.owner, receiver) : null,
        wrapAll(tsig.params, rawArgs),
        wrapAll(s.params, rawEnclosing),
        (recv, xs) => wrap(refs, tsig.ret, original(t.static ? 0 : Number(unwrapValue(refs, recv, `L${t.owner};`)), xs.map((x, i) => unwrapValue(refs, x, tsig.params[i])))),
        wrapAll(s.locals, rawLocals),
      );
      cancelled = r.cancel;
      cancelVal = r.cancelValue;
      return r.cancel ? undefined : out(tsig.ret, r.value);
    },
    fireConst(id, self, value, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const d = s.valueDesc;
      return out(d, runtime.fireConst(id, refs.ref(s.owner, self), d.startsWith("L") && d !== STRING ? wrap(refs, d, value) : value, wrapAll(s.params, rawEnclosing), wrapAll(s.locals, rawLocals)));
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
      const r = runtime.fireMethod(id, refs.ref(s.owner, self), wrapAll(s.params, rawArgs), (xs) => wrap(refs, s.ret, original(self, xs.map((x, i) => unwrapValue(refs, x, s.params[i])))));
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
