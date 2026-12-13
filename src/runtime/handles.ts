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
import { GameThrow, HostError, HostRef, JArray, JBox, JClassRef, JLambda, JObject, JOptional, JavaThrow, parseMethodDesc } from "./values.ts";
import { JFile, JPath, JReader, JWriter } from "./vfs.ts";
import { JIterator, JList, JMap, box, mapEntries } from "./classlib.ts";
import { JListIter, JLogger, JSet, JStream, items } from "./jutil.ts";
import { callShape, isCallSite } from "./hooktable.ts";

/** Game-side implementations, keyed "owner.name(desc)" (methods) and "owner.name:desc" (fields). Objects travel as handles. */
export interface BridgeSpec {
  /** Virtual dispatch the page does itself (weave-hooks): "name(desc)" -> the game classes declaring it. */
  declarers?: Record<string, string[]>;
  /** A game class -> its superclass (internal names). */
  supers?: Record<string, string>;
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
  /**
   * Set by the page when the build has the helpers (javagen: lmStr, lmBox, lmKind, lmArr*...): Java
   * strings, boxed numbers and arrays where the game takes or returns Object or an array.
   */
  values: GameValues | null = null;
  /**
   * Set by the page when the build has the Java side (ui-src Deferred.java): queues a deferred game call
   * (kind, argument handle) that Java runs at the next Minecraft.tick, outside any JS frame.
   */
  defer: ((kind: number, arg: number) => boolean) | null = null;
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

/** The game-side helpers for values that aren't game objects (see HandleRefs.values). */
export interface GameValues {
  str(s: string): number;
  box(kind: number, v: number): number;
  boxLong(v: bigint): number;
  kind(h: number): number;
  strOf(h: number): string;
  numOf(h: number): number;
  longOf(h: number): bigint;
  /** A new game array of type desc ("[I", "[Lpkg/T;"), or 0 if the build has no maker for it. */
  newArray(desc: string, n: number): number;
  arrLen(h: number): number;
  arrGet(h: number, i: number): number;
  arrSet(h: number, i: number, v: number): void;
  arrGetN(h: number, i: number): number;
  arrSetN(h: number, i: number, v: number): void;
  arrGetJ(h: number, i: number): bigint;
  arrSetJ(h: number, i: number, v: bigint): void;
  /** A new game collection (1 ArrayList, 2 LinkedHashSet, 3 LinkedHashMap); absent in older builds. */
  newColl?(kind: number): number;
  collAdd?(c: number, v: number): void;
  mapPut?(m: number, k: number, v: number): void;
  iterOf?(c: number): number;
  /** Game-side instanceof (javagen lmIsA): 1 yes, 0 no, -1 this build can't tell; absent in older builds. */
  isA?(h: number, cls: string): number;
  /** A game object's runtime class, dotted (javagen lmClassOf); absent in older builds. */
  classOf?(h: number): string | null;
  /** A game stream's elements as a game Object[] (javagen lmStreamArr; consumes the stream); absent in older builds. */
  streamArr?(h: number): number;
  /** java.util.Optional.ofNullable(value handle, 0 = empty) as a game Optional (javagen lmOpt); absent in older builds. */
  newOpt?(v: number): number;
  /** A game Optional's value handle, 0 when empty (javagen lmOptGet); absent in older builds. */
  optGet?(h: number): number;
}

/** Types a mod Optional can be handed to the game as (a game Optional is made). */
const AS_OPTIONAL = new Set(["Ljava/util/Optional;", "Ljava/lang/Object;"]);

/**
 * A mod iterator where the game takes an Iterator (Guava's Iterators.size...): what's left of it, as a
 * game iterator over a copy. The mod's iterator is used up, as the game would have used it up.
 */
function toGameIterator(refs: HandleRefs, v: unknown, vm?: Interp): number {
  const g = refs.values;
  if (!g?.newColl || !g.collAdd || !g.iterOf || !vm) return 0;
  let rest: unknown[];
  if (v instanceof JIterator) {
    rest = v.items.slice(v.i);
    v.i = v.items.length;
  } else if (v instanceof JListIter) {
    rest = v.l.items.slice(v.i);
    v.i = v.l.items.length;
  } else if (v instanceof JObject && vm.isInstance(v, "java/util/Iterator")) {
    rest = [];
    while (vm.callVirtual(v, "hasNext", "()Z", [])) rest.push(vm.callVirtual(v, "next", "()Ljava/lang/Object;", []));
  } else return 0;
  const h = g.newColl(1);
  for (const x of rest) g.collAdd(h, x === null || x === undefined ? 0 : toGameObject(refs, x, "Ljava/lang/Object;", vm));
  return g.iterOf(h);
}

/** JDK collection types a mod List/Set/Map can be handed to the game as (a game copy is made). */
const AS_LIST = new Set(["Ljava/util/List;", "Ljava/util/Collection;", "Ljava/lang/Iterable;", "Ljava/util/ArrayList;", "Ljava/util/AbstractList;", "Ljava/util/AbstractCollection;", "Ljava/util/SequencedCollection;", "Ljava/lang/Object;"]);
const AS_SET = new Set(["Ljava/util/Set;", "Ljava/util/Collection;", "Ljava/lang/Iterable;", "Ljava/util/HashSet;", "Ljava/util/LinkedHashSet;", "Ljava/util/SequencedSet;", "Ljava/util/SequencedCollection;", "Ljava/util/AbstractSet;", "Ljava/util/AbstractCollection;", "Ljava/lang/Object;"]);
const AS_MAP = new Set(["Ljava/util/Map;", "Ljava/util/HashMap;", "Ljava/util/LinkedHashMap;", "Ljava/util/SequencedMap;", "Ljava/util/AbstractMap;", "Ljava/lang/Object;"]);

/** A mod collection as a game collection (a copy, elements converted), or 0 if this type can't take one. */
function toGameCollection(refs: HandleRefs, v: JList | JSet | JMap, desc: string, vm?: Interp): number {
  const g = refs.values;
  if (!g?.newColl || !g.collAdd || !g.mapPut) return 0;
  const O = "Ljava/lang/Object;";
  if (v instanceof JMap) {
    if (!AS_MAP.has(desc) || !vm) return 0;
    const h = g.newColl(3);
    for (const [k, x] of mapEntries(v, vm)) g.mapPut(h, toGameObject(refs, k, O, vm), x === null || x === undefined ? 0 : toGameObject(refs, x, O, vm));
    return h;
  }
  if (!(v instanceof JList ? AS_LIST : AS_SET).has(desc) || !vm) return 0;
  const h = g.newColl(v instanceof JList ? 1 : 2);
  for (const x of items(v, vm)) g.collAdd(h, x === null || x === undefined ? 0 : toGameObject(refs, x, O, vm));
  return h;
}

/** Box kinds shared with the generated helpers (javagen box/kind). */
const BOX_KIND: Record<string, number> = { "java/lang/Integer": 2, "java/lang/Long": 3, "java/lang/Double": 4, "java/lang/Float": 5, "java/lang/Boolean": 6, "java/lang/Character": 7, "java/lang/Short": 8, "java/lang/Byte": 9 };
const KIND_BOX = Object.fromEntries(Object.entries(BOX_KIND).map(([k, v]) => [v, k])) as Record<number, string>;
/** Types a String or a boxed number can be passed as, or come back as (then the value is checked). */
const OBJECT_LIKE = new Set(["Ljava/lang/Object;", "Ljava/lang/CharSequence;", "Ljava/lang/Comparable;", "Ljava/io/Serializable;", "Ljava/lang/Number;", "Ljava/lang/constant/Constable;"]);

/** A mod value as a game object handle (strings and boxes through the helpers), for Object slots. */
function toGameObject(refs: HandleRefs, v: unknown, desc: string, vm?: Interp): number {
  const g = refs.values;
  if (typeof v === "string") {
    if (!g) throw new HostError("UNSUPPORTED", "a string can't be passed to the game as an object in this build");
    return g.str(v);
  }
  if (v instanceof JBox) {
    if (!g) throw new HostError("UNSUPPORTED", "a boxed number can't be passed to the game as an object in this build");
    return v.cls === "java/lang/Long" ? g.boxLong(v.v as bigint) : g.box(BOX_KIND[v.cls] ?? 4, Number(v.v));
  }
  return Number(unwrapValue(refs, v, desc, vm)) || 0;
}

/** A mod array as a new game array of type desc (a copy, element by element). */
function toGameArray(refs: HandleRefs, a: JArray, desc: string, vm?: Interp): number {
  const g = refs.values;
  if (!g) throw new HostError("UNSUPPORTED", "arrays can't be passed to the game in this build");
  const h = g.newArray(desc, a.length) || (desc.startsWith("[L") ? g.newArray("[Ljava/lang/Object;", a.length) : 0);
  if (!h) throw new HostError("UNSUPPORTED", `arrays of type ${desc} can't be passed to the game in this build`);
  const el = desc.slice(1);
  const data = a.data as ArrayLike<unknown>;
  for (let i = 0; i < a.length; i++) {
    const x = data[i];
    if (el === "J") g.arrSetJ(h, i, x as bigint);
    else if (el.length === 1) g.arrSetN(h, i, Number(x));
    else if (x !== null && x !== undefined) g.arrSet(h, i, toGameObject(refs, x, el, vm));
  }
  return h;
}

/** A game array handle as a mod array (a copy). */
function fromGameArray(refs: HandleRefs, desc: string, h: number): unknown {
  const g = refs.values;
  if (!h) return null;
  if (!g) return refs.ref(desc, h);
  const n = g.arrLen(h);
  if (n < 0) return refs.ref(desc, h);
  const el = desc.slice(1);
  let data: unknown[] | ArrayLike<number> | BigInt64Array;
  switch (el) {
    case "I": data = Int32Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "B": case "Z": data = Int8Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "S": data = Int16Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "C": data = Uint16Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "F": data = Float32Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "D": data = Float64Array.from({ length: n }, (_, i) => g.arrGetN(h, i)); break;
    case "J": data = BigInt64Array.from({ length: n }, (_, i) => g.arrGetJ(h, i)); break;
    default: data = Array.from({ length: n }, (_, i) => fromGameObject(refs, el, g.arrGet(h, i)));
  }
  return new JArray(desc, data as JArray["data"]);
}

/** A game object handle where the type allows a String or a boxed number: those come back as mod values. */
/** Java stream types and the primitive kind of their JStream (null: objects). */
const STREAMS: Record<string, "I" | "J" | "D" | null> = {
  "Ljava/util/stream/Stream;": null,
  "Ljava/util/stream/BaseStream;": null,
  "Ljava/util/stream/IntStream;": "I",
  "Ljava/util/stream/LongStream;": "J",
  "Ljava/util/stream/DoubleStream;": "D",
};

/**
 * A game stream reaching mod code becomes a page stream over its elements (read once through lmStreamArr),
 * so every Stream method runs in the class library instead of needing a bridge member per method:
 * Cloth Config's tooltip wrapping called Iterable.iterator on a game stream (AppleSkin, Gamma Utils) and
 * Capes called Stream.findFirst (run 47603014513).
 */
function fromGameStream(refs: HandleRefs, prim: "I" | "J" | "D" | null, h: number): unknown | undefined {
  const g = refs.values;
  if (!g?.streamArr) return undefined;
  const arr = g.streamArr(h);
  const n = arr ? g.arrLen(arr) : -1;
  if (n < 0) return undefined;
  const items = Array.from({ length: n }, (_, i) => {
    const v = fromGameObject(refs, "Ljava/lang/Object;", g.arrGet(arr, i));
    if (!prim) return v;
    const x = v instanceof JBox ? v.v : v;
    return prim === "J" ? BigInt(x as bigint | number) : Number(x);
  });
  return new JStream(items, prim);
}

function fromGameObject(refs: HandleRefs, desc: string, h: number): unknown {
  if (!h) return null;
  if (desc === STRING) return refs.values ? refs.values.strOf(h) : null;
  if (desc.startsWith("[")) return fromGameArray(refs, desc, h);
  const t = refs.peerTargets.get(h);
  if (t !== undefined) return t;
  const g = refs.values;
  if (g?.streamArr) {
    const prim = Object.hasOwn(STREAMS, desc) ? STREAMS[desc] : OBJECT_LIKE.has(desc) && /^java\.util\.stream\./.test(g.classOf?.(h) ?? "") ? null : undefined;
    if (prim !== undefined) {
      const st = fromGameStream(refs, prim, h);
      if (st !== undefined) return st;
    }
  }
  if (g && (OBJECT_LIKE.has(desc) || Object.hasOwn(BOX_KIND, desc.slice(1, -1)))) {
    const k = g.kind(h);
    if (k === 1) return g.strOf(h);
    if (k === 3) return new JBox("java/lang/Long", g.longOf(h));
    if (k >= 2) {
      const cls = KIND_BOX[k];
      const n = g.numOf(h);
      return new JBox(cls, cls === "java/lang/Float" ? Math.fround(n) : cls === "java/lang/Double" ? n : n | 0);
    }
  }
  return refs.ref(desc.slice(1, -1), h);
}

/** Interpreter value -> raw game value for a parameter of type `desc` (mod objects and lambdas become their peers). */
export function unwrapValue(refs: HandleRefs, v: unknown, desc: string | undefined, vm?: Interp): unknown {
  if (v instanceof HostRef) {
    // The game casts what it gets: a game object of another type would be a Wasm trap there (no
    // ClassCastException in this build). Checked when the build can tell (lmIsA).
    const isA = refs.values?.isA;
    if (isA && desc && desc.startsWith("L") && desc !== STRING && desc !== "Ljava/lang/Object;" && desc !== `L${v.cls};` && isA(v.handle as number, desc.slice(1, -1)) === 0) {
      const real = refs.values?.classOf?.(v.handle as number) ?? v.cls.replace(/\//g, ".");
      throw new HostError("UNSUPPORTED", `a game ${real} can't be handed to the game as ${desc.slice(1, -1).replace(/\//g, ".")}`);
    }
    return v.handle;
  }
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
  // A mod's logger (the class library's) where the game wants an slf4j Logger: the game's own logger
  // (CraftPresence hands one to new DefaultUncaughtExceptionHandler, run 49045084209).
  if (v instanceof JLogger && v.api === "slf4j" && (desc === "Lorg/slf4j/Logger;" || desc === "Ljava/lang/Object;") && vm) {
    const g = vm.invokeStaticGame("com/mojang/logging/LogUtils", "getLogger", "()Lorg/slf4j/Logger;", []);
    if (g instanceof HostRef) return g.handle;
  }
  if (v === null || v === undefined) return desc && desc.length === 1 ? 0 : 0;
  if (v instanceof JArray && desc?.startsWith("[")) return toGameArray(refs, v, desc, vm);
  if ((typeof v === "string" || v instanceof JBox) && desc && desc.startsWith("L") && desc !== STRING) return toGameObject(refs, v, desc, vm);
  if (desc === "Ljava/util/Iterator;" && (v instanceof JIterator || v instanceof JListIter || (v instanceof JObject && !v.host))) {
    const h = toGameIterator(refs, v, vm);
    if (h) return h;
  }
  // A mod Optional where the game takes an Optional (RenderPipeline.Builder.withDepthStencilState(Optional)):
  // a game Optional around the converted value. Without the helper the game would get a peer that isn't
  // an Optional and throw a ClassCastException inside its own code (Puzzle, run 47451603696).
  if (v instanceof JOptional && desc && AS_OPTIONAL.has(desc)) {
    const g = refs.values;
    if (!g?.newOpt) throw new HostError("UNSUPPORTED", "an Optional can't be passed to the game in this build");
    const inner = v.v === null || v.v === undefined ? 0 : toGameObject(refs, v.v, "Ljava/lang/Object;", vm);
    return g.newOpt(inner);
  }
  if ((v instanceof JList || v instanceof JSet || v instanceof JMap) && desc) {
    const h = toGameCollection(refs, v, desc, vm);
    if (h) return h;
  }
  // A mod class extending a Java collection, where the game takes a collection: its contents.
  if (v instanceof JObject && !v.host && desc && desc !== "Ljava/lang/Object;") {
    const d = v.fields.get("@delegate");
    if (d instanceof JList || d instanceof JSet || d instanceof JMap) {
      const h = toGameCollection(refs, d, desc, vm);
      if (h) return h;
    }
  }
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

/** One value crossing into the game, for error messages: its game class, or what kind of page value it is. */
export function describeCrossing(refs: HandleRefs, v: unknown, desc: string): string {
  if (v === null || v === undefined) return "null";
  if (v instanceof HostRef) return `game ${refs.values?.classOf?.(v.handle as number) ?? v.cls.replace(/\//g, ".")}`;
  if (v instanceof JObject) return v.host ? `game part of mod ${v.cls.name.replace(/\//g, ".")}` : `mod ${v.cls.name.replace(/\//g, ".")}`;
  if (v instanceof JLambda) return `lambda ${v.iface.replace(/\//g, ".")}`;
  if (v instanceof JOptional) return "Optional";
  if (v instanceof JList || v instanceof JSet || v instanceof JMap) return `mod ${v.constructor.name.slice(1)}`;
  if (v instanceof JBox) return v.cls.replace(/\//g, ".");
  if (typeof v === "string") return "String";
  if (desc.length === 1) return desc;
  return typeof v;
}

/** Raw game value -> interpreter value for type `desc` (handles become HostRefs, or the mod object behind a peer). */
export function wrapValue(refs: HandleRefs, desc: string, v: unknown): unknown {
  // Files and paths the game hands out (Minecraft.gameDirectory...) are the mod's virtual game folder:
  // mods never reach the device's files (vfs.ts).
  if ((desc === "Ljava/io/File;" || desc === "Ljava/nio/file/Path;") && Number(v)) return desc === "Ljava/io/File;" ? new JFile("/") : new JPath("/");
  if (desc.startsWith("[")) return fromGameArray(refs, desc, Number(v));
  // A game Optional comes back as a mod Optional (isPresent/get/map... run in the class library).
  if (desc === "Ljava/util/Optional;" && refs.values?.optGet) {
    const h = Number(v);
    if (!h) return null;
    const inner = refs.values.optGet(h);
    return new JOptional(inner ? fromGameObject(refs, "Ljava/lang/Object;", inner) : null);
  }
  if (desc.startsWith("L") && desc !== STRING) return fromGameObject(refs, desc, Number(v));
  return v;
}

const wrap = wrapValue;

/**
 * Runs a call into the game; a Java exception the game throws comes back as a GameThrow (class and
 * message), which mod code can catch like the JVM would let it. Runtime errors pass through.
 */
export function gameCall<T>(refs: HandleRefs, f: () => T, where: string | null = null): T {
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
    throw new GameThrow((nl < 0 ? text : text.slice(0, nl)).replace(/\./g, "/"), nl < 0 ? null : text.slice(nl + 1), where);
  }
}

/**
 * Void game calls that may make the game wait (screen changes, disconnects): from mod code (always under
 * a JS frame) they're queued and run by Java on the next tick (Deferred.java). Kind numbers match it.
 * Mods that change screens mostly do so through mc.execute anyway; mc.screen updates a tick later.
 */
export const DEFERRED: Readonly<Record<string, number>> = {
  "net/minecraft/client/gui/Gui.setScreen(Lnet/minecraft/client/gui/screens/Screen;)V": 0,
  "net/minecraft/client/Minecraft.setScreenAndShow(Lnet/minecraft/client/gui/screens/Screen;)V": 1,
  "net/minecraft/client/Minecraft.disconnectWithProgressScreen()V": 2,
  "net/minecraft/client/Minecraft.disconnectWithSavingScreen()V": 3,
};

/** JsonElement getters for a mod's scalar Type (Gson.fromJson(JsonElement, Type) with a class literal). */
const JSON_SCALARS: Record<string, [string, string]> = {
  "java/lang/Boolean": ["getAsBoolean", "()Z"],
  "java/lang/Integer": ["getAsInt", "()I"],
  "java/lang/Long": ["getAsLong", "()J"],
  "java/lang/Float": ["getAsFloat", "()F"],
  "java/lang/Double": ["getAsDouble", "()D"],
  "java/lang/Short": ["getAsShort", "()S"],
  "java/lang/Byte": ["getAsByte", "()B"],
  "java/lang/String": ["getAsString", "()Ljava/lang/String;"],
};

/**
 * The game's Gson called with a mod's Type (a class literal or Field.getGenericType() from mod code):
 * the game can't cast a page value to java.lang.reflect.Type (Prickle's ConfigManager.save, used by
 * AttributeFix and Enchantment Descriptions; run 47554335890). Serializing goes through the overloads
 * that take the value's own class; reading a scalar uses JsonElement's getters. Undefined: not handled.
 */
function gsonWithModType(bridge: Bridge, name: string, desc: string, self: HostRef, args: unknown[], vm: Interp | undefined): { v: unknown } | undefined {
  const G = "com/google/gson/Gson";
  const again = (n: string, d: string, a: unknown[]) => bridge.invoke(G, n, d, self, a, vm as Interp);
  if (name === "toJson" && desc === "(Ljava/lang/Object;Ljava/lang/reflect/Type;Lcom/google/gson/stream/JsonWriter;)V") {
    const tree = again("toJsonTree", "(Ljava/lang/Object;)Lcom/google/gson/JsonElement;", [args[0]]);
    return { v: again("toJson", "(Lcom/google/gson/JsonElement;Lcom/google/gson/stream/JsonWriter;)V", [tree, args[2]]) };
  }
  if (name === "toJsonTree" && desc === "(Ljava/lang/Object;Ljava/lang/reflect/Type;)Lcom/google/gson/JsonElement;") return { v: again("toJsonTree", "(Ljava/lang/Object;)Lcom/google/gson/JsonElement;", [args[0]]) };
  if (name === "toJson" && desc === "(Ljava/lang/Object;Ljava/lang/reflect/Type;)Ljava/lang/String;") return { v: again("toJson", "(Ljava/lang/Object;)Ljava/lang/String;", [args[0]]) };
  if (name === "fromJson" && desc === "(Lcom/google/gson/JsonElement;Ljava/lang/reflect/Type;)Ljava/lang/Object;" && args[1] instanceof JClassRef) {
    const g = JSON_SCALARS[args[1].name];
    const el = args[0];
    if (!g || !(el instanceof HostRef)) return undefined;
    const v = bridge.invoke("com/google/gson/JsonElement", g[0], g[1], el, [], vm as Interp);
    return { v: g[1] === "()Ljava/lang/String;" ? v : box(g[1].slice(2), v) };
  }
  return undefined;
}

export function handleBridge(spec: BridgeSpec, refs: HandleRefs): Bridge {
  // Inherited members: the classes that declare "name(desc)" / "name:desc", built once on first use
  // (export-all bridges every game member: a scan of every key per call was far too slow).
  let methodTails: Map<string, string[]> | null = null;
  let fieldTails: Map<string, string[]> | null = null;
  const tailIndex = (keys: string[], sep: string) => {
    const m = new Map<string, string[]>();
    for (const k of keys) {
      const paren = sep === "(" ? k.indexOf("(") : k.indexOf(":");
      const dot = k.lastIndexOf(".", paren);
      const tail = k.slice(dot + 1);
      const list = m.get(tail);
      if (list) list.push(k.slice(0, dot));
      else m.set(tail, [k.slice(0, dot)]);
    }
    return m;
  };
  /** The class above `self`'s that declares this member (the receiver must be one of it), or null. */
  const inherited = (tails: Map<string, string[]>, tail: string, self: HostRef | null) => {
    if (!self || !refs.values?.isA) return null;
    for (const decl of tails.get(tail) ?? []) if (refs.values.isA(self.handle as number, decl) === 1) return decl;
    return null;
  };
  /** A call into the game's export fn for key: arguments out, the value back, the game's exceptions as Java's. */
  const callGame = (key: string, fn: (self: number, args: unknown[]) => unknown, owner: string, name: string, desc: string, self: HostRef | null, args: unknown[], vm: Interp | undefined): unknown => {
    const sig = parseMethodDesc(desc);
    const deferKind = refs.defer && Object.hasOwn(DEFERRED, key) ? DEFERRED[key] : undefined;
    if (deferKind !== undefined && refs.defer!(deferKind, args.length ? Number(unwrapValue(refs, args[0], sig.params[0], vm)) || 0 : 0)) return undefined;
    const mark = refs.pendingWriters.length;
    try {
      const raw = args.map((a, i) => unwrapValue(refs, a, sig.params[i], vm));
      const where = `${owner.replace(/\//g, ".")}.${name}`;
      const out = gameCall(refs, () => fn(self ? (self.handle as number) : 0, raw), where);
      // An export that should give a handle or a number gave no value at all: the game may have
      // thrown inside without the exception reaching JS (run 47331724726: Minecraft.getInstance() ->
      // null during disconnect). Report the game's exception when it kept one.
      if ((out === null || out === undefined) && sig.ret !== "V" && sig.ret !== STRING) {
        const text = refs.lastError?.() ?? null;
        if (text) {
          const nl = text.indexOf("\n");
          throw new GameThrow((nl < 0 ? text : text.slice(0, nl)).replace(/\./g, "/"), nl < 0 ? null : text.slice(nl + 1), where);
        }
      }
      return wrap(refs, sig.ret, out);
    } catch (e) {
      // Content registries are frozen once the game runs (a live mod comes in later): registering
      // a sound, particle type... gives the value back unregistered, so the mod keeps its object
      // (sounds still play from the mod's assets). Content that needs the registry needs a catalog build.
      if (e instanceof GameThrow && owner === "net/minecraft/core/Registry" && name === "register" && /frozen/i.test(e.msg ?? "") && args.length === 3 && sig.ret === "Ljava/lang/Object;") {
        vm?.log(`registry ${String(args[1] instanceof HostRef ? "entry" : args[1])} not registered (the game's registries are frozen)`);
        return args[2];
      }
      // TeaVM's ClassCastException carries no message: name what the page handed over, so a report
      // says which value the game couldn't cast (Prickle's config save, Resourceful Config's codec).
      if (e instanceof GameThrow && e.cls === "java/lang/ClassCastException" && !e.msg) {
        const what = (v: unknown, d: string) => describeCrossing(refs, v, d);
        const parts = [self ? `this: ${what(self, `L${owner};`)}` : null, ...args.map((a, i) => `arg ${i} (${sig.params[i]}): ${what(a, sig.params[i])}`)].filter(Boolean);
        throw new GameThrow(e.cls, `the game couldn't cast a value it was given (${parts.join("; ") || "no arguments"})`, e.where);
      }
      throw e;
    } finally {
      // Text the game wrote into a stand-in writer goes back into the mod's writer.
      for (const { h, w } of refs.pendingWriters.splice(mark)) w.buf += refs.io!.writerText(h);
    }
  };
  const bridge: Bridge = {
    modObjectOf: (r: HostRef) => refs.peerTargets.get(r.handle as number),
    isInstance: (r: HostRef, cls: string) => refs.values?.isA?.(r.handle as number, cls) === 1,
    classNameOf: (r: HostRef) => refs.values?.classOf?.(r.handle as number) ?? null,
    has: (owner, member) => {
      const k = `${owner}.${member}`;
      if (member.endsWith("=")) return !!spec.fields?.[k.slice(0, -1)]?.set;
      if (member.startsWith("<init>") && !member.endsWith("#direct")) return !!spec.ctors?.[k];
      if (!member.includes("(")) return !!spec.fields?.[k];
      if (spec.methods[k]) return true;
      // An overridable method with no virtual-call function: invoke() dispatches it here, from the
      // receiver's class up to a declaring class's own body (15,455 members, run 48561021877).
      return !member.endsWith("#direct") && !!spec.declarers?.[member]?.includes(owner) && !!spec.methods[`${k}#direct`];
    },

    get peer() {
      return refs.peers ?? undefined;
    },
    invoke(owner, name, desc, self, args, vm) {
      if (owner === "com/google/gson/Gson" && self && desc.includes("Ljava/lang/reflect/Type;")) {
        const ti = parseMethodDesc(desc).params.indexOf("Ljava/lang/reflect/Type;");
        const t = args[ti];
        if (t !== null && t !== undefined && !(t instanceof HostRef)) {
          const r = gsonWithModType(bridge, name, desc, self, args, vm);
          if (r) return r.v;
        }
      }
      let key = `${owner}.${name}${desc}`;
      let fn = spec.methods[key];
      // Inherited: exposed under the class that declares it (WaveyCapes' this.addLayer(...) on an
      // AvatarRenderer is LivingEntityRenderer.addLayer, run 47573483174). The receiver must be an
      // instance of that class; the game's virtual call then picks the right override.
      if (!fn && self) {
        const decl = inherited((methodTails ??= tailIndex(Object.keys(spec.methods), "(")), `${name}${desc}`, self);
        if (decl) {
          key = `${decl}.${name}${desc}`;
          fn = spec.methods[key];
        }
      }
      // No virtual-call function in the build: dispatch here. From the receiver's class up, the first class
      // that declares the method; its own body ("#direct"), or nothing if the build doesn't have that body.
      if (!fn && self && spec.declarers && spec.supers) {
        const declared = spec.declarers[`${name}${desc}`];
        const real = refs.values?.classOf?.(self.handle as number);
        if (declared && real) {
          const set = new Set(declared);
          for (let c: string | undefined = real.replace(/\./g, "/"), n = 0; c && n < 40; c = spec.supers[c], n++) {
            if (!set.has(c)) continue;
            const k = `${c}.${name}${desc}#direct`;
            if (spec.methods[k]) {
              key = k;
              fn = spec.methods[k];
            }
            break;
          }
        }
      }
      if (!fn) throw new HostError("UNSUPPORTED", `game method ${key} is not exposed by this build`, key);
      return callGame(key, fn, owner, name, desc, self, args, vm);
    },
    invokeDirect(owner, name, desc, self, args, vm) {
      const key = `${owner}.${name}${desc}#direct`;
      const fn = spec.methods[key];
      if (!fn) throw new HostError("UNSUPPORTED", `the game's own ${owner.replace(/\//g, ".")}.${name} (super call) is not exposed by this build`, key);
      return callGame(key, fn, owner, name, desc, self, args, vm);
    },
    getField(owner, name, desc, self) {
      let key = `${owner}.${name}:${desc}`;
      // Inherited: javac names the class it was read through (this.x with x declared above).
      if (!spec.fields?.[key]?.get && self) {
        const decl = inherited((fieldTails ??= tailIndex(Object.keys(spec.fields ?? {}), ":")), `${name}:${desc}`, self);
        if (decl) key = `${decl}.${name}:${desc}`;
      }
      const f = spec.fields?.[key]?.get;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not readable in this build`, key);
      return wrap(refs, desc, gameCall(refs, () => f(self ? (self.handle as number) : 0), `${owner.replace(/\//g, ".")}.${name}`));
    },
    construct(owner, desc, args, vm) {
      const key = `${owner}.<init>${desc}`;
      const fn = spec.ctors?.[key];
      if (!fn) throw new HostError("UNSUPPORTED", `new ${owner.replace(/\//g, ".")}${desc} is not exposed by this build`, key);
      const ps = parseMethodDesc(desc).params;
      const raw = args.map((a, i) => unwrapValue(refs, a, ps[i], vm));
      return refs.ref(owner, Number(gameCall(refs, () => fn(raw), `new ${owner.replace(/\//g, ".")}`)));
    },
    setField(owner, name, desc, self, value, vm) {
      let key = `${owner}.${name}:${desc}`;
      if (!spec.fields?.[key]?.set && self) {
        const decl = inherited((fieldTails ??= tailIndex(Object.keys(spec.fields ?? {}), ":")), `${name}:${desc}`, self);
        if (decl) key = `${decl}.${name}:${desc}`;
      }
      const f = spec.fields?.[key]?.set;
      if (!f) throw new HostError("UNSUPPORTED", `game field ${key} is not writable in this build`, key);
      const raw = unwrapValue(refs, value, desc, vm);
      gameCall(refs, () => f(self ? (self.handle as number) : 0, raw), `${owner.replace(/\//g, ".")}.${name}`);
    },
  };
  return bridge;
}

/** What a game's hook sites call. Values cross as raw game values: numbers, strings, object handles. */
export interface HookGlue {
  /** HEAD/RETURN/TAIL with void result: returns 1 to cancel. */
  fireVoid(id: number, self: number, ...args: unknown[]): number;
  /** RETURN with value (@ModifyReturnValue): returns the (possibly new) value. */
  fireValue(id: number, self: number, value: unknown, ...args: unknown[]): unknown;
  /** INVOKE call site: returns the call's value. Afterwards takeCancel() says whether to return from the enclosing method. */
  fireCall(id: number, self: number, receiver: number, args: unknown[], enclosing: unknown[], locals?: unknown[]): unknown;
  /** Split call site (javagen SPLIT): before the game's own call. Afterwards takeCancel() says whether to return. */
  fireCallPre(id: number, self: number, receiver: number, args: unknown[], enclosing: unknown[], locals?: unknown[]): number;
  /** Split call site: after the game's own call, with its value (0 for void calls); returns the value to use. */
  fireCallPost(id: number, self: number, value: unknown, enclosing: unknown[], locals?: unknown[]): unknown;
  /** CONSTANT / STORE / LOAD: value in, value out (locals: the site's local variables, if the build passes them). */
  fireConst(id: number, self: number, value: unknown, enclosing: unknown[], locals?: unknown[]): unknown;
  fireArg(id: number, self: number, value: unknown, enclosing: unknown[]): unknown;
  /** METHOD (@WrapMethod/@Overwrite): returns the method's result. */
  fireMethod(id: number, self: number, args: unknown[]): unknown;
  /**
   * A redirect slot (live weaving, src/weave/live.ts): runs the method's woven copy, returns its raw value.
   * Throws when it can't: the game then runs its own method for this call.
   */
  fireRedirect(id: number, self: number, args: unknown[]): unknown;
  /** 1 if the last fireCall asked to return from the enclosing method (then cancelValue() is the value). */
  takeCancel(): number;
  cancelValue(): unknown;
  /** For the page's call trace: what the last cancel's value was before it went to the game (hook id, kind). */
  cancelInfo?(): string;
}

/**
 * The game's "do the real thing" functions for INVOKE and METHOD hooks, by hook id.
 * INVOKE: (receiverHandle, rawArgs) -> raw result. METHOD: (selfHandle, rawArgs) -> raw result.
 */
export type Originals = Record<number, (handle: number, args: unknown[]) => unknown>;

/** Object and array types: the generated code takes a handle (javagen fromRaw); String crosses as itself. */
const isGameObjectDesc = (d: string) => (d.startsWith("L") || d.startsWith("[")) && d !== STRING;

/** The raw value the generated code reads for desc when there is nothing better (null, 0, false). */
export function defaultRaw(desc: string): unknown {
  if (desc === "V") return undefined;
  if (desc === STRING) return null;
  if (desc === "J") return 0n;
  return 0;
}

const pretty = (d: string) => (d.startsWith("L") ? d.slice(1, -1).replace(/\//g, ".") : d);
const kindOf = (v: unknown) => (v instanceof JObject ? v.cls.name.replace(/\//g, ".") : v instanceof HostRef ? `game ${v.cls.replace(/\//g, ".")}` : v === null ? "null" : typeof v === "object" ? ((v as object).constructor?.name ?? "object") : typeof v);

/**
 * Checks a raw value before it goes to the game: a handle (non-negative integer) for objects and
 * arrays, a string or null for String, numbers for primitives (a BigInt for long). Anything else
 * would read as a null or trap in the Wasm build; throws UNSUPPORTED instead.
 */
export function checkedRaw(desc: string, raw: unknown, from: unknown = raw): unknown {
  // A long where the game takes an int-sized value (a handler typed long for an int slot, PacketFixer's
  // NbtAccounter quota): its low 32 bits, as the JVM's l2i.
  if (typeof raw === "bigint" && (desc === "I" || desc === "S" || desc === "B" || desc === "C")) raw = Number(BigInt.asIntN(32, raw));
  let ok: boolean;
  if (desc === "V") ok = true;
  else if (desc === STRING) ok = raw === null || raw === undefined || typeof raw === "string";
  else if (isGameObjectDesc(desc)) ok = typeof raw === "number" && Number.isInteger(raw) && raw >= 0;
  else if (desc === "J") ok = typeof raw === "bigint" || (typeof raw === "number" && Number.isInteger(raw));
  else ok = typeof raw === "number" || typeof raw === "boolean";
  if (!ok) throw new HostError("UNSUPPORTED", `a ${kindOf(from)} can't be handed to the game as ${pretty(desc)}`);
  return desc === STRING && raw === undefined ? null : raw;
}

export function hookGlue(runtime: ModRuntime, table: HookTable, refs: HandleRefs, originals: Originals = {}): HookGlue {
  const shapes = new Map(
    table.hooks.map((h) => {
      const sig = parseMethodDesc(h.method.slice(h.method.indexOf("(")));
      const t = h.target && isCallSite(h.at) ? callShape(h) : null;
      const c = h.constant;
      const valueDesc = h.at === "STORE" || h.at === "LOAD" || h.at === "VAR" ? (h.local?.desc ?? "I") : c?.string !== undefined ? STRING : "I";
      const locals = Array.isArray(h.locals) ? h.locals.map((l) => l.desc) : [];
      return [h.id, { owner: h.owner, params: sig.params, ret: sig.ret, t, tsig: t ? parseMethodDesc(t.desc) : null, valueDesc, locals }] as const;
    }),
  );
  const wrapAll = (descs: string[], raw: unknown[]) => descs.slice(0, raw.length).map((p, i) => wrap(refs, p, raw[i]));
  const where = (id: number) => `handing a value to the game (hook ${id} in ${shapes.get(id)!.owner.replace(/\//g, ".")})`;
  /**
   * A handler's value as the raw value the generated code takes for desc, converted with the
   * interpreter that made it. One the game can't take strikes that mod and gives `fallback`
   * (the game's own value where there is one): never an interpreter object or a bad handle.
   */
  const out = (id: number, desc: string, v: unknown, fallback: () => unknown) =>
    runtime.toGame(where(id), (vm) => checkedRaw(desc, isGameObjectDesc(desc) ? unwrapValue(refs, v, desc, vm) : v, v), fallback);
  /** Arguments to the game's own call (from a redirect, wrapper or @ModifyArg): a bad one falls back to the game's argument. */
  const argsOut = (id: number, descs: string[], xs: unknown[], raw: unknown[]) => xs.map((x, i) => out(id, descs[i], x, () => raw[i]));
  const orig = (id: number) => {
    const f = originals[id];
    if (!f) throw new HostError("INTERNAL", `game has no original for hook ${id}`);
    const ret = shapes.get(id)!;
    const r = ret.t ? ret.tsig!.ret : ret.ret;
    // The game's own call threw inside the export without the exception reaching JS: it gives no value
    // (runs 47331724726, 47335791413: Screen.mouseClicked's original gave null, then traps). Say what
    // the game threw, and let it reach the handler / the hook as a Java exception.
    return (handle: number, args: unknown[]) => {
      const v = gameCall(refs, () => f(handle, args), `hook ${id}'s original call`);
      if ((v === null || v === undefined) && r !== "V" && r !== STRING) {
        const text = refs.lastError?.() ?? null;
        if (text) {
          console.error(`[modlab] the game threw inside hook ${id}'s original call: ${text.replace(/\n/, ": ")}`);
          const nl = text.indexOf("\n");
          throw new GameThrow((nl < 0 ? text : text.slice(0, nl)).replace(/\./g, "/"), nl < 0 ? null : text.slice(nl + 1), `hook ${id}'s original call`);
        }
      }
      return v;
    };
  };
  let cancelled = false;
  let cancelVal: unknown;
  let cancelNote = "";
  /** A cancel with a return value: 1 if the value could be handed over (then cancelValue() has it), else 0 (no cancel). */
  const cancelWith = (id: number, ret: string, v: unknown): number => {
    if (ret === "V") return 1;
    cancelNote = `hook ${id} ${ret} <- ${v instanceof JBox ? v.cls : v === null || v === undefined ? "null" : typeof v === "object" ? ((v as object).constructor?.name ?? "object") : typeof v}`;
    let ok = true;
    cancelVal = out(id, ret, v, () => ((ok = false), defaultRaw(ret)));
    return ok ? 1 : 0;
  };
  return {
    fireVoid(id, self, ...raw) {
      const s = shapes.get(id);
      // A hook id with no shape (woven at load with no table entry yet, docs/HANDOFF.md §0.9): nothing bound.
      if (!s) return 0;
      const r = runtime.fire(id, refs.ref(s.owner, self), wrapAll(s.params, raw));
      return r.cancel ? cancelWith(id, s.ret, r.value) : 0; // HEAD cancel on a non-void method: the site reads cancelValue()
    },
    fireValue(id, self, value, ...raw) {
      const s = shapes.get(id)!;
      const r = runtime.fire(id, refs.ref(s.owner, self), wrapAll(s.params, raw), wrap(refs, s.ret, value));
      return out(id, s.ret, r.value, () => value);
    },
    fireCall(id, self, receiver, rawArgs, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const t = s.t!, tsig = s.tsig!;
      const original = orig(id);
      const recvDesc = `L${t.owner};`;
      // The game's own result, when the handlers ran the call: what the game gets if their value can't
      // be handed over. A made-up default (0 = null) traps as an illegal cast in the generated code
      // when the game doesn't expect null (architectury's MouseHandler wrapper, run 48468515039).
      let ownRaw: { v: unknown } | null = null;
      const callOwn = (recvRaw: unknown, argsRaw: unknown[]) => {
        const v = original(t.static ? 0 : Number(recvRaw), argsRaw);
        ownRaw = { v };
        return v;
      };
      const r = runtime.fireCall(
        id,
        refs.ref(s.owner, self),
        receiver ? refs.ref(t.owner, receiver) : null,
        wrapAll(tsig.params, rawArgs),
        wrapAll(s.params, rawEnclosing),
        (recv, xs) => wrap(refs, tsig.ret, callOwn(out(id, recvDesc, recv, () => receiver), argsOut(id, tsig.params, xs, rawArgs))),
        wrapAll(s.locals, rawLocals),
      );
      // A primitive the game's call didn't give (it ended under the page: a suspend): false/0, never null.
      const gameValue = () => {
        const v = ownRaw ? ownRaw.v : callOwn(receiver, rawArgs);
        return (v === null || v === undefined) && tsig.ret.length === 1 ? defaultRaw(tsig.ret) : v;
      };
      cancelled = r.cancel && cancelWith(id, s.ret, r.cancelValue) === 1;
      if (r.cancel) return cancelled ? undefined : tsig.ret === "V" ? undefined : gameValue();
      return out(id, tsig.ret, r.value, gameValue);
    },
    fireCallPre(id, self, receiver, rawArgs, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const t = s.t!;
      const r = runtime.fireCallPre(id, refs.ref(s.owner, self), wrapAll(s.params, rawEnclosing), wrapAll(s.locals, rawLocals), receiver ? refs.ref(t.owner, receiver) : null, wrapAll(s.tsig!.params, rawArgs));
      cancelled = r.cancel && cancelWith(id, s.ret, r.cancelValue) === 1;
      // 2: leave the game's call out (a @WrapWithCondition said no; javagen's split path).
      return r.skip ? 2 : 0;
    },
    fireCallPost(id, self, value, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const ret = s.tsig!.ret;
      const r = runtime.fireCallPost(id, refs.ref(s.owner, self), ret === "V" ? undefined : wrap(refs, ret, value), wrapAll(s.params, rawEnclosing), wrapAll(s.locals, rawLocals));
      cancelled = r.cancel && cancelWith(id, s.ret, r.cancelValue) === 1;
      if (ret === "V") return 0;
      if (r.cancel) return value;
      return out(id, ret, r.value, () => value);
    },
    fireConst(id, self, value, rawEnclosing, rawLocals = []) {
      const s = shapes.get(id)!;
      const d = s.valueDesc;
      return out(id, d, runtime.fireConst(id, refs.ref(s.owner, self), d.startsWith("L") && d !== STRING ? wrap(refs, d, value) : value, wrapAll(s.params, rawEnclosing), wrapAll(s.locals, rawLocals)), () => value);
    },
    fireArg(id, self, value, rawEnclosing) {
      const s = shapes.get(id)!;
      const h = table.hooks.find((x) => x.id === id)!;
      const p = s.params[h.param ?? 0];
      return out(id, p, runtime.fireArg(id, refs.ref(s.owner, self), wrap(refs, p, value), wrapAll(s.params, rawEnclosing)), () => value);
    },
    fireMethod(id, self, rawArgs) {
      const s = shapes.get(id)!;
      const original = orig(id);
      const r = runtime.fireMethod(id, refs.ref(s.owner, self), wrapAll(s.params, rawArgs), (xs) => wrap(refs, s.ret, original(self, argsOut(id, s.params, xs, rawArgs))));
      return out(id, s.ret, r, () => defaultRaw(s.ret));
    },
    fireRedirect(id, self, rawArgs) {
      const s = shapes.get(id)!;
      const r = runtime.runRedirect(id, self ? refs.ref(s.owner, self) : null, wrapAll(s.params, rawArgs));
      if (s.ret === "V") return 0;
      let ok = true;
      const v = out(id, s.ret, r, () => ((ok = false), 0));
      if (!ok) throw new HostError("UNSUPPORTED", `the woven ${s.owner.replace(/\//g, ".")} method's value can't go to the game`);
      return v;
    },
    takeCancel() {
      const c = cancelled;
      cancelled = false;
      return c ? 1 : 0;
    },
    cancelValue() {
      return cancelVal;
    },
    cancelInfo() {
      return cancelNote;
    },
  };
}
