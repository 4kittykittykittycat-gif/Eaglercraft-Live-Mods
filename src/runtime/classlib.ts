/**
 * The subset of the Java class library that interpreted mod code may use.
 * This list IS the whitelist: anything not here (and not provided by the game bridge) fails with
 * HostError UNSUPPORTED, and the dangerous families (reflection, processes, exit, threads, files,
 * sockets) fail with HostError SECURITY. Mod code never touches a JS API directly.
 *
 * Behaviour is checked against a real JVM by test/conformance.test.ts.
 */
import {
  HostError,
  JArray,
  JBox,
  JClassRef,
  JLambda,
  JObject,
  JavaThrow,
  JOptional,
  HostRef,
  dotted,
  type RClass,
} from "./values.ts";
import * as fabric from "./fabric.ts";
import * as vfs from "./vfs.ts";
import * as jutil from "./jutil.ts";
import * as reflect from "./reflect.ts";
import * as threads from "./threads.ts";
import * as jtext from "./jtext.ts";
import * as jextra from "./jextra.ts";
import * as jabstract from "./jabstract.ts";
import * as proxy from "./proxy.ts";
import * as mh from "./mhandles.ts";
import * as more from "./jmore.ts";

// ---------------------------------------------------------------------------------------------
// Built-in objects

export class JStringBuilder {
  s = "";
  /** A StringBuffer (same methods, synchronized in Java; one thread here). */
  buffer = false;
}
export class JList {
  /** A map's values() / entrySet() / keySet(): removals reach the map (a snapshot of its elements otherwise). */
  view?: MapView;
  /** PriorityQueue: items kept sorted (natural order, or this Comparator), so poll/peek take the least. */
  pq?: { cmp: unknown };
  constructor(
    public items: unknown[] = [],
    readonly immutable = false,
  ) {}
}
export interface MapView {
  m: JMap;
  kind: "keys" | "values" | "entries";
}
export class JMap {
  readonly m = new Map<unknown, [unknown, unknown]>();
  /** TreeMap: entries iterate in key order (natural, or this Comparator). */
  tree: { cmp: unknown } | null = null;
  constructor(readonly immutable = false) {}
}
/** keySet() / values() / entrySet(): the elements now; removing through them removes from the map. */
export function mapView(m: JMap, kind: MapView["kind"], vm: VM): JList {
  const es = mapEntries(m, vm);
  const l = new JList(kind === "keys" ? es.map((e) => e[0]) : kind === "values" ? es.map((e) => e[1]) : es.map((e) => new JEntry(e[0], e[1], { m, key: mapKey(e[0]) })), true);
  l.view = { m, kind };
  return l;
}

/** The map key an element of a view stands for (null if the element isn't in the map). */
function viewKeyOf(v: MapView, x: unknown, vm: VM): { found: boolean; key: unknown } {
  if (v.kind === "keys") return { found: v.m.m.has(mapKey(x)) || mapEntries(v.m, vm).some((e) => javaEquals(e[0], x, vm)), key: x };
  if (v.kind === "entries") {
    if (!(x instanceof JEntry)) return { found: false, key: null };
    const e = mapEntries(v.m, vm).find((e) => javaEquals(e[0], x.k, vm));
    return { found: !!e && javaEquals(e[1], x.v, vm), key: x.k };
  }
  const e = mapEntries(v.m, vm).find((e) => javaEquals(e[1], x, vm));
  return { found: !!e, key: e?.[0] };
}

/**
 * Removals through a map view (keySet().remove, entrySet().removeIf, values().removeAll, clear,
 * iterator().remove): they remove the map's entries, as in Java. Adding to a view stays unsupported.
 */
function viewMethod(l: JList, v: MapView, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const drop = (x: unknown) => {
    const k = viewKeyOf(v, x, vm);
    if (k.found) vm.callVirtual(v.m, "remove", "(Ljava/lang/Object;)Ljava/lang/Object;", [k.key]);
    return k.found;
  };
  const refresh = () => {
    l.items = mapView(v.m, v.kind, vm).items;
  };
  switch (name + desc) {
    case "iterator()Ljava/util/Iterator;": {
      const it = new JIterator([...l.items]);
      it.onRemove = (x) => {
        drop(x);
        refresh();
      };
      return it;
    }
    case "remove(Ljava/lang/Object;)Z": {
      const r = drop(a[0]);
      refresh();
      return r ? 1 : 0;
    }
    case "removeIf(Ljava/util/function/Predicate;)Z":
    case "removeAll(Ljava/util/Collection;)Z":
    case "retainAll(Ljava/util/Collection;)Z": {
      const other = name === "removeIf" ? null : asList(a[0], vm);
      let changed = false;
      for (const x of [...l.items]) {
        const hit = name === "removeIf" ? vm.callLambda(a[0], [x]) === 1 : other!.some((y) => javaEquals(x, y, vm));
        if (name === "retainAll" ? hit : !hit) continue;
        changed = drop(x) || changed;
      }
      refresh();
      return changed ? 1 : 0;
    }
    case "clear()V":
      vm.callVirtual(v.m, "clear", "()V", []);
      l.items = [];
      return undefined;
  }
  return NO;
}

/** A map's [key, value] pairs in iteration order (insertion order; TreeMap: sorted by key). */
export function mapEntries(m: JMap, vm: VM): [unknown, unknown][] {
  const es = [...m.m.values()];
  if (!m.tree) return es;
  const cmp = m.tree.cmp;
  return es.sort((x, y) => (cmp === null ? jutil.naturalCompare(x[0], y[0], vm) : Number(jutil.call(vm, cmp, "Comparator", [x[0], y[0]]))));
}
export class JIterator {
  /** Iterator.remove() on a view or a set: removes the element from what it iterates (see onRemove users). */
  onRemove?: (x: unknown) => void;
  constructor(
    readonly items: unknown[],
    public i = 0,
  ) {}
}
export class JEntry {
  constructor(
    readonly k: unknown,
    public v: unknown,
    /** From Map.entrySet(): setValue writes through to the map. */
    readonly owner: { m: JMap; key: unknown } | null = null,
  ) {}
}
export class JPrintStream {
  constructor(readonly name: "out" | "err") {}
}
/** org.spongepowered.asm.mixin.injection.callback.CallbackInfo(Returnable) */
export class JCallbackInfo {
  cancelled = false;
  rv: unknown = null;
  constructor(
    readonly id: string,
    readonly cancellable: boolean,
    readonly returnable: boolean,
  ) {}
}

/** MixinExtras Operation<R>: `call(Object...)` runs the wrapped call (or the next wrapper). */
export class JOperation {
  constructor(
    readonly fn: (args: unknown[]) => unknown,
    readonly types: string[], // descriptors of what call() takes, in order
    readonly ret: string,
  ) {}
}
/** Mixin Args for @ModifyArgs: typed, mutable view of a call's arguments. */
export class JArgs {
  constructor(
    public values: unknown[],
    readonly types: string[],
  ) {}
}
export const ARGS = "org/spongepowered/asm/mixin/injection/invoke/arg/Args";
export const isOperationClass = (c: string): boolean => c.startsWith("com/llamalad7/mixinextras/") && c.endsWith("/Operation");

export const CI = "org/spongepowered/asm/mixin/injection/callback/CallbackInfo";
export const CIR = "org/spongepowered/asm/mixin/injection/callback/CallbackInfoReturnable";

/** What the class library needs from the interpreter. */
export interface VM {
  log(text: string): void;
  /** Java String.valueOf(obj): calls an overridden toString() in mod code when there is one. */
  str(v: unknown): string;
  callVirtual(self: unknown, name: string, desc: string, args: unknown[]): unknown;
  /** invokevirtual with an explicit owner (game objects go through the bridge under that owner). */
  invokeVirtual?(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown;
  callLambda(fn: unknown, args: unknown[]): unknown;
  throwJava(cls: string, message: string | null): never;
  builtinClass(name: string): RClass;
  alloc(bytes: number): void;
  enumValueOf(cls: string, name: string): unknown;
  identityHash(o: object): number;
  /** A java.util.List of these values (for library code returning lists). */
  newList(items: unknown[]): unknown;
  /** A new array of type desc ("[I", "[Lfoo/Bar;"), zeroed, within the allocation limits. */
  newArray?(type: string, n: number): JArray;
  /** instanceof (mod classes, built-ins, game objects). */
  isInstance?(v: unknown, cls: string): boolean;
  /** A mod class's shape, or null for classes that aren't the mod's own. */
  gameEnumConstants?: ((cls: string) => unknown[] | null) | null;
  /** A game class known to be an enum (its constants were listed): it is an Enum, Comparable, Serializable. */
  noteGameEnum?(cls: string): void;
  classInfo?(cls: string): { superName: string | null; interfaces: string[]; isInterface: boolean; isEnum: boolean; values: unknown[] | null } | null;
  /** Virtual mod storage (config folder etc.; see vfs.ts), shared by the mods of one runtime. */
  vfs?: import("./vfs.ts").Vfs;
  /** Provider classes (internal names) for a service (META-INF/services of the loaded mods). */
  serviceProviders?(service: string): string[];
  /** `new cls(args)` of a mod class from runtime code (ServiceLoader, reflection). */
  newObject?(cls: string, desc: string, args: unknown[]): unknown;
  /** `new owner(args)` of a game class through the bridge. */
  newGameObject?(owner: string, desc: string, args: unknown[]): unknown;
  /** A game field (through the bridge). */
  getGameField?(owner: string, name: string, desc: string, self: unknown): unknown;
  /** A static game method (through the bridge). */
  invokeStaticGame?(owner: string, name: string, desc: string, args: unknown[]): unknown;
  /** Fabric API / Loader services for this mod (see fabric.ts); absent outside a ModRuntime. */
  fabric?: import("./fabric.ts").FabricServices;
}

// ---------------------------------------------------------------------------------------------
// Hierarchy of built-in classes (for instanceof, catch matching, and mod classes extending them)

const RE = "java/lang/RuntimeException";
export const BUILTIN_SUPER: Record<string, string | null> = {
  "java/lang/Object": null,
  "java/lang/Throwable": "java/lang/Object",
  "java/lang/Exception": "java/lang/Throwable",
  "java/lang/Error": "java/lang/Throwable",
  [RE]: "java/lang/Exception",
  "java/lang/ArithmeticException": RE,
  "java/lang/NullPointerException": RE,
  "java/lang/ClassCastException": RE,
  "java/lang/IllegalArgumentException": RE,
  "java/lang/NumberFormatException": "java/lang/IllegalArgumentException",
  "java/lang/IllegalStateException": RE,
  "java/lang/UnsupportedOperationException": RE,
  "java/awt/HeadlessException": "java/lang/UnsupportedOperationException",
  // Fabric Loader's checked exception for version strings (Version.parse never throws it here).
  "net/fabricmc/loader/api/VersionParsingException": "java/lang/Exception",
  "java/nio/BufferUnderflowException": RE,
  "java/nio/BufferOverflowException": RE,
  "java/security/GeneralSecurityException": "java/lang/Exception",
  "java/security/NoSuchAlgorithmException": "java/security/GeneralSecurityException",
  "java/lang/IndexOutOfBoundsException": RE,
  "java/lang/ArrayIndexOutOfBoundsException": "java/lang/IndexOutOfBoundsException",
  "java/lang/StringIndexOutOfBoundsException": "java/lang/IndexOutOfBoundsException",
  "java/lang/NegativeArraySizeException": RE,
  "java/lang/ArrayStoreException": RE,
  "java/util/NoSuchElementException": RE,
  "java/util/ConcurrentModificationException": RE,
  "java/lang/AssertionError": "java/lang/Error",
  "java/lang/NoSuchFieldError": "java/lang/LinkageError",
  "java/lang/NoSuchMethodError": "java/lang/LinkageError",
  "java/io/IOException": "java/lang/Exception",
  "java/io/FileNotFoundException": "java/io/IOException",
  "java/io/UncheckedIOException": RE,
  "java/nio/file/FileSystemException": "java/io/IOException",
  "java/nio/file/NoSuchFileException": "java/nio/file/FileSystemException",
  "java/nio/file/FileAlreadyExistsException": "java/nio/file/FileSystemException",
  "java/nio/file/DirectoryNotEmptyException": "java/nio/file/FileSystemException",
  "java/lang/InterruptedException": "java/lang/Exception",
  "java/lang/CloneNotSupportedException": "java/lang/Exception",
  "java/util/EmptyStackException": RE,
  "java/lang/IllegalThreadStateException": "java/lang/IllegalArgumentException",
  "java/lang/IllegalMonitorStateException": RE,
  "java/net/URISyntaxException": "java/lang/Exception",
  "java/net/MalformedURLException": "java/io/IOException",
  "java/text/ParseException": "java/lang/Exception",
  "java/lang/ReflectiveOperationException": "java/lang/Exception",
  "java/lang/ClassNotFoundException": "java/lang/ReflectiveOperationException",
  "java/lang/NoSuchFieldException": "java/lang/ReflectiveOperationException",
  "java/lang/NoSuchMethodException": "java/lang/ReflectiveOperationException",
  "java/lang/InstantiationException": "java/lang/ReflectiveOperationException",
  "java/lang/IllegalAccessException": "java/lang/ReflectiveOperationException",
  "java/lang/reflect/InvocationTargetException": "java/lang/ReflectiveOperationException",
  "java/lang/LinkageError": "java/lang/Error",
  "java/lang/NoClassDefFoundError": "java/lang/LinkageError",
  "java/lang/UnsatisfiedLinkError": "java/lang/LinkageError",
  "java/lang/ExceptionInInitializerError": "java/lang/LinkageError",
  "java/lang/Enum": "java/lang/Object",
  "java/util/AbstractCollection": "java/lang/Object",
  "java/util/AbstractList": "java/util/AbstractCollection",
  "java/util/AbstractSequentialList": "java/util/AbstractList",
  "java/util/AbstractSet": "java/util/AbstractCollection",
  "java/util/AbstractQueue": "java/util/AbstractCollection",
  "java/util/AbstractMap": "java/lang/Object",
  "java/lang/Record": "java/lang/Object",
  "java/lang/Number": "java/lang/Object",
};

export { JOptional };
export const isBuiltinClass = (name: string): boolean => Object.hasOwn(BUILTIN_SUPER, name);
/** Superinterfaces of the JDK interfaces mod classes implement (Kotlin's collections implement java.util.List...). */
export const JDK_INTERFACE_SUPERS: Record<string, string[]> = {
  "java/util/Collection": ["java/lang/Iterable"],
  "java/util/SequencedCollection": ["java/util/Collection"],
  "java/util/List": ["java/util/SequencedCollection", "java/util/Collection"],
  "java/util/Set": ["java/util/Collection"],
  "java/util/SequencedSet": ["java/util/Set", "java/util/SequencedCollection"],
  "java/util/SortedSet": ["java/util/Set", "java/util/SequencedSet"],
  "java/util/NavigableSet": ["java/util/SortedSet"],
  "java/util/Queue": ["java/util/Collection"],
  "java/util/Deque": ["java/util/Queue", "java/util/SequencedCollection"],
  "java/util/SequencedMap": ["java/util/Map"],
  "java/util/SortedMap": ["java/util/Map", "java/util/SequencedMap"],
  "java/util/NavigableMap": ["java/util/SortedMap"],
  "java/util/concurrent/ConcurrentMap": ["java/util/Map"],
  "java/util/ListIterator": ["java/util/Iterator"],
  "java/util/function/UnaryOperator": ["java/util/function/Function"],
  "java/util/AbstractCollection": ["java/util/Collection"],
  "java/util/AbstractList": ["java/util/List"],
  "java/util/AbstractSet": ["java/util/Set"],
  "java/util/AbstractQueue": ["java/util/Queue"],
  "java/util/AbstractMap": ["java/util/Map"],
  "java/util/function/BinaryOperator": ["java/util/function/BiFunction"],
};
/** A Java class the class library knows (Class.forName answers for these). */
export const knownJdkClass = (name: string): boolean => Object.hasOwn(BUILTIN_SUPER, name) || JDK_INTERFACES.has(name) || Object.values(KIND_TYPES).some((l) => l.includes(name)) || /^java\/lang\/(String|Math|StrictMath|System|Integer|Long|Short|Byte|Character|Boolean|Float|Double|Void|StringBuilder|StringBuffer|Class|Thread)$/.test(name);

export function builtinSubclassOf(name: string, ancestor: string): boolean {
  for (let c: string | null | undefined = name; c; c = BUILTIN_SUPER[c]) if (c === ancestor) return true;
  return false;
}

const SERIAL = "java/io/Serializable";
const CMP = "java/lang/Comparable";
const BOX_SUPERS: Record<string, string[]> = {
  "java/lang/Integer": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Long": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Float": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Double": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Short": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Byte": ["java/lang/Number", CMP, SERIAL],
  "java/lang/Boolean": [CMP, SERIAL],
  "java/lang/Character": [CMP, SERIAL],
};
const COLL = ["java/util/Collection", "java/lang/Iterable"];
const KIND_TYPES = {
  string: ["java/lang/String", "java/lang/CharSequence", CMP, SERIAL],
  sb: ["java/lang/StringBuilder", "java/lang/AbstractStringBuilder", "java/lang/CharSequence", "java/lang/Appendable"],
  // (LinkedList and ArrayDeque are lists here too: one array-backed kind)
  list: ["java/util/ArrayList", "java/util/List", "java/util/AbstractList", "java/util/RandomAccess", "java/util/LinkedList", "java/util/Deque", "java/util/Queue", "java/util/ArrayDeque", "java/util/SequencedCollection", "java/util/Vector", "java/util/Stack", "java/util/concurrent/ConcurrentLinkedQueue", "java/util/concurrent/ConcurrentLinkedDeque", "java/util/concurrent/BlockingQueue", "java/util/concurrent/BlockingDeque", "java/util/concurrent/LinkedBlockingQueue", "java/util/concurrent/LinkedBlockingDeque", "java/util/concurrent/ArrayBlockingQueue", "java/util/concurrent/CopyOnWriteArrayList", ...COLL],
  map: ["java/util/HashMap", "java/util/Map", "java/util/AbstractMap", "java/util/LinkedHashMap", "java/util/TreeMap", "java/util/SortedMap", "java/util/concurrent/ConcurrentHashMap", "java/util/concurrent/ConcurrentMap"],
  iter: ["java/util/Enumeration", "java/util/Iterator"],
  entry: ["java/util/Map$Entry", "java/util/AbstractMap$SimpleEntry", "java/util/AbstractMap$SimpleImmutableEntry"],
  stream: ["java/io/PrintStream"],
  class: ["java/lang/Class", "java/lang/reflect/Type", "java/lang/reflect/GenericDeclaration", "java/lang/reflect/AnnotatedElement"],
  ci: [CI],
  cir: [CIR, CI],
};

/** instanceof for non-JObject values. Returns undefined when `v` is not a built-in kind. */
export function builtinInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (cls === "java/lang/Object") return true;
  if (typeof v === "string") return KIND_TYPES.string.includes(cls);
  if (v instanceof JBox) return v.cls === cls || BOX_SUPERS[v.cls]?.includes(cls) === true;
  if (v instanceof JStringBuilder) return KIND_TYPES.sb.includes(cls) && (cls !== "java/lang/StringBuilder" || !v.buffer) || (v.buffer && cls === "java/lang/StringBuffer");
  // An immutable list made here (List.of, ImmutableList.toImmutableList()) passes as Guava's ImmutableList.
  if (v instanceof JList && v.immutable && (cls === "com/google/common/collect/ImmutableList" || cls === "com/google/common/collect/ImmutableCollection")) return true;
  if (v instanceof JList) return KIND_TYPES.list.includes(cls) || (!!v.view && v.view.kind !== "values" && ["java/util/Set", "java/util/AbstractSet", "java/util/SequencedSet"].includes(cls)) || (!!v.pq && ["java/util/PriorityQueue", "java/util/AbstractQueue", "java/util/concurrent/PriorityBlockingQueue"].includes(cls));
  if (v instanceof JMap) return KIND_TYPES.map.includes(cls);
  if (v instanceof JIterator) return KIND_TYPES.iter.includes(cls);
  if (v instanceof JEntry) return KIND_TYPES.entry.includes(cls);
  if (v instanceof JPrintStream) return KIND_TYPES.stream.includes(cls);
  if (v instanceof JClassRef) return KIND_TYPES.class.includes(cls);
  if (reflect.isReflectObject(v)) return reflect.reflectInstanceOf(v, cls);
  if (mh.isMhObject(v)) return mh.mhInstanceOf(v, cls);
  if (more.isMoreObject(v)) return more.moreInstanceOf(v, cls);
  if (proxy.isProxyObject(v)) return proxy.proxyInstanceOf(v, cls, () => false) ?? false;
  if (threads.isThreadObject(v)) return threads.threadInstanceOf(v, cls);
  if (jtext.isTextObject(v)) return jtext.textInstanceOf(v, cls);
  if (jextra.isExtraObject(v)) return jextra.extraInstanceOf(v, cls) ?? false;
  if (v instanceof JCallbackInfo) return (v.returnable ? KIND_TYPES.cir : KIND_TYPES.ci).includes(cls);
  if (v instanceof JOperation) return isOperationClass(cls);
  if (v instanceof JArgs) return cls === ARGS;
  if (v instanceof JOptional) return cls === "java/util/Optional";
  return vfs.vfsInstanceOf(v, cls) ?? jutil.utilInstanceOf(v, cls) ?? fabric.fabricInstanceOf(v, cls);
}

// ---------------------------------------------------------------------------------------------
// Number formatting and hashing with Java semantics

/** Java Double.toString / Float.toString (JDK 19+ shortest-repr algorithm). */
function javaDecimal(v: number, digitsFor: (x: number) => string): string {
  if (Number.isNaN(v)) return "NaN";
  if (v === Infinity) return "Infinity";
  if (v === -Infinity) return "-Infinity";
  if (v === 0) return Object.is(v, -0) ? "-0.0" : "0.0";
  const sign = v < 0 ? "-" : "";
  const a = Math.abs(v);
  const [mant, expStr] = digitsFor(a).split("e");
  const exp = Number(expStr);
  const digits = mant.replace(".", "");
  if (a >= 1e-3 && a < 1e7) {
    if (exp >= 0) {
      const intPart = digits.slice(0, exp + 1).padEnd(exp + 1, "0");
      const frac = digits.slice(exp + 1) || "0";
      return `${sign}${intPart}.${frac}`;
    }
    return `${sign}0.${"0".repeat(-exp - 1)}${digits}`;
  }
  return `${sign}${digits[0]}.${digits.slice(1) || "0"}E${exp}`;
}

export const javaDoubleToString = (d: number): string => javaDecimal(d, (x) => x.toExponential());

export const javaFloatToString = (f: number): string =>
  javaDecimal(Math.fround(f), (x) => {
    for (let p = 0; p < 9; p++) {
      const s = x.toExponential(p);
      if (Math.fround(Number(s)) === x) return s;
    }
    return x.toExponential(8);
  });

const f64 = new DataView(new ArrayBuffer(8));
export function doubleToLongBits(d: number): bigint {
  if (Number.isNaN(d)) return 0x7ff8000000000000n;
  f64.setFloat64(0, d);
  return f64.getBigInt64(0);
}
export function floatToIntBits(f: number): number {
  if (Number.isNaN(f)) return 0x7fc00000;
  f64.setFloat32(0, f);
  return f64.getInt32(0);
}
export function intBitsToFloat(i: number): number {
  f64.setInt32(0, i);
  return f64.getFloat32(0);
}
export function longBitsToDouble(l: bigint): number {
  f64.setBigInt64(0, l);
  return f64.getFloat64(0);
}

export function stringHash(s: string): number {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = (Math.imul(31, h) + s.charCodeAt(i)) | 0;
  return h;
}

const longHash = (v: bigint): number => Number(BigInt.asIntN(32, v ^ (BigInt.asUintN(64, v) >> 32n)));

export function d2i(d: number): number {
  if (Number.isNaN(d)) return 0;
  if (d >= 2147483647) return 2147483647;
  if (d <= -2147483648) return -2147483648;
  return Math.trunc(d) | 0;
}
export function d2l(d: number): bigint {
  if (Number.isNaN(d)) return 0n;
  if (d >= 9223372036854775807) return 9223372036854775807n;
  if (d <= -9223372036854775808) return -9223372036854775808n;
  return BigInt(Math.trunc(d));
}

// ---------------------------------------------------------------------------------------------
// Boxing

const intCache = new Map<string, JBox[]>();
function cached(cls: string, v: number): JBox {
  let arr = intCache.get(cls);
  if (!arr) intCache.set(cls, (arr = []));
  const i = v + 128;
  return (arr[i] ??= new JBox(cls, v));
}
const TRUE = new JBox("java/lang/Boolean", 1);
const FALSE = new JBox("java/lang/Boolean", 0);
const longCache: JBox[] = [];

export function box(desc: string, v: unknown): unknown {
  switch (desc) {
    case "I":
      return (v as number) >= -128 && (v as number) <= 127 ? cached("java/lang/Integer", v as number) : new JBox("java/lang/Integer", v as number);
    case "S":
      return (v as number) >= -128 && (v as number) <= 127 ? cached("java/lang/Short", v as number) : new JBox("java/lang/Short", v as number);
    case "B":
      return cached("java/lang/Byte", v as number);
    case "C":
      return (v as number) <= 127 ? cached("java/lang/Character", v as number) : new JBox("java/lang/Character", v as number);
    case "Z":
      return v ? TRUE : FALSE;
    case "J": {
      const b = v as bigint;
      if (b >= -128n && b <= 127n) return (longCache[Number(b) + 128] ??= new JBox("java/lang/Long", b));
      return new JBox("java/lang/Long", b);
    }
    case "F":
      return new JBox("java/lang/Float", v as number);
    case "D":
      return new JBox("java/lang/Double", v as number);
    default:
      return v;
  }
}

const BOX_OF: Record<string, string> = {
  I: "java/lang/Integer",
  J: "java/lang/Long",
  F: "java/lang/Float",
  D: "java/lang/Double",
  Z: "java/lang/Boolean",
  C: "java/lang/Character",
  S: "java/lang/Short",
  B: "java/lang/Byte",
};
export const boxClassOf = (desc: string): string | undefined => BOX_OF[desc];

/** Unbox to a primitive descriptor, with Java's widening where the box type differs. */
export function unbox(desc: string, v: unknown, vm: VM): unknown {
  if (v === null || v === undefined) vm.throwJava("java/lang/NullPointerException", `Cannot unbox a null value to ${desc}`);
  if (!(v instanceof JBox)) return v;
  // A reference type (Object, Double, a generic T...) keeps the box: only primitives unbox. (Unboxing
  // here handed GammaUtils' Double gamma to the game as a raw number for OptionInstance.get(), which
  // the game read as an object handle: the ClassCastException in run 47409665832.)
  if (desc.length !== 1) return v;
  const x = v.v;
  switch (desc) {
    case "J":
      return typeof x === "bigint" ? x : BigInt(Math.trunc(x));
    case "F":
      return Math.fround(Number(x));
    case "D":
      return Number(x);
    default:
      return typeof x === "bigint" ? Number(BigInt.asIntN(32, x)) : x;
  }
}

// ---------------------------------------------------------------------------------------------
// String conversion used by concat, println, StringBuilder.append(Object)

export function primitiveToString(desc: string, v: unknown): string {
  switch (desc) {
    case "Z":
      return v ? "true" : "false";
    case "C":
      return String.fromCharCode(v as number);
    case "F":
      return javaFloatToString(v as number);
    case "D":
      return javaDoubleToString(v as number);
    case "J":
      return (v as bigint).toString();
    default:
      return String(v);
  }
}

export function boxToString(b: JBox): string {
  switch (b.cls) {
    case "java/lang/Boolean":
      return b.v ? "true" : "false";
    case "java/lang/Character":
      return String.fromCharCode(b.v as number);
    case "java/lang/Float":
      return javaFloatToString(b.v as number);
    case "java/lang/Double":
      return javaDoubleToString(b.v as number);
    default:
      return String(b.v);
  }
}

/** Default toString for built-in kinds; JObjects are handled by the VM (they may override). */
export function builtinToString(v: unknown, vm: VM): string {
  if (more.isMoreObject(v)) {
    const r2 = more.moreAnyVirtual(v, "toString", "()Ljava/lang/String;", vm, []);
    if (typeof r2 === "string") return r2;
    const r = more.moreInvokeVirtual(v, "toString", "()Ljava/lang/String;", [], vm);
    if (typeof r === "string") return r;
  }
  if (reflect.isReflectObject(v)) {
    const r = reflect.reflectInvoke(v, "toString", "()Ljava/lang/String;", [], vm as reflect.ReflectVM);
    if (typeof r === "string") return r;
  }
  if (jextra.isExtraObject(v)) {
    const r = jextra.extraInvokeVirtual(v, "toString", "()Ljava/lang/String;", [], vm);
    if (typeof r === "string") return r;
  }
  if (jtext.isTextObject(v) || threads.isThreadObject(v)) {
    const r = jtext.isTextObject(v) ? jtext.textInvokeVirtual(v, "toString", "()Ljava/lang/String;", [], vm) : threads.threadInvokeVirtual(v, "toString", "()Ljava/lang/String;", [], vm);
    if (typeof r === "string") return r;
  }
  if (v === null || v === undefined) return "null";
  if (typeof v === "string") return v;
  if (v instanceof JBox) return boxToString(v);
  if (v instanceof JStringBuilder) return v.s;
  if (v instanceof JList) return `[${v.items.map((x) => vm.str(x)).join(", ")}]`;
  if (v instanceof JMap) return `{${mapEntries(v, vm).map(([k, x]) => `${vm.str(k)}=${vm.str(x)}`).join(", ")}}`;
  if (v instanceof JEntry) return `${vm.str(v.k)}=${vm.str(v.v)}`;
  if (v instanceof JClassRef) return PRIMS.has(v.name) ? v.name : `class ${dotted(v.name)}`;
  if (v instanceof JArray) return `${v.type}@${(vm.identityHash(v) >>> 0).toString(16)}`;
  if (v instanceof HostRef) return `${dotted(v.cls)}@${String(v.key)}`;
  if (v instanceof JLambda) return `${dotted(v.iface)}$$Lambda@${(vm.identityHash(v) >>> 0).toString(16)}`;
  if (v instanceof JOptional) return v.v === null || v.v === undefined ? "Optional.empty" : `Optional[${vm.str(v.v)}]`;
  if (v instanceof vfs.JPath || v instanceof vfs.JFile) return v.toString();
  if (v instanceof vfs.JWriter && !v.sink) return v.buf;
  if (v instanceof vfs.JOpenOption) return v.name;
  const fs = fabric.fabricToString(v) ?? jutil.utilToString(v, vm);
  if (fs !== null) return fs;
  return `${(v as object).constructor?.name ?? "Object"}@${(vm.identityHash(v as object) >>> 0).toString(16)}`;
}

// ---------------------------------------------------------------------------------------------
// equals / hashCode for built-in kinds (map keys, List.contains, Objects.equals)

export function javaEquals(a: unknown, b: unknown, vm: VM): boolean {
  if (a === b) return true;
  if (a === null || b === null || a === undefined || b === undefined) return false;
  if (typeof a === "string") return a === b;
  if (a instanceof JBox) return b instanceof JBox && a.cls === b.cls && (typeof a.v === "bigint" ? a.v === b.v : Object.is(a.v, b.v));
  if (a instanceof JList) return b instanceof JList && a.items.length === b.items.length && a.items.every((x, i) => javaEquals(x, b.items[i], vm));
  if (a instanceof JObject) return vm.callVirtual(a, "equals", "(Ljava/lang/Object;)Z", [b]) === 1;
  if (a instanceof vfs.JPath) return b instanceof vfs.JPath && a.p === b.p && a.rel === b.rel;
  if (a instanceof vfs.JFile) return b instanceof vfs.JFile && a.p === b.p;
  if (a instanceof JOptional) return b instanceof JOptional && javaEquals(a.v ?? null, b.v ?? null, vm);
  if (a instanceof JMap) return vm.callVirtual(a, "equals", "(Ljava/lang/Object;)Z", [b]) === 1;
  if (jextra.isExtraObject(a)) return jextra.extraInvokeVirtual(a, "equals", "(Ljava/lang/Object;)Z", [b], vm) === 1;
  return jutil.utilEquals(a, b, vm) ?? false;
}

export function javaHash(v: unknown, vm: VM): number {
  if (v === null || v === undefined) return 0;
  if (typeof v === "string") return stringHash(v);
  if (v instanceof JBox) {
    switch (v.cls) {
      case "java/lang/Long":
        return longHash(v.v as bigint);
      case "java/lang/Double":
        return longHash(doubleToLongBits(v.v as number));
      case "java/lang/Float":
        return floatToIntBits(v.v as number);
      case "java/lang/Boolean":
        return v.v ? 1231 : 1237;
      default:
        return v.v as number;
    }
  }
  if (v instanceof JList) {
    let h = 1;
    for (const x of v.items) h = (Math.imul(31, h) + javaHash(x, vm)) | 0;
    return h;
  }
  if (v instanceof JObject) return vm.callVirtual(v, "hashCode", "()I", []) as number;
  if (v instanceof jutil.JSet || v instanceof jutil.JUuid || v instanceof JMap) return vm.callVirtual(v, "hashCode", "()I", []) as number;
  if (jextra.isExtraObject(v)) {
    const r = jextra.extraInvokeVirtual(v, "hashCode", "()I", [], vm);
    if (typeof r === "number") return r;
  }
  return vm.identityHash(v as object);
}

/** HashMap key: value identity for strings/boxes, object identity otherwise. Insertion-ordered (Java's is not). */
function mapKey(k: unknown): unknown {
  if (typeof k === "string") return "S" + k;
  if (k instanceof JBox) return `B${k.cls}:${typeof k.v === "bigint" ? k.v.toString() : Object.is(k.v, -0) ? "-0" : String(k.v)}`;
  // Class objects are equal by name (each Foo.class load may be a new JClassRef); game objects by handle.
  if (k instanceof JClassRef) return "C" + k.name;
  if (k instanceof HostRef) return "H" + String(k.handle);
  return k;
}

/** A key's slot in this map: value equality for mod objects with their own equals (records, ids...). */
export function mapKeyIn(m: JMap, k: unknown, vm: VM): unknown {
  const direct = mapKey(k);
  if (m.m.has(direct) || !(k instanceof JObject) || !k.cls.cf) return direct;
  for (const [mk, [orig]] of m.m) if (orig instanceof JObject && orig !== k && orig.cls.cf && javaEquals(orig, k, vm)) return mk;
  return direct;
}

// ---------------------------------------------------------------------------------------------
// The player's account stays out of reach whatever else is loosened: the session (access token, Microsoft
// and Xbox tokens), profile keys and the login handshake. Reflection, proxies and class lookups on these
// are SECURITY errors (list after Inspo's AUTH_PROTECTED_PREFIXES, Apache-2.0).
const ACCOUNT_CLASSES = [
  "net/minecraft/client/User",
  "net/minecraft/client/multiplayer/AccountProfileKeyPairManager",
  "net/minecraft/client/multiplayer/ProfileKeyPairManager",
  "net/minecraft/client/multiplayer/ClientHandshakePacketListenerImpl",
  "net/minecraft/world/entity/player/ProfileKeyPair",
  "net/minecraft/util/Crypt",
  "com/mojang/authlib/",
  "com/mojang/realmsclient/client/",
  "net/lax1dude/eaglercraft/v1_8/profile/",
];
export const isAccountClass = (cls: string): boolean => ACCOUNT_CLASSES.some((p) => cls === p || (p.endsWith("/") && cls.startsWith(p)) || cls.startsWith(p + "$"));

// ---------------------------------------------------------------------------------------------
// Blocked families: any static or virtual call with these owners is a SECURITY error.

const BLOCKED_PREFIXES = [
  "java/lang/reflect/",
  "java/lang/invoke/MethodHandles",
  "java/lang/ClassLoader",
  // Process, ProcessBuilder, ProcessHandle: no operating-system process is ever started or seen.
  "java/lang/Process",
  "java/lang/Thread",
  // Thread pools (ThreadPoolExecutor, ScheduledThreadPoolExecutor, ForkJoinPool) are constructed as the
  // single-threaded executor emulation (runtime/jutil.ts JExecutor) before this check.
  "java/util/concurrent/ThreadFactory",
  "java/net/",
  // java/io/File* and java/nio/file are served by the virtual mod storage (vfs.ts); the rest of the
  // file system API (FileSystems, channels, watch services) has nothing to reach here.
  "java/nio/file/FileSystems",
  "java/nio/file/spi/",
  "java/io/RandomAccessFile",
  "java/nio/channels/",
  "sun/",
  "jdk/internal/",
  "java/lang/foreign/",
  "java/lang/instrument/",
];
const BLOCKED_MEMBERS = new Set([
  "java/lang/System.exit",
  "java/lang/System.load",
  "java/lang/System.loadLibrary",
  "java/lang/System.setOut",
  // Runtime.getRuntime() answers (jextra.ts JRuntime: processors, memory, shutdown hooks as no-ops);
  // what it could reach stays blocked here by name.
  "java/lang/Runtime.exec",
  "java/lang/Runtime.exit",
  "java/lang/Runtime.halt",
  "java/lang/Runtime.load",
  "java/lang/Runtime.loadLibrary",
  "java/lang/Class.forName",
  "java/lang/Class.getDeclaredField",
  "java/lang/Class.getDeclaredFields",
  "java/lang/Class.getDeclaredMethod",
  "java/lang/Class.getDeclaredMethods",
  "java/lang/Class.getField",
  "java/lang/Class.getMethod",
  "java/lang/Class.getMethods",
  "java/lang/Class.getDeclaredConstructor",
  "java/lang/Class.getConstructor",
  "java/lang/Class.newInstance",
  "java/lang/Class.getClassLoader",
  "java/lang/Class.getResourceAsStream",
]);

/**
 * Native code never loads. With a VM to throw into, the mod sees what a JVM without the library shows
 * (UnsatisfiedLinkError for System.load, NoClassDefFoundError for java.lang.foreign) and its own fallback
 * can run; nothing native is reachable either way.
 */
export function checkBlocked(owner: string, name: string, vm?: VM): void {
  const sym = `${owner}.${name}`;
  if (vm && (owner === "java/lang/System" || owner === "java/lang/Runtime") && (name === "load" || name === "loadLibrary"))
    vm.throwJava("java/lang/UnsatisfiedLinkError", "native libraries can't load in the browser");
  if (vm && owner.startsWith("java/lang/foreign/")) vm.throwJava("java/lang/NoClassDefFoundError", `${dotted(owner)} (no native access in the browser)`);
  // Implemented parts of java.lang.reflect (loosened rules): proxies and their handlers.
  if (owner === "java/lang/reflect/InvocationHandler" || owner === "java/lang/reflect/Proxy" || owner === "java/lang/reflect/UndeclaredThrowableException") return;
  // String encoders with no network behind them (Pick Up Notifier, Jade's URLs in text).
  if (owner === "java/net/URLEncoder" || owner === "java/net/URLDecoder") return;
  if (BLOCKED_MEMBERS.has(sym) || BLOCKED_PREFIXES.some((p) => owner.startsWith(p))) {
    throw new HostError("SECURITY", `blocked: ${dotted(owner)}.${name}`, sym);
  }
}

// ---------------------------------------------------------------------------------------------
// Static methods

type Fn = (args: unknown[], vm: VM) => unknown;
const F = (x: number) => Math.fround(x);
const I = (x: number) => x | 0;
const NO = Symbol("no-such-builtin");

function parseIntJava(s: unknown, radix: number, vm: VM): number {
  if (s === null) vm.throwJava("java/lang/NumberFormatException", 'Cannot parse null string: null');
  const str = s as string;
  const re = radix === 16 ? /^[+-]?[0-9a-fA-F]+$/ : radix === 10 ? /^[+-]?[0-9]+$/ : null;
  if (!re || !re.test(str)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${str}"`);
  const n = parseInt(str, radix);
  if (n > 2147483647 || n < -2147483648) vm.throwJava("java/lang/NumberFormatException", `For input string: "${str}"`);
  return n;
}

function parseDoubleJava(s: unknown, vm: VM): number {
  if (s === null) vm.throwJava("java/lang/NullPointerException", null);
  const t = (s as string).trim().replace(/[dDfF]$/, "");
  if (t === "NaN" || t === "+NaN" || t === "-NaN") return NaN;
  if (/^[+-]?Infinity$/.test(t)) return t.startsWith("-") ? -Infinity : Infinity;
  if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?$/.test(t)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s as string}"`);
  return Number(t);
}

function newArrayList(items: unknown[], immutable = false): JList {
  return new JList(items, immutable);
}

const STATIC: Record<string, Fn> = {
  // Mixin config plugins call these in onLoad; MixinExtras is built into the live engine.
  "com/llamalad7/mixinextras/MixinExtrasBootstrap.init()V": () => undefined,
  "com/llamalad7/mixinextras/MixinExtrasBootstrap.getVersion()Ljava/lang/String;": () => "0.5.0",
  // Math
  "java/lang/Math.abs(I)I": ([a]) => I(Math.abs(a as number)),
  "java/lang/Math.abs(J)J": ([a]) => BigInt.asIntN(64, (a as bigint) < 0n ? -(a as bigint) : (a as bigint)),
  "java/lang/Math.abs(F)F": ([a]) => F(Math.abs(a as number)),
  "java/lang/Math.abs(D)D": ([a]) => Math.abs(a as number),
  "java/lang/Math.max(II)I": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Math.min(II)I": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Math.max(JJ)J": ([a, b]) => ((a as bigint) > (b as bigint) ? a : b),
  "java/lang/Math.min(JJ)J": ([a, b]) => ((a as bigint) < (b as bigint) ? a : b),
  "java/lang/Math.max(FF)F": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Math.min(FF)F": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Math.max(DD)D": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Math.min(DD)D": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Math.sqrt(D)D": ([a]) => Math.sqrt(a as number),
  "java/lang/Math.cbrt(D)D": ([a]) => Math.cbrt(a as number),
  "java/lang/Math.floor(D)D": ([a]) => Math.floor(a as number),
  "java/lang/Math.ceil(D)D": ([a]) => Math.ceil(a as number),
  "java/lang/Math.sin(D)D": ([a]) => Math.sin(a as number),
  "java/lang/Math.cos(D)D": ([a]) => Math.cos(a as number),
  "java/lang/Math.tan(D)D": ([a]) => Math.tan(a as number),
  "java/lang/Math.asin(D)D": ([a]) => Math.asin(a as number),
  "java/lang/Math.acos(D)D": ([a]) => Math.acos(a as number),
  "java/lang/Math.atan(D)D": ([a]) => Math.atan(a as number),
  "java/lang/Math.atan2(DD)D": ([a, b]) => Math.atan2(a as number, b as number),
  "java/lang/Math.exp(D)D": ([a]) => Math.exp(a as number),
  "java/lang/Math.log(D)D": ([a]) => Math.log(a as number),
  "java/lang/Math.log10(D)D": ([a]) => Math.log10(a as number),
  "java/lang/Math.pow(DD)D": ([a, b]) => Math.pow(a as number, b as number),
  "java/lang/Math.hypot(DD)D": ([a, b]) => Math.hypot(a as number, b as number),
  "java/lang/Math.signum(D)D": ([a]) => Math.sign(a as number),
  "java/lang/Math.signum(F)F": ([a]) => Math.sign(a as number),
  "java/lang/Math.toRadians(D)D": ([a]) => ((a as number) / 180) * Math.PI,
  "java/lang/Math.toDegrees(D)D": ([a]) => ((a as number) * 180) / Math.PI,
  "java/lang/Math.round(F)I": ([a]) => d2i(Math.round(a as number)),
  "java/lang/Math.round(D)J": ([a]) => d2l(Math.round(a as number)),
  "java/lang/Math.random()D": () => Math.random(),
  "java/lang/Math.floorDiv(II)I": ([a, b], vm) => ((b as number) === 0 ? vm.throwJava("java/lang/ArithmeticException", "/ by zero") : I(Math.floor((a as number) / (b as number)))),
  "java/lang/Math.floorMod(II)I": ([a, b], vm) => {
    if ((b as number) === 0) vm.throwJava("java/lang/ArithmeticException", "/ by zero");
    const m = (a as number) % (b as number);
    return m !== 0 && (m ^ (b as number)) < 0 ? m + (b as number) : m;
  },
  "java/lang/Math.clamp(DDD)D": ([v, lo, hi]) => Math.min(hi as number, Math.max(lo as number, v as number)),
  "java/lang/Math.clamp(FFF)F": ([v, lo, hi]) => Math.min(hi as number, Math.max(lo as number, v as number)),
  "java/lang/Math.clamp(JII)I": ([v, lo, hi]) => Number((v as bigint) < BigInt(lo as number) ? lo : (v as bigint) > BigInt(hi as number) ? hi : v),
  // Exact arithmetic: overflow is an ArithmeticException, as the JDK.
  ...(() => {
    const t: Record<string, Fn> = {};
    const ovI = (v: number, vm: VM, what: string) => (v > 2147483647 || v < -2147483648 ? vm.throwJava("java/lang/ArithmeticException", `${what} overflow`) : v);
    const ovJ = (v: bigint, vm: VM, what: string) => (v !== BigInt.asIntN(64, v) ? vm.throwJava("java/lang/ArithmeticException", `${what} overflow`) : v);
    const fitsI = (v: bigint, vm: VM) => (v > 2147483647n || v < -2147483648n ? vm.throwJava("java/lang/ArithmeticException", "integer overflow") : Number(v));
    t["java/lang/Math.toIntExact(J)I"] = ([a], vm) => fitsI(a as bigint, vm);
    t["java/lang/Math.addExact(II)I"] = ([a, b], vm) => ovI((a as number) + (b as number), vm, "integer");
    t["java/lang/Math.subtractExact(II)I"] = ([a, b], vm) => ovI((a as number) - (b as number), vm, "integer");
    t["java/lang/Math.multiplyExact(II)I"] = ([a, b], vm) => fitsI(BigInt(a as number) * BigInt(b as number), vm);
    t["java/lang/Math.negateExact(I)I"] = ([a], vm) => ovI(-(a as number), vm, "integer");
    t["java/lang/Math.incrementExact(I)I"] = ([a], vm) => ovI((a as number) + 1, vm, "integer");
    t["java/lang/Math.decrementExact(I)I"] = ([a], vm) => ovI((a as number) - 1, vm, "integer");
    t["java/lang/Math.addExact(JJ)J"] = ([a, b], vm) => ovJ((a as bigint) + (b as bigint), vm, "long");
    t["java/lang/Math.subtractExact(JJ)J"] = ([a, b], vm) => ovJ((a as bigint) - (b as bigint), vm, "long");
    t["java/lang/Math.multiplyExact(JJ)J"] = ([a, b], vm) => ovJ((a as bigint) * (b as bigint), vm, "long");
    t["java/lang/Math.multiplyExact(JI)J"] = ([a, b], vm) => ovJ((a as bigint) * BigInt(b as number), vm, "long");
    t["java/lang/Math.negateExact(J)J"] = ([a], vm) => ovJ(-(a as bigint), vm, "long");
    t["java/lang/Math.incrementExact(J)J"] = ([a], vm) => ovJ((a as bigint) + 1n, vm, "long");
    for (const k of Object.keys(t)) t[k.replace("java/lang/Math.", "java/lang/StrictMath.")] = t[k];
    return t;
  })(),
  // boxes
  "java/lang/Integer.valueOf(I)Ljava/lang/Integer;": ([a]) => box("I", a),
  "java/lang/Integer.valueOf(Ljava/lang/String;)Ljava/lang/Integer;": ([s], vm) => box("I", parseIntJava(s, 10, vm)),
  "java/lang/Integer.parseInt(Ljava/lang/String;)I": ([s], vm) => parseIntJava(s, 10, vm),
  "java/lang/Integer.parseInt(Ljava/lang/String;I)I": ([s, r], vm) => parseIntJava(s, r as number, vm),
  "java/lang/Integer.toString(I)Ljava/lang/String;": ([a]) => String(a),
  "java/lang/Integer.toHexString(I)Ljava/lang/String;": ([a]) => ((a as number) >>> 0).toString(16),
  "java/lang/Integer.toBinaryString(I)Ljava/lang/String;": ([a]) => ((a as number) >>> 0).toString(2),
  "java/lang/Integer.compare(II)I": ([a, b]) => Math.sign((a as number) - (b as number)),
  "java/lang/Integer.max(II)I": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Integer.min(II)I": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Integer.sum(II)I": ([a, b]) => I((a as number) + (b as number)),
  "java/lang/Integer.signum(I)I": ([a]) => Math.sign(a as number),
  "java/lang/Integer.hashCode(I)I": ([a]) => a,
  "java/lang/Integer.bitCount(I)I": ([a]) => {
    let x = (a as number) >>> 0, c = 0;
    while (x) (x &= x - 1), c++;
    return c;
  },
  "java/lang/Long.valueOf(J)Ljava/lang/Long;": ([a]) => box("J", a),
  "java/lang/Long.parseLong(Ljava/lang/String;)J": ([s], vm) => {
    if (typeof s !== "string" || !/^[+-]?\d+$/.test(s)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${String(s)}"`);
    const v = BigInt(s as string);
    if (v !== BigInt.asIntN(64, v)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s as string}"`);
    return v;
  },
  "java/lang/Long.toString(J)Ljava/lang/String;": ([a]) => (a as bigint).toString(),
  "java/lang/Long.compare(JJ)I": ([a, b]) => ((a as bigint) < (b as bigint) ? -1 : (a as bigint) > (b as bigint) ? 1 : 0),
  "java/lang/Long.max(JJ)J": ([a, b]) => ((a as bigint) > (b as bigint) ? a : b),
  "java/lang/Long.min(JJ)J": ([a, b]) => ((a as bigint) < (b as bigint) ? a : b),
  "java/lang/Long.sum(JJ)J": ([a, b]) => BigInt.asIntN(64, (a as bigint) + (b as bigint)),
  "java/lang/Long.hashCode(J)I": ([a]) => longHash(a as bigint),
  "java/lang/Float.valueOf(F)Ljava/lang/Float;": ([a]) => box("F", a),
  "java/lang/Float.parseFloat(Ljava/lang/String;)F": ([s], vm) => F(parseDoubleJava(s, vm)),
  "java/lang/Float.toString(F)Ljava/lang/String;": ([a]) => javaFloatToString(a as number),
  "java/lang/Float.compare(FF)I": ([a, b]) => cmpFloat(a as number, b as number),
  "java/lang/Float.isNaN(F)Z": ([a]) => (Number.isNaN(a) ? 1 : 0),
  "java/lang/Float.floatToIntBits(F)I": ([a]) => floatToIntBits(a as number),
  "java/lang/Float.intBitsToFloat(I)F": ([a]) => intBitsToFloat(a as number),
  "java/lang/Float.max(FF)F": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Float.min(FF)F": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Double.valueOf(D)Ljava/lang/Double;": ([a]) => box("D", a),
  "java/lang/Double.parseDouble(Ljava/lang/String;)D": ([s], vm) => parseDoubleJava(s, vm),
  "java/lang/Double.toString(D)Ljava/lang/String;": ([a]) => javaDoubleToString(a as number),
  "java/lang/Double.compare(DD)I": ([a, b]) => cmpFloat(a as number, b as number),
  "java/lang/Double.isNaN(D)Z": ([a]) => (Number.isNaN(a) ? 1 : 0),
  "java/lang/Double.isInfinite(D)Z": ([a]) => (Math.abs(a as number) === Infinity ? 1 : 0),
  "java/lang/Double.isFinite(D)Z": ([a]) => (Number.isFinite(a) ? 1 : 0),
  "java/lang/Double.doubleToLongBits(D)J": ([a]) => doubleToLongBits(a as number),
  "java/lang/Double.longBitsToDouble(J)D": ([a]) => longBitsToDouble(a as bigint),
  "java/lang/Double.max(DD)D": ([a, b]) => Math.max(a as number, b as number),
  "java/lang/Double.min(DD)D": ([a, b]) => Math.min(a as number, b as number),
  "java/lang/Double.sum(DD)D": ([a, b]) => (a as number) + (b as number),
  "java/lang/Double.hashCode(D)I": ([a]) => longHash(doubleToLongBits(a as number)),
  "java/lang/Boolean.valueOf(Z)Ljava/lang/Boolean;": ([a]) => box("Z", a),
  "java/lang/Boolean.parseBoolean(Ljava/lang/String;)Z": ([s]) => (typeof s === "string" && s.toLowerCase() === "true" ? 1 : 0),
  "java/lang/Boolean.toString(Z)Ljava/lang/String;": ([a]) => (a ? "true" : "false"),
  "java/lang/Boolean.hashCode(Z)I": ([a]) => (a ? 1231 : 1237),
  "java/lang/Character.hashCode(C)I": ([a]) => a,
  "java/lang/Float.hashCode(F)I": ([a]) => floatToIntBits(a as number),
  "java/lang/Short.hashCode(S)I": ([a]) => a,
  "java/lang/Byte.hashCode(B)I": ([a]) => a,
  "java/lang/Character.valueOf(C)Ljava/lang/Character;": ([a]) => box("C", a),
  "java/lang/Character.toString(C)Ljava/lang/String;": ([a]) => String.fromCharCode(a as number),
  "java/lang/Character.isDigit(C)Z": ([a]) => (/\p{Nd}/u.test(String.fromCharCode(a as number)) ? 1 : 0),
  "java/lang/Character.isLetter(C)Z": ([a]) => (/\p{L}/u.test(String.fromCharCode(a as number)) ? 1 : 0),
  "java/lang/Character.isLetterOrDigit(C)Z": ([a]) => (/[\p{L}\p{Nd}]/u.test(String.fromCharCode(a as number)) ? 1 : 0),
  "java/lang/Character.isWhitespace(C)Z": ([a]) => (isJavaWhitespace(a as number) ? 1 : 0),
  "java/lang/Character.isUpperCase(C)Z": ([a]) => (/\p{Lu}/u.test(String.fromCharCode(a as number)) ? 1 : 0),
  "java/lang/Character.isLowerCase(C)Z": ([a]) => (/\p{Ll}/u.test(String.fromCharCode(a as number)) ? 1 : 0),
  "java/lang/Character.toUpperCase(C)C": ([a]) => oneChar(String.fromCharCode(a as number).toUpperCase(), a as number),
  "java/lang/Character.toLowerCase(C)C": ([a]) => oneChar(String.fromCharCode(a as number).toLowerCase(), a as number),
  // String
  "java/lang/String.valueOf(I)Ljava/lang/String;": ([a]) => String(a),
  "java/lang/String.valueOf(J)Ljava/lang/String;": ([a]) => (a as bigint).toString(),
  "java/lang/String.valueOf(F)Ljava/lang/String;": ([a]) => javaFloatToString(a as number),
  "java/lang/String.valueOf(D)Ljava/lang/String;": ([a]) => javaDoubleToString(a as number),
  "java/lang/String.valueOf(Z)Ljava/lang/String;": ([a]) => (a ? "true" : "false"),
  "java/lang/String.valueOf(C)Ljava/lang/String;": ([a]) => String.fromCharCode(a as number),
  "java/lang/String.valueOf(Ljava/lang/Object;)Ljava/lang/String;": ([a], vm) => vm.str(a),
  "java/lang/String.valueOf([C)Ljava/lang/String;": ([a]) => String.fromCharCode(...((a as JArray).data as Uint16Array)),
  "java/lang/String.join(Ljava/lang/CharSequence;[Ljava/lang/CharSequence;)Ljava/lang/String;": ([sep, arr], vm) =>
    ((arr as JArray).data as unknown[]).map((x) => vm.str(x)).join(vm.str(sep)),
  "java/lang/String.join(Ljava/lang/CharSequence;Ljava/lang/Iterable;)Ljava/lang/String;": ([sep, it], vm) =>
    asList(it, vm).map((x) => vm.str(x)).join(vm.str(sep)),
  // System / Objects
  "java/lang/System.nanoTime()J": () => BigInt(Math.round(performance.now() * 1e6)),
  "java/lang/System.currentTimeMillis()J": () => BigInt(Date.now()),
  "java/lang/System.identityHashCode(Ljava/lang/Object;)I": ([o], vm) => (o === null ? 0 : vm.identityHash(o as object)),
  "java/lang/System.lineSeparator()Ljava/lang/String;": () => "\n",
  "java/lang/System.arraycopy(Ljava/lang/Object;ILjava/lang/Object;II)V": ([src, sp, dst, dp, n], vm) => {
    if (src === null || dst === null) vm.throwJava("java/lang/NullPointerException", null);
    const s = src as JArray, d = dst as JArray;
    const [a, b, c] = [sp as number, dp as number, n as number];
    if (a < 0 || b < 0 || c < 0 || a + c > s.length || b + c > d.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", "arraycopy: last source index out of bounds");
    const tmp = Array.prototype.slice.call(s.data, a, a + c);
    for (let i = 0; i < c; i++) (d.data as unknown[])[b + i] = tmp[i];
    return undefined;
  },
  "java/util/Objects.requireNonNull(Ljava/lang/Object;)Ljava/lang/Object;": ([o], vm) => (o === null ? vm.throwJava("java/lang/NullPointerException", null) : o),
  "java/util/Objects.requireNonNull(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;": ([o, m], vm) =>
    o === null ? vm.throwJava("java/lang/NullPointerException", m as string) : o,
  "java/util/Objects.requireNonNullElse(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": ([o, d]) => (o === null ? d : o),
  "java/util/Objects.equals(Ljava/lang/Object;Ljava/lang/Object;)Z": ([a, b], vm) => (javaEquals(a, b, vm) ? 1 : 0),
  "java/util/Objects.hashCode(Ljava/lang/Object;)I": ([a], vm) => javaHash(a, vm),
  "java/util/Objects.isNull(Ljava/lang/Object;)Z": ([a]) => (a === null ? 1 : 0),
  "java/util/Objects.nonNull(Ljava/lang/Object;)Z": ([a]) => (a === null ? 0 : 1),
  "java/util/Objects.toString(Ljava/lang/Object;)Ljava/lang/String;": ([a], vm) => vm.str(a),
  // collections
  "java/util/List.of()Ljava/util/List;": () => newArrayList([], true),
  "java/util/List.of(Ljava/lang/Object;)Ljava/util/List;": (a) => newArrayList([...a], true),
  "java/util/List.of(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;": (a) => newArrayList([...a], true),
  "java/util/List.of(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/List;": (a) => newArrayList([...a], true),
  "java/util/List.of([Ljava/lang/Object;)Ljava/util/List;": ([arr]) => newArrayList([...((arr as JArray).data as unknown[])], true),
  "java/util/Arrays.asList([Ljava/lang/Object;)Ljava/util/List;": ([arr]) => newArrayList([...((arr as JArray).data as unknown[])]),
  "java/util/Arrays.fill([II)V": ([arr, v]) => void (arr as JArray).data.fill(v as never),
  "java/util/Arrays.toString([I)Ljava/lang/String;": ([arr]) => (arr === null ? "null" : `[${Array.from((arr as JArray).data as Int32Array).join(", ")}]`),
  "java/util/Arrays.copyOf([II)[I": ([arr, n], vm) => {
    vm.alloc((n as number) * 4);
    const out = new Int32Array(n as number);
    out.set(((arr as JArray).data as Int32Array).subarray(0, Math.min(n as number, (arr as JArray).length)));
    return new JArray("[I", out);
  },
  "java/lang/Enum.valueOf(Ljava/lang/Class;Ljava/lang/String;)Ljava/lang/Enum;": ([c, n], vm) => vm.enumValueOf((c as JClassRef).name, n as string),
};

function cmpFloat(a: number, b: number): number {
  if (a < b) return -1;
  if (a > b) return 1;
  if (a === b) return Object.is(a, -0) && b === 0 && !Object.is(b, -0) ? -1 : Object.is(b, -0) && a === 0 && !Object.is(a, -0) ? 1 : 0;
  return Number.isNaN(a) ? (Number.isNaN(b) ? 0 : 1) : -1;
}

function oneChar(s: string, fallback: number): number {
  return s.length === 1 ? s.charCodeAt(0) : fallback;
}

function isJavaWhitespace(c: number): boolean {
  if (c === 0x00a0 || c === 0x2007 || c === 0x202f) return false;
  return (c >= 0x09 && c <= 0x0d) || (c >= 0x1c && c <= 0x20) || /[\p{Zs}\p{Zl}\p{Zp}]/u.test(String.fromCharCode(c));
}

function asList(v: unknown, vm: VM): unknown[] {
  if (v instanceof JList) return v.items;
  if (v instanceof JArray) return [...(v.data as unknown[])];
  if (v === null) vm.throwJava("java/lang/NullPointerException", null);
  // Any other collection (a mod class implementing Collection, a set, a game list): its iterator.
  const out: unknown[] = [];
  const it = vm.callVirtual(v, "iterator", "()Ljava/util/Iterator;", []);
  while (vm.callVirtual(it, "hasNext", "()Z", [])) {
    out.push(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []));
    if (out.length > 1 << 20) throw new HostError("ALLOC", "collection too large");
  }
  return out;
}

/** Whether a static method key ("owner.name(desc)") is provided by the class library. */
export const hasStatic = (key: string): boolean => Object.hasOwn(STATIC, key) || jutil.utilHasStatic(key);

const PRIM_CLASS_DESC: Record<string, string> = { int: "I", long: "J", double: "D", float: "F", boolean: "Z", byte: "B", char: "C", short: "S" };
/** java.lang.reflect.Array: making and reading arrays only (no access to anything else). */
function reflectArray(name: string, desc: string, a: unknown[], vm: VM): unknown {
  const arr = (v: unknown): JArray => (v instanceof JArray ? v : v === null || v === undefined ? vm.throwJava("java/lang/NullPointerException", null) : vm.throwJava("java/lang/IllegalArgumentException", "Argument is not an array"));
  const idx = (x: JArray, i: unknown): number => {
    const k = i as number;
    if (k < 0 || k >= x.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", `Index ${k} out of bounds for length ${x.length}`);
    return k;
  };
  const elemDesc = (c: unknown): string => {
    if (!(c instanceof JClassRef)) return vm.throwJava("java/lang/NullPointerException", null);
    if (c.name === "void") vm.throwJava("java/lang/IllegalArgumentException", null);
    return PRIM_CLASS_DESC[c.name] ?? (c.name.startsWith("[") ? c.name : `L${c.name};`);
  };
  switch (name + desc) {
    case "newInstance(Ljava/lang/Class;I)Ljava/lang/Object;":
      return vm.newArray ? vm.newArray(`[${elemDesc(a[0])}`, a[1] as number) : NO;
    case "newInstance(Ljava/lang/Class;[I)Ljava/lang/Object;": {
      const dims = Array.from(arr(a[1]).data as Int32Array);
      if (!vm.newArray || !dims.length) return NO;
      const make = (k: number, type: string): JArray => {
        const out = vm.newArray!(type, dims[k]);
        if (k + 1 < dims.length) for (let i = 0; i < dims[k]; i++) (out.data as unknown[])[i] = make(k + 1, type.slice(1));
        return out;
      };
      return make(0, "[".repeat(dims.length) + elemDesc(a[0]));
    }
    case "getLength(Ljava/lang/Object;)I":
      return arr(a[0]).length;
    case "get(Ljava/lang/Object;I)Ljava/lang/Object;": {
      const x = arr(a[0]);
      const v = (x.data as ArrayLike<unknown>)[idx(x, a[1])];
      return x.type.length === 2 && x.type !== "[L" ? box(x.type[1], x.type === "[Z" ? (v ? 1 : 0) : v) : v;
    }
    case "set(Ljava/lang/Object;ILjava/lang/Object;)V": {
      const x = arr(a[0]);
      const k = idx(x, a[1]);
      if (x.type.length === 2) (x.data as unknown as unknown[])[k] = unbox(x.type[1], a[2], vm);
      else (x.data as unknown[])[k] = a[2];
      return undefined;
    }
  }
  if (/^get(Int|Long|Double|Float|Boolean|Byte|Char|Short)\(Ljava\/lang\/Object;I\)/.test(name + desc)) {
    const x = arr(a[0]);
    return (x.data as ArrayLike<unknown>)[idx(x, a[1])];
  }
  if (/^set(Int|Long|Double|Float|Boolean|Byte|Char|Short)\(Ljava\/lang\/Object;I/.test(name + desc)) {
    const x = arr(a[0]);
    (x.data as unknown as unknown[])[idx(x, a[1])] = a[2];
    return undefined;
  }
  return NO;
}

export function invokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  {
    const r = more.moreInvokeStatic(owner, name, desc, args, vm);
    if (r !== more.NOT_MORE) return r;
  }
  // The default file system is the virtual mod storage (JEI, Mezz Config, Particle Core); the rest of
  // FileSystems (new/zip file systems) stays blocked.
  if (owner === "java/nio/file/FileSystems" && name === "getDefault") return vfs.DEFAULT_FS;
  if (owner === "net/minecraft/util/StringRepresentable" && (name === "fromEnum" || name === "fromValues")) {
    const r = modEnumCodec(args[0], vm);
    if (r !== NO) return r;
  }
  // java.lang.invoke (mhandles.ts): handles are names; calling one goes through the normal checks.
  if (owner === "java/lang/invoke/MethodHandles" || owner === "java/lang/invoke/MethodType") {
    const r = mh.mhInvokeStatic(owner, name, desc, args, vm as mh.MhVM);
    if (r !== mh.NOT_MH) return r;
  }
  if (owner === "java/lang/reflect/Array") {
    const r = reflectArray(name, desc, args, vm);
    if (r !== NO) return r;
  }
  if (owner === "java/lang/reflect/Modifier") {
    const r = reflect.modifierStatic(name, args);
    if (r !== reflect.NOT_REFLECT) return r;
  }
  // Loosened (owner, 2026-12-08): no environment in the browser, so the environment is empty; pools
  // are the single-threaded executor emulation (tasks run on the game thread, within the budget).
  if (owner === "java/lang/reflect/Proxy") {
    const r = proxy.proxyInvokeStatic(name, args, vm);
    if (r !== proxy.NOT_PROXY) return r;
  }
  if (owner === "java/lang/System" && name === "getenv") return desc.startsWith("()") ? new JMap(true) : null;
  if (owner === "java/util/concurrent/ForkJoinPool" && (name === "commonPool" || name === "managedBlock")) return name === "commonPool" ? new jutil.JExecutor() : undefined;
  if (owner === "java/lang/Thread" || owner === "java/lang/ThreadLocal" || owner === "java/util/concurrent/locks/LockSupport") {
    const r = threads.threadInvokeStatic(owner, name, desc, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (owner === "java/text/NumberFormat" || owner === "java/text/DecimalFormat" || owner === "java/text/DecimalFormatSymbols" || owner === "java/time/Duration" || owner === "java/time/Instant" || owner === "java/net/URI") {
    const r = jtext.textInvokeStatic(owner, name, desc, args, vm);
    if (r !== jtext.NOT_TEXT) return r;
  }
  if (owner === "com/sun/jna/Platform") {
    // JNA's platform checks: an unknown OS (no Windows/macOS/Linux branch runs); native calls themselves
    // are not available (their part switches off).
    if (/^is[A-Z]/.test(name) && desc.endsWith(")Z")) return 0;
    if (name === "getOSType") return -1;
  }
  checkBlocked(owner, name, vm);
  {
    const r = jextra.extraInvokeStatic(owner, name, desc, args, vm);
    if (r !== jextra.NOT_EXTRA) return r;
  }
  if (!STATIC[`${owner}.${name}${desc}`]) {
    const u = jutil.utilInvokeStatic(owner, name, desc, args, vm);
    if (u !== jutil.NOT_UTIL) return u;
  }
  if (vfs.isVfsOwner(owner)) {
    const r = vfs.vfsInvokeStatic(owner, name, desc, args, vm);
    if (r !== vfs.NOT_VFS) return r;
  }
  if (owner === "java/util/Optional") {
    if (name === "empty") return EMPTY_OPT;
    if (name === "ofNullable") return args[0] === null || args[0] === undefined ? EMPTY_OPT : new JOptional(args[0]);
    if (name === "of") {
      if (args[0] === null || args[0] === undefined) vm.throwJava("java/lang/NullPointerException", null);
      return new JOptional(args[0]);
    }
  }
  const fn = STATIC[`${owner}.${name}${desc}`];
  if (!fn) {
    if (isFabricOwner(owner)) {
      const r = fabric.fabricInvokeStatic(owner, name, desc, args, vm);
      if (r !== fabric.NOT_FABRIC) return r;
    }
    if (owner === "org/lwjgl/glfw/GLFW" && vm.fabric) {
      const r = fabric.glfwInvokeStatic(name, args, vm);
      if (r !== fabric.NOT_FABRIC) return r;
    }
    return NO;
  }
  return fn(args, vm);
}

const isFabricOwner = (o: string) => o.startsWith("net/fabricmc/");

// ---------------------------------------------------------------------------------------------
// Virtual methods on built-in kinds

function strIndex(s: string, i: number, vm: VM, end = false): void {
  if (i < 0 || i > s.length || (!end && i === s.length)) vm.throwJava("java/lang/StringIndexOutOfBoundsException", `index ${i}, length ${s.length}`);
}

function javaTrim(s: string): string {
  let a = 0, b = s.length;
  while (a < b && s.charCodeAt(a) <= 32) a++;
  while (b > a && s.charCodeAt(b - 1) <= 32) b--;
  return s.slice(a, b);
}

function compareStrings(a: string, b: string): number {
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) {
    const d = a.charCodeAt(i) - b.charCodeAt(i);
    if (d !== 0) return d;
  }
  return a.length - b.length;
}

function stringMethod(s: string, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "length()I":
      return s.length;
    case "charAt(I)C":
      strIndex(s, a[0] as number, vm);
      return s.charCodeAt(a[0] as number);
    case "isEmpty()Z":
      return s.length === 0 ? 1 : 0;
    case "isBlank()Z":
      return [...s].every((c) => isJavaWhitespace(c.charCodeAt(0))) ? 1 : 0;
    case "equals(Ljava/lang/Object;)Z":
      return s === a[0] ? 1 : 0;
    case "equalsIgnoreCase(Ljava/lang/String;)Z":
      return typeof a[0] === "string" && s.toLowerCase() === a[0].toLowerCase() ? 1 : 0;
    case "compareToIgnoreCase(Ljava/lang/String;)I": {
      // Character by character on Character.toLowerCase(Character.toUpperCase(c)), as String.CASE_INSENSITIVE_ORDER.
      const t = String(a[0]);
      const fold = (c: string) => c.toUpperCase().toLowerCase().charCodeAt(0);
      for (let i = 0; i < Math.min(s.length, t.length); i++) {
        const d = fold(s[i]) - fold(t[i]);
        if (d !== 0) return d;
      }
      return s.length - t.length;
    }
    case "hashCode()I":
      return stringHash(s);
    case "toString()Ljava/lang/String;":
    case "intern()Ljava/lang/String;":
      return s;
    case "toUpperCase()Ljava/lang/String;":
      return s.toUpperCase();
    case "toLowerCase()Ljava/lang/String;":
      return s.toLowerCase();
    case "trim()Ljava/lang/String;":
      return javaTrim(s);
    case "strip()Ljava/lang/String;":
      return s.trim();
    case "substring(I)Ljava/lang/String;":
      strIndex(s, a[0] as number, vm, true);
      return s.slice(a[0] as number);
    case "substring(II)Ljava/lang/String;": {
      const [b, e] = a as number[];
      if (b < 0 || e > s.length || b > e) vm.throwJava("java/lang/StringIndexOutOfBoundsException", `begin ${b}, end ${e}, length ${s.length}`);
      return s.slice(b, e);
    }
    case "indexOf(Ljava/lang/String;)I":
      return s.indexOf(a[0] as string);
    case "indexOf(I)I":
      return s.indexOf(String.fromCodePoint(a[0] as number));
    case "subSequence(II)Ljava/lang/CharSequence;": {
      const [b, e] = a as number[];
      if (b < 0 || e > s.length || b > e) vm.throwJava("java/lang/StringIndexOutOfBoundsException", `begin ${b}, end ${e}, length ${s.length}`);
      return s.slice(b, e);
    }
    case "indexOf(Ljava/lang/String;I)I":
      return s.indexOf(vm.str(a[0]), Math.max(0, a[1] as number));
    case "indexOf(II)I":
      return s.indexOf(String.fromCodePoint(a[0] as number), Math.max(0, a[1] as number));
    case "lastIndexOf(I)I":
      return s.lastIndexOf(String.fromCodePoint(a[0] as number));
    case "lastIndexOf(Ljava/lang/String;I)I":
      return (a[1] as number) < 0 ? -1 : s.lastIndexOf(vm.str(a[0]), a[1] as number);
    case "lastIndexOf(II)I":
      return (a[1] as number) < 0 ? -1 : s.lastIndexOf(String.fromCodePoint(a[0] as number), a[1] as number);
    case "lastIndexOf(Ljava/lang/String;)I":
      return s.lastIndexOf(a[0] as string);
    case "contains(Ljava/lang/CharSequence;)Z":
      return s.includes(vm.str(a[0])) ? 1 : 0;
    case "startsWith(Ljava/lang/String;)Z":
      return s.startsWith(a[0] as string) ? 1 : 0;
    case "endsWith(Ljava/lang/String;)Z":
      return s.endsWith(a[0] as string) ? 1 : 0;
    case "replace(CC)Ljava/lang/String;":
      return s.split(String.fromCharCode(a[0] as number)).join(String.fromCharCode(a[1] as number));
    case "replace(Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/lang/String;":
      return s.split(vm.str(a[0])).join(vm.str(a[1]));
    case "concat(Ljava/lang/String;)Ljava/lang/String;":
      return s + (a[0] as string);
    // Regex methods: Java patterns translated to JS (the common subset; anything else is an
    // ordinary PatternSyntaxException-like IllegalArgumentException in the mod).
    case "replaceAll(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;":
      return s.replace(javaRegex(vm.str(a[0]), "g", vm), javaReplacement(vm.str(a[1])));
    case "replaceFirst(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;":
      return s.replace(javaRegex(vm.str(a[0]), "", vm), javaReplacement(vm.str(a[1])));
    case "matches(Ljava/lang/String;)Z":
      return javaRegex(vm.str(a[0]), "", vm, true).test(s) ? 1 : 0;
    case "split(Ljava/lang/String;)[Ljava/lang/String;":
    case "split(Ljava/lang/String;I)[Ljava/lang/String;": {
      const limit = a.length > 1 ? (a[1] as number) : 0;
      const parts = javaSplit(s, vm.str(a[0]), limit, vm);
      vm.alloc(parts.length * 16);
      return new JArray("[Ljava/lang/String;", parts);
    }
    case "compareTo(Ljava/lang/String;)I":
    case "compareTo(Ljava/lang/Object;)I":
      if (a[0] === null) vm.throwJava("java/lang/NullPointerException", null);
      return compareStrings(s, a[0] as string);
    case "repeat(I)Ljava/lang/String;":
      if ((a[0] as number) < 0) vm.throwJava("java/lang/IllegalArgumentException", `count is negative: ${a[0] as number}`);
      vm.alloc(s.length * (a[0] as number) * 2);
      return s.repeat(a[0] as number);
    case "toCharArray()[C": {
      const out = new Uint16Array(s.length);
      for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
      return new JArray("[C", out);
    }
  }
  return NO;
}

function boxMethod(b: JBox, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "isNaN()Z":
      return Number.isNaN(b.v) ? 1 : 0;
    case "isInfinite()Z":
      return b.v === Infinity || b.v === -Infinity ? 1 : 0;
    case "intValue()I":
    case "shortValue()S":
    case "byteValue()B":
      return typeof b.v === "bigint" ? Number(BigInt.asIntN(32, b.v)) : b.cls === "java/lang/Float" || b.cls === "java/lang/Double" ? d2i(b.v) : b.v;
    case "longValue()J":
      return unbox("J", b, vm);
    case "floatValue()F":
      return unbox("F", b, vm);
    case "doubleValue()D":
      return unbox("D", b, vm);
    case "booleanValue()Z":
    case "charValue()C":
      return b.v;
    case "equals(Ljava/lang/Object;)Z":
      return javaEquals(b, a[0], vm) ? 1 : 0;
    case "hashCode()I":
      return javaHash(b, vm);
    case "toString()Ljava/lang/String;":
      return boxToString(b);
  }
  if (key.startsWith("compareTo(")) {
    const o = a[0] as JBox;
    if (b.cls === "java/lang/Float" || b.cls === "java/lang/Double") return cmpFloat(b.v as number, o.v as number);
    return b.v < o.v ? -1 : b.v > o.v ? 1 : 0;
  }
  return NO;
}

function sbMethod(sb: JStringBuilder, key: string, a: unknown[], vm: VM): unknown {
  if (key.startsWith("append(")) {
    const d = key.slice(7, key.indexOf(")"));
    // append(CharSequence, start, end) / append(char[], offset, len): a part only, as the JDK does.
    if (d === "Ljava/lang/CharSequence;II") {
      const t = a[0] === null ? "null" : vm.str(a[0]);
      const [s0, e0] = [a[1] as number, a[2] as number];
      if (s0 < 0 || e0 > t.length || s0 > e0) vm.throwJava("java/lang/IndexOutOfBoundsException", `start ${s0}, end ${e0}, length ${t.length}`);
      sb.s += t.slice(s0, e0);
      return sb;
    }
    if (d === "[CII") {
      const data = (a[0] as JArray).data as Uint16Array;
      sb.s += String.fromCharCode(...data.subarray(a[1] as number, (a[1] as number) + (a[2] as number)));
      return sb;
    }
    sb.s += d.length === 1 ? primitiveToString(d, a[0]) : d === "[C" ? String.fromCharCode(...((a[0] as JArray).data as Uint16Array)) : vm.str(a[0]);
    vm.alloc(16);
    return sb;
  }
  if (key === "appendCodePoint(I)Ljava/lang/StringBuilder;") {
    sb.s += String.fromCodePoint(a[0] as number);
    return sb;
  }
  switch (key) {
    case "toString()Ljava/lang/String;":
      return sb.s;
    case "length()I":
      return sb.s.length;
    case "isEmpty()Z":
      return sb.s.length === 0 ? 1 : 0;
    case "charAt(I)C":
      strIndex(sb.s, a[0] as number, vm);
      return sb.s.charCodeAt(a[0] as number);
    case "reverse()Ljava/lang/StringBuilder;":
      sb.s = [...sb.s].reverse().join("");
      return sb;
    case "setLength(I)V":
      sb.s = sb.s.slice(0, a[0] as number).padEnd(a[0] as number, "\0");
      return undefined;
    case "insert(ILjava/lang/String;)Ljava/lang/StringBuilder;":
      strIndex(sb.s, a[0] as number, vm, true);
      sb.s = sb.s.slice(0, a[0] as number) + vm.str(a[1]) + sb.s.slice(a[0] as number);
      return sb;
    case "setCharAt(IC)V":
      strIndex(sb.s, a[0] as number, vm);
      sb.s = sb.s.slice(0, a[0] as number) + String.fromCharCode(a[1] as number) + sb.s.slice((a[0] as number) + 1);
      return undefined;
    case "deleteCharAt(I)Ljava/lang/StringBuilder;":
      strIndex(sb.s, a[0] as number, vm);
      sb.s = sb.s.slice(0, a[0] as number) + sb.s.slice((a[0] as number) + 1);
      return sb;
  }
  return NO;
}

function mutable(l: JList | JMap, vm: VM): void {
  if (l.immutable) vm.throwJava("java/lang/UnsupportedOperationException", null);
}

function listMethod(l: JList, key: string, a: unknown[], vm: VM): unknown {
  const idx = (i: number, size: number) => {
    if (i < 0 || i >= size) vm.throwJava("java/lang/IndexOutOfBoundsException", `Index ${i} out of bounds for length ${size}`);
  };
  switch (key) {
    case "add(Ljava/lang/Object;)Z":
      mutable(l, vm);
      vm.alloc(8);
      l.items.push(a[0]);
      return 1;
    case "add(ILjava/lang/Object;)V":
      mutable(l, vm);
      if ((a[0] as number) < 0 || (a[0] as number) > l.items.length) idx(a[0] as number, l.items.length);
      vm.alloc(8);
      l.items.splice(a[0] as number, 0, a[1]);
      return undefined;
    case "get(I)Ljava/lang/Object;":
      idx(a[0] as number, l.items.length);
      return l.items[a[0] as number];
    case "set(ILjava/lang/Object;)Ljava/lang/Object;": {
      mutable(l, vm);
      idx(a[0] as number, l.items.length);
      const old = l.items[a[0] as number];
      l.items[a[0] as number] = a[1];
      return old;
    }
    case "size()I":
      return l.items.length;
    case "isEmpty()Z":
      return l.items.length === 0 ? 1 : 0;
    case "remove(I)Ljava/lang/Object;":
      mutable(l, vm);
      idx(a[0] as number, l.items.length);
      return l.items.splice(a[0] as number, 1)[0];
    case "remove(Ljava/lang/Object;)Z": {
      mutable(l, vm);
      const i = l.items.findIndex((x) => javaEquals(a[0], x, vm));
      if (i >= 0) l.items.splice(i, 1);
      return i >= 0 ? 1 : 0;
    }
    case "clear()V":
      mutable(l, vm);
      l.items.length = 0;
      return undefined;
    case "contains(Ljava/lang/Object;)Z":
      return l.items.some((x) => javaEquals(a[0], x, vm)) ? 1 : 0;
    case "indexOf(Ljava/lang/Object;)I":
      return l.items.findIndex((x) => javaEquals(a[0], x, vm));
    case "iterator()Ljava/util/Iterator;":
      return new JIterator(l.items);
    case "addAll(Ljava/util/Collection;)Z":
      mutable(l, vm);
      l.items.push(...asList(a[0], vm));
      return 1;
    case "forEach(Ljava/util/function/Consumer;)V":
      for (const x of [...l.items]) vm.callLambda(a[0], [x]);
      return undefined;
    case "equals(Ljava/lang/Object;)Z":
      return javaEquals(l, a[0], vm) ? 1 : 0;
    case "hashCode()I":
      return javaHash(l, vm);
    case "toString()Ljava/lang/String;":
      return builtinToString(l, vm);
  }
  return NO;
}

function mapMethod(m: JMap, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "put(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": {
      mutable(m, vm);
      const k = mapKeyIn(m, a[0], vm);
      const old = m.m.get(k);
      if (!old) vm.alloc(32);
      m.m.set(k, [a[0], a[1]]);
      return old ? old[1] : null;
    }
    case "get(Ljava/lang/Object;)Ljava/lang/Object;":
      return m.m.get(mapKeyIn(m, a[0], vm))?.[1] ?? null;
    case "getOrDefault(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": {
      const e = m.m.get(mapKeyIn(m, a[0], vm));
      return e ? e[1] : a[1];
    }
    case "containsKey(Ljava/lang/Object;)Z":
      return m.m.has(mapKeyIn(m, a[0], vm)) ? 1 : 0;
    case "remove(Ljava/lang/Object;)Ljava/lang/Object;": {
      mutable(m, vm);
      const k = mapKeyIn(m, a[0], vm);
      const old = m.m.get(k);
      m.m.delete(k);
      return old ? old[1] : null;
    }
    case "size()I":
      return m.m.size;
    case "isEmpty()Z":
      return m.m.size === 0 ? 1 : 0;
    case "clear()V":
      mutable(m, vm);
      m.m.clear();
      return undefined;
    case "putIfAbsent(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": {
      const k = mapKeyIn(m, a[0], vm);
      const old = m.m.get(k);
      if (old && old[1] !== null) return old[1];
      mutable(m, vm);
      m.m.set(k, [a[0], a[1]]);
      return null;
    }
    case "computeIfAbsent(Ljava/lang/Object;Ljava/util/function/Function;)Ljava/lang/Object;": {
      const k = mapKeyIn(m, a[0], vm);
      const old = m.m.get(k);
      if (old && old[1] !== null) return old[1];
      const v = vm.callLambda(a[1], [a[0]]);
      if (v !== null) {
        mutable(m, vm);
        m.m.set(k, [a[0], v]);
      }
      return v;
    }
    case "keySet()Ljava/util/Set;":
      return mapView(m, "keys", vm);
    case "values()Ljava/util/Collection;":
      return mapView(m, "values", vm);
    case "entrySet()Ljava/util/Set;":
      return mapView(m, "entries", vm);
    case "forEach(Ljava/util/function/BiConsumer;)V":
      for (const [k, v] of mapEntries(m, vm)) vm.callLambda(a[0], [k, v]);
      return undefined;
    case "toString()Ljava/lang/String;":
      return builtinToString(m, vm);
  }
  return NO;
}

function ciMethod(ci: JCallbackInfo, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "cancel()V":
      if (!ci.cancellable) throw new HostError("MIXIN", `cancel() called on non-cancellable injector ${ci.id}`);
      ci.cancelled = true;
      return undefined;
    case "isCancelled()Z":
      return ci.cancelled ? 1 : 0;
    case "isCancellable()Z":
      return ci.cancellable ? 1 : 0;
    case "getId()Ljava/lang/String;":
      return ci.id;
    case "setReturnValue(Ljava/lang/Object;)V":
      if (!ci.cancellable) throw new HostError("MIXIN", `setReturnValue() on non-cancellable injector ${ci.id}`);
      ci.rv = a[0];
      ci.cancelled = true;
      return undefined;
    case "getReturnValue()Ljava/lang/Object;":
      return ci.rv;
  }
  const m = /^getReturnValue([ZBCDFIJS])\(\)/.exec(key);
  if (m) return unbox(m[1], ci.rv, vm);
  return NO;
}

/**
 * Virtual call on a built-in kind. Returns NO if not handled (caller reports UNSUPPORTED).
 * For JObjects this is only the fallback after mod-class lookup failed (Throwable/Enum/Object methods).
 */
/**
 * Concrete Java collections a mod class may extend (`new HashMap<>() {{ put(..); }}`, SnakeYAML's
 * IdentityHashMap subclasses): the object keeps a class-library collection, and every method the mod
 * class doesn't override runs on it. (The JDK's own methods calling each other don't reach the mod's
 * overrides here: putAll doesn't call an overridden put.)
 */
const DELEGATE_BASES = new Set(["java/util/HashMap", "java/util/LinkedHashMap", "java/util/IdentityHashMap", "java/util/TreeMap", "java/util/WeakHashMap", "java/util/concurrent/ConcurrentHashMap", "java/util/Hashtable", "java/util/ArrayList", "java/util/LinkedList", "java/util/HashSet", "java/util/LinkedHashSet", "java/util/TreeSet", "java/util/ArrayDeque", "java/util/Vector", "java/util/Stack", "java/util/EnumMap"]);
export const isDelegateBase = (owner: string): boolean => DELEGATE_BASES.has(owner);
/** The class-library collection behind a mod object extending a concrete Java collection, if any. */
export const delegateOf = (v: unknown): unknown => (v instanceof JObject ? v.fields.get("@delegate") : undefined);

export function invokeVirtual(self: unknown, owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (mh.isMhObject(self)) {
    const r = mh.mhInvokeVirtual(self, name, desc, args, vm as mh.MhVM);
    if (r !== mh.NOT_MH) return r;
  }
  if (more.isMoreObject(self)) {
    const r = more.moreInvokeVirtual(self, name, desc, args, vm);
    if (r !== more.NOT_MORE) return r;
  }
  if (typeof self === "string") {
    const r = more.moreStringVirtual(self, name, desc, args, vm);
    if (r !== more.NOT_MORE) return r;
  }
  const del = delegateOf(self);
  if (del !== undefined && del !== self) return invokeVirtual(del, owner, name, desc, args, vm);
  if (self instanceof JList && self.view) {
    const r = viewMethod(self, self.view, name, desc, args, vm);
    if (r !== NO) return r;
  }
  if (self instanceof JObject && owner === "java/lang/ClassValue" && (name === "get" || name === "remove") && args[0] instanceof JClassRef) {
    let cache = self.fields.get("@classValues") as Map<string, unknown> | undefined;
    if (!cache) self.fields.set("@classValues", (cache = new Map()));
    const c = args[0].name;
    if (name === "remove") {
      cache.delete(c);
      return undefined;
    }
    if (!cache.has(c)) cache.set(c, vm.callVirtual(self, "computeValue", "(Ljava/lang/Class;)Ljava/lang/Object;", [args[0]]));
    return cache.get(c);
  }
  if (vfs.isVfsObject(self)) {
    const r = vfs.vfsInvokeVirtual(self, name, desc, args, vm);
    if (r !== vfs.NOT_VFS) return r;
  }
  if (self instanceof JOptional) {
    const r = optionalMethod(self, name + desc, args, vm);
    if (r !== NO) return r;
  }
  if (jutil.isUtilObject(self)) {
    const r = jutil.utilInvokeVirtual(self, name, desc, args, vm);
    if (r !== jutil.NOT_UTIL) return r;
  }
  if (self instanceof JLambda && name !== self.sam) {
    const r = jutil.lambdaDefaultMethod(self, name, desc, args, vm);
    if (r !== jutil.NOT_UTIL) return r;
  }
  if (self instanceof JMap) {
    // EnumMap's methods take Enum keys (put(Enum, Object)): the same map methods.
    const d = owner === "java/util/EnumMap" ? desc.replace(/Ljava\/lang\/Enum;/g, "Ljava/lang/Object;") : desc;
    const r = jutil.utilMapMethod(self, name, d, args, vm, (k) => mapKeyIn(self, k, vm));
    if (r !== jutil.NOT_UTIL) return r;
  }
  if (fabric.isFabricObject(self)) {
    const r = fabric.fabricInvokeVirtual(self, name, desc, args, vm);
    if (r !== fabric.NOT_FABRIC) return r;
  }
  if (reflect.isReflectObject(self)) {
    const r = reflect.reflectInvoke(self, name, desc, args, vm as reflect.ReflectVM);
    if (r !== reflect.NOT_REFLECT) return r;
    throw new HostError("UNSUPPORTED", `${dotted(owner)}.${name} (reflection) is not available`, `${owner}.${name}${desc}`);
  }
  if (self instanceof proxy.JProxy) {
    const mi = (vm as VM & { modImplements?(o: JObject, n: string, d: string): boolean }).modImplements;
    return proxy.proxyCall(self, owner, name, desc, args, vm, (o, n, d) => !!mi?.call(vm, o, n, d));
  }
  if (self instanceof proxy.JProxyMethod) {
    const r = proxy.proxyMethodCall(self, name, args, vm);
    if (r !== proxy.NOT_PROXY) return r;
  }
  if (threads.isThreadObject(self)) {
    const r = threads.threadInvokeVirtual(self, name, desc, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (jextra.isExtraObject(self)) {
    const r = jextra.extraInvokeVirtual(self, name, desc, args, vm);
    if (r !== jextra.NOT_EXTRA) return r;
  }
  if (jtext.isTextObject(self)) {
    const r = jtext.textInvokeVirtual(self, name, desc, args, vm);
    if (r !== jtext.NOT_TEXT) return r;
  }
  if (self instanceof JObject) {
    const base = jabstract.abstractBase(self, vm);
    if (base) {
      const r = jabstract.abstractMethod(self, base, name, desc, args, vm);
      if (r !== jabstract.NOT_ABSTRACT) return r;
    }
  }
  if (self instanceof JObject && (owner === "java/lang/ThreadLocal" || owner === "java/lang/InheritableThreadLocal" || !owner.startsWith("java/")) && threads.extendsClass(self, vm, "java/lang/ThreadLocal")) {
    const r = threads.threadLocalSubclassMethod(self, name, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (self instanceof JObject && (owner === "java/lang/Thread" || owner === "java/lang/Runnable" || !owner.startsWith("java/")) && threads.extendsThread(self, vm)) {
    const r = threads.threadSubclassMethod(self, name, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (self instanceof JClassRef && (owner.startsWith("java/lang/reflect/") || owner === "java/lang/Object") && (name === "equals" || name === "hashCode" || name === "toString" || name === "getTypeName")) {
    // Class.equals/hashCode/toString through Type or Object: plain object methods, not reflection.
    if (name === "equals") return args[0] === self || (args[0] instanceof JClassRef && args[0].name === self.name) ? 1 : 0;
    if (name === "hashCode") return stringHash(self.name);
    return name === "getTypeName" ? dotted(self.name) : classRefMethod(self, "toString()Ljava/lang/String;", [], vm);
  }
  if (self instanceof JClassRef && (name === "getClassLoader" || name === "getResourceAsStream" || name === "getResource")) {
    const r = threads.classLoaderMethod(self, name, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (self instanceof JClassRef && isAccountClass(self.name)) throw new HostError("SECURITY", `blocked: ${dotted(self.name)}.${name} (the player's account)`, `${self.name}.${name}`);
  if (self instanceof JClassRef) {
    // Reflection over the mod's own classes (annotations, fields, methods). Game classes stay blocked below.
    const rc = (vm as reflect.ReflectVM).modClass?.(self.name);
    if (rc) {
      const r = reflect.reflectClassMethod(self, rc, name, desc, args, vm as reflect.ReflectVM);
      if (r !== reflect.NOT_REFLECT) return r;
    } else if (JDK_EMPTY_REFLECT.has(name)) {
      // Java's own classes, primitives, arrays and (loosened rules) game classes: member lists come
      // back empty and lookups fail as "no such member", so a mod probing for a method (Entity
      // Culling's renderer extension) or a config library probing field types moves on.
      if (name === "getDeclaredField" || name === "getField") return vm.throwJava("java/lang/NoSuchFieldException", vm.str(args[0]));
      if (name === "getDeclaredMethod" || name === "getMethod" || name === "getDeclaredConstructor" || name === "getConstructor") return vm.throwJava("java/lang/NoSuchMethodException", name.endsWith("Constructor") ? `${dotted(self.name)}.<init>` : vm.str(args[0]));
      return new JArray(JDK_EMPTY_REFLECT.get(name)!, []);
    } else if (name === "getAnnotation" || name === "getDeclaredAnnotation") return null;
    else if (name === "isAnnotationPresent") return 0;
    else if (name === "getAnnotations" || name === "getDeclaredAnnotations" || name === "getAnnotationsByType" || name === "getDeclaredAnnotationsByType") return new JArray("[Ljava/lang/annotation/Annotation;", []);
  }
  checkBlocked(owner, name, vm);
  const key = name + desc;
  let r: unknown = NO;
  if (typeof self === "string") {
    r = stringMethod(self, key, args, vm);
    if (r === NO) {
      const u = jutil.utilStringMethod(self, name, desc, args, vm);
      if (u !== jutil.NOT_UTIL) r = u;
    }
  }
  else if (self instanceof JBox) r = boxMethod(self, key, args, vm);
  else if (self instanceof JStringBuilder) r = sbMethod(self, self.buffer ? key.replaceAll("Ljava/lang/StringBuffer;", "Ljava/lang/StringBuilder;") : key, args, vm);
  else if (self instanceof JList) {
    r = listMethod(self, key, args, vm);
    if (r === NO) {
      const u = jutil.utilListMethod(self, name, desc, args, vm);
      if (u !== jutil.NOT_UTIL) r = u;
    }
    if (self.pq && r !== NO && /^(add|offer|addAll|addLast|offerLast|addFirst|offerFirst|push)$/.test(name)) jutil.pqSort(self, vm);
  } else if (self instanceof JMap)
    r = mapMethod(
      self,
      owner === "java/util/EnumMap"
        ? key.replace(/Ljava\/lang\/Enum;/g, "Ljava/lang/Object;")
        : // ConcurrentSkipListMap: a TreeMap here; its keySet()/navigableKeySet() name NavigableSet.
          owner === "java/util/concurrent/ConcurrentSkipListMap" || owner === "java/util/concurrent/ConcurrentNavigableMap"
          ? key.replace(/\)Ljava\/util\/NavigableSet;$/, ")Ljava/util/Set;").replace(/^navigableKeySet\(\)/, "keySet()")
          : key,
      args,
      vm,
    );
  else if (self instanceof JCallbackInfo) r = ciMethod(self, key, args, vm);
  else if (self instanceof JOperation && key === "call([Ljava/lang/Object;)Ljava/lang/Object;") {
    const given = args[0] === null ? [] : ((args[0] as JArray).data as unknown[]);
    if (given.length !== self.types.length) throw new HostError("MIXIN", `Operation.call expected ${self.types.length} argument(s), got ${given.length}`);
    const r2 = self.fn(given.map((v, i) => (self.types[i].length === 1 ? unbox(self.types[i], v, vm) : v)));
    r = self.ret === "V" ? null : self.ret.length === 1 ? box(self.ret, r2) : r2;
  } else if (self instanceof JArgs) {
    const i = args[0] as number;
    const check = () => {
      if (i < 0 || i >= self.values.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", `Index ${i} out of bounds for length ${self.values.length}`);
    };
    if (key === "get(I)Ljava/lang/Object;") {
      check();
      r = self.types[i].length === 1 ? box(self.types[i], self.values[i]) : self.values[i];
    } else if (key === "set(ILjava/lang/Object;)V") {
      check();
      self.values[i] = self.types[i].length === 1 ? unbox(self.types[i], args[1], vm) : args[1];
      r = undefined;
    } else if (key === "size()I") r = self.values.length;
  }
  else if (self instanceof JIterator) {
    if (key === "hasMoreElements()Z") r = self.i < self.items.length ? 1 : 0;
    else if (key === "nextElement()Ljava/lang/Object;") {
      if (self.i >= self.items.length) vm.throwJava("java/util/NoSuchElementException", null);
      r = self.items[self.i++];
    } else if (key === "asIterator()Ljava/util/Iterator;") r = self;
    else if (key === "remove()V") r = jutil.utilIteratorMethod(self, key, vm);
    else if (key === "forEachRemaining(Ljava/util/function/Consumer;)V") {
      while (self.i < self.items.length) jutil.call(vm, args[0], "Consumer", [self.items[self.i++]]);
      r = undefined;
    } else if (key === "hasNext()Z") r = self.i < self.items.length ? 1 : 0;
    else if (key === "next()Ljava/lang/Object;") {
      if (self.i >= self.items.length) vm.throwJava("java/util/NoSuchElementException", null);
      r = self.items[self.i++];
    }
  } else if (self instanceof JEntry) {
    if (key === "getKey()Ljava/lang/Object;") r = self.k;
    else if (key === "getValue()Ljava/lang/Object;") r = self.v;
    else if (key === "setValue(Ljava/lang/Object;)Ljava/lang/Object;") r = jutil.utilEntryMethod(self, key, args);
    else if (key === "toString()Ljava/lang/String;") r = builtinToString(self, vm);
    else if (key === "equals(Ljava/lang/Object;)Z") r = args[0] instanceof JEntry && javaEquals(self.k, args[0].k, vm) && (self.v === args[0].v || javaEquals(self.v, args[0].v, vm)) ? 1 : 0;
  } else if (self instanceof JPrintStream) {
    // System.out/err.printf / format (I18n Update Mod's log, run 47869559074): to the mod's log.
    if ((name === "printf" || name === "format") && desc.endsWith("[Ljava/lang/Object;)Ljava/io/PrintStream;")) {
      const [f, arr] = desc.startsWith("(Ljava/util/Locale;") ? [args[1], args[2]] : [args[0], args[1]];
      vm.log(jutil.javaFormat(vm.str(f), arr === null ? [] : jutil.items(arr, vm), vm).replace(/\n$/, ""));
      r = self;
    } else if (name === "println" || name === "print") {
      const d = desc.slice(1, desc.indexOf(")"));
      const text = d === "" ? "" : d.length === 1 ? primitiveToString(d, args[0]) : vm.str(args[0]);
      vm.log(text);
      r = undefined;
    }
  } else if (self instanceof JClassRef) {
    if (key === "getName()Ljava/lang/String;") r = dotted(self.name);
    else if (key === "getSimpleName()Ljava/lang/String;") {
      // Arrays: the component's simple name and "[]" per dimension ("[Ljava/lang/Runnable;" -> "Runnable[]").
      const dims = /^\[+/.exec(self.name)?.[0].length ?? 0;
      const comp = dims ? self.name.slice(dims) : self.name;
      const prim: Record<string, string> = { I: "int", J: "long", D: "double", F: "float", Z: "boolean", B: "byte", C: "char", S: "short" };
      const base = dims ? (prim[comp] ?? comp.replace(/^L(.*);$/, "$1")) : comp;
      r = base.slice(base.lastIndexOf("/") + 1).replace(/^.*\$/, "") + "[]".repeat(dims);
    }
    else if (key === "desiredAssertionStatus()Z") r = 0;
    else r = classRefMethod(self, key, args, vm);
  } else if (self instanceof JArray && key === "clone()Ljava/lang/Object;") {
    vm.alloc(self.length * 8);
    const d = self.data;
    r = new JArray(self.type, Array.isArray(d) ? [...d] : (d.slice() as typeof d));
  } else if (self instanceof JObject) {
    r = objectFallback(self, key, args, vm);
  }
  if (r !== NO) return r;
  // java.lang.Object methods for everything
  switch (key) {
    case "hashCode()I":
      return javaHash(self, vm);
    case "equals(Ljava/lang/Object;)Z":
      return javaEquals(self, args[0], vm) ? 1 : 0;
    case "toString()Ljava/lang/String;":
      return builtinToString(self, vm);
    case "getClass()Ljava/lang/Class;":
      if (self instanceof JObject) return new JClassRef(self.cls.name);
      if (typeof self === "string") return new JClassRef("java/lang/String");
      if (self instanceof JBox) return new JClassRef(self.cls);
      if (self instanceof HostRef) return new JClassRef(self.cls);
      if (self instanceof JArray) return new JClassRef(self.type);
      if (self instanceof JLambda) return new JClassRef(self.iface);
      if (self instanceof JList) return new JClassRef("java/util/ArrayList");
      if (self instanceof JMap) return new JClassRef(self.tree ? "java/util/TreeMap" : "java/util/HashMap");
      if (self instanceof JClassRef) return new JClassRef("java/lang/Class");
      if (jextra.isExtraObject(self)) return new JClassRef(jextra.extraClassName(self));
      if (mh.isMhObject(self)) return new JClassRef(mh.mhClassName(self)!);
      if (more.isMoreObject(self)) return new JClassRef(more.moreClassName(self)!);
      return new JClassRef("java/lang/Object");
  }
  return NO;
}

/** Java's own classes, primitives and arrays: reflection lists nothing on them (see invokeVirtual). */
const JDK_EMPTY_REFLECT = new Map<string, string>([
  ["getDeclaredFields", "[Ljava/lang/reflect/Field;"],
  ["getFields", "[Ljava/lang/reflect/Field;"],
  ["getDeclaredMethods", "[Ljava/lang/reflect/Method;"],
  ["getMethods", "[Ljava/lang/reflect/Method;"],
  ["getDeclaredConstructors", "[Ljava/lang/reflect/Constructor;"],
  ["getConstructors", "[Ljava/lang/reflect/Constructor;"],
  ["getRecordComponents", "[Ljava/lang/reflect/RecordComponent;"],
  ["getDeclaredClasses", "[Ljava/lang/Class;"],
  ["getClasses", "[Ljava/lang/Class;"],
  ["getDeclaredField", ""],
  ["getField", ""],
  ["getDeclaredMethod", ""],
  ["getMethod", ""],
  ["getDeclaredConstructor", ""],
  ["getConstructor", ""],
]);

/** Methods a mod class inherits from built-in classes: Object, Throwable, Enum. */
function objectFallback(o: JObject, key: string, a: unknown[], vm: VM): unknown {
  const name = o.cls.name;
  const ancestor = (c: string) => {
    for (let r: RClass | null = o.cls; r; r = r.superName ? vm.builtinClass(r.superName) : null) {
      if (r.name === c) return true;
      if (!r.cf) return builtinSubclassOf(r.name, c);
    }
    return false;
  };
  if (ancestor("java/lang/Throwable")) {
    switch (key) {
      case "getMessage()Ljava/lang/String;":
      case "getLocalizedMessage()Ljava/lang/String;":
        return o.fields.get("@message") ?? null;
      case "getCause()Ljava/lang/Throwable;":
        return o.fields.get("@cause") ?? null;
      case "toString()Ljava/lang/String;": {
        const msg = vm.callVirtual(o, "getLocalizedMessage", "()Ljava/lang/String;", []);
        return msg === null ? dotted(name) : `${dotted(name)}: ${msg as string}`;
      }
      case "printStackTrace()V":
        vm.log(vm.str(o));
        return undefined;
      case "printStackTrace(Ljava/io/PrintWriter;)V":
      case "printStackTrace(Ljava/io/PrintStream;)V":
        // The trace's first line (where it was thrown isn't kept here): to the writer, or the mod's log.
        if (a[0] === null || a[0] === undefined) vm.log(vm.str(o));
        else vm.callVirtual(a[0], "println", "(Ljava/lang/Object;)V", [o]);
        return undefined;
      case "addSuppressed(Ljava/lang/Throwable;)V":
      case "setStackTrace([Ljava/lang/StackTraceElement;)V":
        return undefined;
      case "getStackTrace()[Ljava/lang/StackTraceElement;":
        return threads.stackTrace(vm);
      case "fillInStackTrace()Ljava/lang/Throwable;":
        return o;
      case "getSuppressed()[Ljava/lang/Throwable;":
        return new JArray("[Ljava/lang/Throwable;", []);
      case "initCause(Ljava/lang/Throwable;)Ljava/lang/Throwable;":
        o.fields.set("@cause", a[0]);
        return o;
    }
  }
  if (ancestor("java/lang/Enum")) {
    switch (key) {
      case "name()Ljava/lang/String;":
      case "toString()Ljava/lang/String;":
        return o.fields.get("@name");
      case "ordinal()I":
        return o.fields.get("@ordinal");
      case "compareTo(Ljava/lang/Enum;)I":
      case "compareTo(Ljava/lang/Object;)I":
        return (o.fields.get("@ordinal") as number) - ((a[0] as JObject).fields.get("@ordinal") as number);
      case "getDeclaringClass()Ljava/lang/Class;":
        return new JClassRef(o.cls.superName === "java/lang/Enum" ? name : (o.cls.superName as string));
    }
  }
  switch (key) {
    case "hashCode()I":
      return vm.identityHash(o);
    case "equals(Ljava/lang/Object;)Z":
      return o === a[0] ? 1 : 0;
    case "toString()Ljava/lang/String;":
      return `${dotted(name)}@${(vm.identityHash(o) >>> 0).toString(16)}`;
  }
  return NO;
}

// ---------------------------------------------------------------------------------------------
// Constructors

/** `new BuiltinType(args)`: returns the object, or NO if this constructor isn't provided. */
export function construct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  {
    const r = more.moreConstruct(owner, desc, args, vm);
    if (r !== more.NOT_MORE) return r;
  }
  // SecureRandom: a Random (no secrets in mod code here; nextInt & co. as Random's).
  if (owner === "java/security/SecureRandom" && (desc === "()V" || desc === "([B)V")) return jutil.utilConstruct("java/util/Random", "()V", [], vm);
  if (owner === "java/util/concurrent/ScheduledThreadPoolExecutor" || owner === "java/util/concurrent/ThreadPoolExecutor" || owner === "java/util/concurrent/ForkJoinPool") return new jutil.JExecutor();
  if (owner === "java/lang/Thread" || owner === "java/lang/ThreadLocal" || owner === "java/lang/InheritableThreadLocal" || owner === "java/lang/ThreadGroup" || owner.startsWith("java/util/concurrent/locks/")) {
    const r = threads.threadConstruct(owner, desc, args, vm);
    if (r !== threads.NOT_THREAD) return r;
  }
  if (owner === "java/text/DecimalFormat" || owner === "java/text/DecimalFormatSymbols" || owner === "java/net/URI" || owner === "java/net/URL") {
    const r = jtext.textConstruct(owner, desc, args, vm);
    if (r !== jtext.NOT_TEXT) return r;
  }
  checkBlocked(owner, "<init>", vm);
  if (isFabricOwner(owner)) {
    const r = fabric.fabricConstruct(owner, desc, args, vm);
    if (r !== fabric.NOT_FABRIC) return r;
  }
  {
    const r = jextra.extraConstruct(owner, desc, args, vm);
    if (r !== jextra.NOT_EXTRA) return r;
  }
  if (owner.startsWith("java/io/") || owner === "java/util/Scanner") {
    const r = vfs.vfsConstruct(owner, desc, args, vm);
    if (r !== vfs.NOT_VFS) return r;
  }
  {
    const r = jutil.utilConstruct(owner, desc, args, vm);
    if (r !== jutil.NOT_UTIL) return r;
  }
  switch (`${owner}${desc}`) {
    case "java/lang/Object()V":
      vm.alloc(16);
      return new JObject(vm.builtinClass("java/lang/Object"));
    case "java/util/AbstractMap$SimpleEntry(Ljava/lang/Object;Ljava/lang/Object;)V":
    case "java/util/AbstractMap$SimpleImmutableEntry(Ljava/lang/Object;Ljava/lang/Object;)V":
      vm.alloc(24);
      return new JEntry(args[0], args[1]);
    case "java/util/AbstractMap$SimpleEntry(Ljava/util/Map$Entry;)V":
    case "java/util/AbstractMap$SimpleImmutableEntry(Ljava/util/Map$Entry;)V": {
      const e = args[0];
      return new JEntry(vm.callVirtual(e, "getKey", "()Ljava/lang/Object;", []), vm.callVirtual(e, "getValue", "()Ljava/lang/Object;", []));
    }
    case "java/lang/StringBuilder()V":
    case "java/lang/StringBuilder(I)V":
      vm.alloc(32);
      return new JStringBuilder();
    case "java/lang/StringBuilder(Ljava/lang/String;)V":
    case "java/lang/StringBuilder(Ljava/lang/CharSequence;)V": {
      const sb = new JStringBuilder();
      sb.s = vm.str(args[0]);
      return sb;
    }
    case "java/lang/StringBuffer()V":
    case "java/lang/StringBuffer(I)V":
    case "java/lang/StringBuffer(Ljava/lang/String;)V":
    case "java/lang/StringBuffer(Ljava/lang/CharSequence;)V": {
      const sb = new JStringBuilder();
      sb.buffer = true;
      if (desc.startsWith("(L")) sb.s = vm.str(args[0]);
      else vm.alloc(32);
      return sb;
    }
    case "java/util/Vector()V":
    case "java/util/Vector(I)V":
      vm.alloc(32);
      return new JList();
    case "java/util/Stack()V":
      vm.alloc(32);
      return Object.assign(new JList(), { stack: true });
    case "java/util/ArrayList()V":
    case "java/util/ArrayList(I)V":
      vm.alloc(32);
      return new JList();
    case "java/util/ArrayList(Ljava/util/Collection;)V":
      return new JList([...asList(args[0], vm)]);
    case "java/util/HashMap()V":
    case "java/util/HashMap(I)V":
    case "java/util/HashMap(IF)V":
    case "java/util/LinkedHashMap()V":
    case "java/util/LinkedHashMap(I)V":
    case "java/util/LinkedHashMap(IF)V":
    case "java/util/LinkedHashMap(IFZ)V":
    case "java/util/Hashtable()V":
    case "java/util/Hashtable(I)V":
    case "java/util/concurrent/ConcurrentHashMap(IF)V":
    case "java/util/concurrent/ConcurrentHashMap(IFI)V":
    case "java/util/IdentityHashMap(I)V":
    case "java/util/WeakHashMap(I)V":
      vm.alloc(48);
      return new JMap();
    case "java/lang/String()V":
      return "";
    case "java/lang/String(Ljava/lang/String;)V":
      return args[0];
    case "java/lang/String([C)V":
      return String.fromCharCode(...((args[0] as JArray).data as Uint16Array));
  }
  if (Object.hasOwn(BUILTIN_SUPER, owner) && builtinSubclassOf(owner, "java/lang/Throwable")) {
    vm.alloc(64);
    const o = new JObject(vm.builtinClass(owner));
    initSuper(owner, desc, o, args, vm);
    return o;
  }
  return NO;
}

/** super(...) call from a mod class into a built-in superclass constructor. Returns false if not provided. */
/** Library classes mod classes may extend as if from Object (no state the runtime needs): log4j message factories. */
const PLAIN_SUPERS = /^org\/apache\/logging\/log4j\/message\/(Abstract|Formatted|Parameterized|Simple|String(Formatter)?)MessageFactory\d*$/;

export function initSuper(owner: string, desc: string, self: JObject, args: unknown[], vm: VM): boolean {
  if (owner === "java/lang/Object" || owner === "java/lang/Record" || owner === "java/lang/Number") return desc === "()V";
  if (PLAIN_SUPERS.test(owner)) return true;
  if (jabstract.isAbstractBase(owner)) return desc === "()V";
  if (DELEGATE_BASES.has(owner)) {
    const d = construct(owner, desc, args, vm);
    if (d === NO || d === undefined) return false;
    self.fields.set("@delegate", d);
    return true;
  }
  if (owner === "java/lang/ThreadLocal" || owner === "java/lang/InheritableThreadLocal") return desc === "()V";
  // TimerTask (java.util.Timer in runtime/jmore.ts) and SimpleFileVisitor (Files.walkFileTree in vfs.ts):
  // empty bases; their default methods are answered in jmore.ts moreAnyVirtual.
  if (owner === "java/util/TimerTask" || owner === "java/nio/file/SimpleFileVisitor") return desc === "()V";
  // More empty JDK bases (their methods in runtime/jmore.ts): Observable, AbstractQueuedSynchronizer,
  // Spliterators.AbstractSpliterator (estimate, characteristics), ForkJoinWorkerThread, FilterWriter/Reader.
  if (owner === "java/util/Observable" || owner === "java/util/concurrent/locks/AbstractQueuedSynchronizer") return desc === "()V";
  if (owner === "java/util/Spliterators$AbstractSpliterator" || owner === "java/util/Spliterators$AbstractIntSpliterator") {
    self.fields.set("@est", args[0]);
    self.fields.set("@chars", args[1]);
    return desc === "(JI)V";
  }
  if (owner === "java/util/concurrent/ForkJoinWorkerThread") return true;
  if (owner === "java/io/FilterWriter" || owner === "java/io/FilterReader") {
    self.fields.set("@delegate", args[0]);
    return true;
  }
  // ClassValue: get(Class) computes once per class with the mod's computeValue (Entity Culling).
  if (owner === "java/lang/ClassValue") return desc === "()V";
  // Guava's AbstractInvocationHandler (Puzzles Lib, Architectury event factories): an empty base here;
  // proxy.ts gives its invoke() behaviour.
  if (owner === "com/google/common/reflect/AbstractInvocationHandler") return desc === "()V";
  // Guava's CacheLoader: the mod's load() is all a cache built here (jutil.ts JCache) calls.
  if (owner === "com/google/common/cache/CacheLoader") return desc === "()V";
  if (owner === "java/lang/Thread") {
    // A mod class extending Thread: its start() runs run() at once (see threads.ts).
    self.fields.set("@threadName", typeof args[args.length - 1] === "string" ? args[args.length - 1] : "Thread-0");
    return true;
  }
  if (owner === "java/lang/Enum" && desc === "(Ljava/lang/String;I)V") {
    self.fields.set("@name", args[0]);
    self.fields.set("@ordinal", args[1]);
    return true;
  }
  if (builtinSubclassOf(owner, "java/lang/Throwable")) {
    switch (desc) {
      case "()V":
        self.fields.set("@message", null);
        return true;
      case "(Ljava/lang/String;)V":
        self.fields.set("@message", args[0]);
        return true;
      case "(Ljava/lang/String;Ljava/lang/Throwable;)V":
        self.fields.set("@message", args[0]);
        self.fields.set("@cause", args[1]);
        return true;
      case "(Ljava/lang/Throwable;)V":
        self.fields.set("@cause", args[0]);
        self.fields.set("@message", args[0] === null ? null : vm.str(args[0]));
        return true;
    }
  }
  return false;
}

export function getStatic(owner: string, name: string, vm?: VM): unknown {
  {
    const r = more.moreGetStatic(owner, name);
    if (r !== more.NOT_MORE) return r;
  }
  {
    const r = jextra.extraGetStatic(owner, name);
    if (r !== jextra.NOT_EXTRA) return r;
  }
  {
    const r = jutil.utilGetStatic(owner, name);
    if (r !== jutil.NOT_UTIL) return r;
  }
  if (owner === "java/time/Duration" || owner === "java/time/Instant") {
    const r = jtext.textGetStatic(owner, name);
    if (r !== jtext.NOT_TEXT) return r;
  }
  if (owner === "java/math/RoundingMode") return name; // setRoundingMode reads the name
  if (owner === "java/util/concurrent/Future$State") return name; // CompletableFuture.state() answers the name
  if (owner.startsWith("java/nio/file/") || owner === "java/io/File") {
    const r = vfs.vfsGetStatic(owner, name);
    if (r !== vfs.NOT_VFS) return r;
  }
  if (vm && isFabricOwner(owner)) {
    const r = fabric.fabricGetStatic(owner, name, vm);
    if (r !== fabric.NOT_FABRIC) return r;
  }
  if (owner === "java/lang/System" && name === "out") return OUT;
  if (owner === "java/lang/System" && name === "err") return ERR;
  if (owner === "java/lang/Boolean" && name === "TRUE") return TRUE;
  if (owner === "java/lang/Boolean" && name === "FALSE") return FALSE;
  return NO;
}
const OUT = new JPrintStream("out");
const ERR = new JPrintStream("err");

export const NOT_BUILTIN = NO;

// ---------------------------------------------------------------------------------------------
// java.util.Optional

const EMPTY_OPT = new JOptional(null);

function optionalMethod(o: JOptional, key: string, a: unknown[], vm: VM): unknown {
  const has = o.v !== null && o.v !== undefined;
  switch (key) {
    case "isPresent()Z":
      return has ? 1 : 0;
    case "isEmpty()Z":
      return has ? 0 : 1;
    case "get()Ljava/lang/Object;":
    case "orElseThrow()Ljava/lang/Object;":
      if (!has) vm.throwJava("java/util/NoSuchElementException", "No value present");
      return o.v;
    case "orElse(Ljava/lang/Object;)Ljava/lang/Object;":
      return has ? o.v : a[0];
    case "orElseGet(Ljava/util/function/Supplier;)Ljava/lang/Object;":
      return has ? o.v : vm.callLambda(a[0], []);
    case "orElseThrow(Ljava/util/function/Supplier;)Ljava/lang/Object;": {
      if (has) return o.v;
      const t = vm.callLambda(a[0], []);
      throw new JavaThrow(t as JObject);
    }
    case "ifPresent(Ljava/util/function/Consumer;)V":
      if (has) vm.callLambda(a[0], [o.v]);
      return undefined;
    case "ifPresentOrElse(Ljava/util/function/Consumer;Ljava/lang/Runnable;)V":
      if (has) vm.callLambda(a[0], [o.v]);
      else vm.callLambda(a[1], []);
      return undefined;
    case "map(Ljava/util/function/Function;)Ljava/util/Optional;": {
      if (!has) return EMPTY_OPT;
      const r = vm.callLambda(a[0], [o.v]);
      return r === null || r === undefined ? EMPTY_OPT : new JOptional(r);
    }
    case "flatMap(Ljava/util/function/Function;)Ljava/util/Optional;":
      return has ? vm.callLambda(a[0], [o.v]) : EMPTY_OPT;
    case "filter(Ljava/util/function/Predicate;)Ljava/util/Optional;":
      return has && vm.callLambda(a[0], [o.v]) ? o : EMPTY_OPT;
    case "or(Ljava/util/function/Supplier;)Ljava/util/Optional;":
      return has ? o : vm.callLambda(a[0], []);
    case "stream()Ljava/util/stream/Stream;":
      return new jutil.JStream(has ? [o.v] : []);
    case "toString()Ljava/lang/String;":
      return has ? `Optional[${vm.str(o.v)}]` : "Optional.empty";
    case "equals(Ljava/lang/Object;)Z":
      return javaEquals(o, a[0], vm) ? 1 : 0;
    case "hashCode()I":
      return has ? javaHash(o.v, vm) : 0;
    case "toString()Ljava/lang/String;":
      return builtinToString(o, vm);
  }
  return NO;
}

// ---------------------------------------------------------------------------------------------
// Java regex -> JS RegExp (common subset)

const regexCache = new Map<string, RegExp>();
function javaRegex(src: string, flags: string, vm: VM, whole = false): RegExp {
  const key = `${flags}${whole ? "^" : ""}/${src}`;
  let re = regexCache.get(key);
  if (re) {
    re.lastIndex = 0;
    return re;
  }
  let js = src;
  let fl = `${flags}u`;
  // Inline flags at the start: (?i) (?s) (?m)
  const lead = /^\(\?([imsx]+)\)/.exec(js);
  if (lead) {
    js = js.slice(lead[0].length);
    for (const c of lead[1]) if (c !== "x" && !fl.includes(c)) fl += c;
  }
  // Possessive quantifiers and atomic groups have no JS form: treat as greedy / plain groups.
  js = js.replace(/([*+?}])\+/g, "$1").replace(/\(\?>/g, "(?:");
  // \p{Alpha}-style POSIX classes.
  const posix: Record<string, string> = { Alpha: "a-zA-Z", Digit: "0-9", Alnum: "a-zA-Z0-9", Upper: "A-Z", Lower: "a-z", Punct: "!-\\/:-@\\[-`{-~", Space: " \\t\\n\\x0B\\f\\r", XDigit: "0-9a-fA-F" };
  js = js.replace(/\\p\{(Alpha|Digit|Alnum|Upper|Lower|Punct|Space|XDigit)\}/g, (_, n: string) => `[${posix[n]}]`);
  if (whole) js = `^(?:${js})$`;
  try {
    re = new RegExp(js, fl);
  } catch {
    try {
      re = new RegExp(js, fl.replace("u", ""));
    } catch (e) {
      vm.throwJava("java/lang/IllegalArgumentException", `bad regex ${src}: ${(e as Error).message}`);
    }
  }
  if (regexCache.size > 256) regexCache.clear();
  regexCache.set(key, re);
  return re;
}
/** Java replacement strings use $1 and \$ like JS, except "\x" escapes. */
function javaReplacement(r: string): string {
  return r.replace(/\\(.)|\$\{(\w+)\}/g, (_m, c: string | undefined, name: string | undefined) => (name !== undefined ? `$<${name}>` : c === "$" ? "$$" : c!));
}
function javaSplit(s: string, regex: string, limit: number, vm: VM): string[] {
  if (s === "") return [""];
  // Fast path: one literal char that isn't a regex metachar (Java does the same).
  const literal = regex.length === 1 && !".$|()[{^?*+\\".includes(regex) ? regex : regex.length === 2 && regex[0] === "\\" && !/[0-9a-zA-Z]/.test(regex[1]) ? regex[1] : null;
  const out: string[] = [];
  const re = literal === null ? javaRegex(regex, "g", vm) : null;
  let pos = 0;
  const find = (from: number): [number, number] | null => {
    if (literal !== null) {
      const i = s.indexOf(literal, from);
      return i < 0 ? null : [i, i + 1];
    }
    re!.lastIndex = from;
    const m = re!.exec(s);
    if (!m) return null;
    if (m[0].length === 0) {
      if (m.index >= s.length) return null;
      return [m.index, m.index];
    }
    return [m.index, m.index + m[0].length];
  };
  let from = 0;
  while (limit <= 0 || out.length < limit - 1) {
    const hit = find(from);
    if (!hit) break;
    let [a, b] = hit;
    if (a === b) {
      // zero-width match: split between chars, never at 0
      if (a === 0) {
        from = 1;
        const h2 = find(1);
        if (!h2) break;
        [a, b] = h2;
        if (a === b && a >= s.length) break;
      }
      if (a === b) {
        out.push(s.slice(pos, a));
        pos = a;
        from = a + 1;
        if (from > s.length) break;
        continue;
      }
    }
    if (a === 0 && b > 0 && pos === 0 && out.length === 0) {
      // Java 8+: a leading empty string from a positive-width match at 0 is kept
      out.push("");
    } else out.push(s.slice(pos, a));
    pos = b;
    from = b > a ? b : b + 1;
  }
  out.push(s.slice(pos));
  if (limit === 0) while (out.length > 1 && out[out.length - 1] === "") out.pop();
  if (limit === 0 && out.length === 1 && out[0] === "" && s !== "") return [""];
  return out;
}

// ---------------------------------------------------------------------------------------------
// java.lang.Class basics (no reflection on members: that stays blocked)

const PRIMS = new Set(["int", "long", "short", "byte", "char", "boolean", "float", "double", "void"]);
const JDK_INTERFACES = new Set(["java/lang/Runnable", "java/lang/Comparable", "java/lang/Iterable", "java/lang/CharSequence", "java/lang/AutoCloseable", "java/lang/Appendable", "java/lang/Cloneable", "java/io/Closeable", "java/io/Serializable", "java/util/Collection", "java/util/List", "java/util/Set", "java/util/Map", "java/util/Map$Entry", "java/util/Queue", "java/util/Deque", "java/util/Iterator", "java/util/ListIterator", "java/util/Comparator", "java/util/SortedMap", "java/util/SortedSet", "java/util/NavigableMap", "java/util/NavigableSet", "java/util/RandomAccess"]);
const isJdkInterface = (n: string) => JDK_INTERFACES.has(n) || n.startsWith("java/util/function/");
function classRefMethod(c: JClassRef, key: string, a: unknown[], vm: VM): unknown {
  const info = () => vm.classInfo?.(c.name) ?? null;
  switch (key) {
    case "getCanonicalName()Ljava/lang/String;":
    case "getTypeName()Ljava/lang/String;":
      return c.name.startsWith("[") ? `${dotted(c.name.replace(/^\[+L?|;$/g, ""))}${"[]".repeat(c.name.match(/^\[+/)![0].length)}` : dotted(c.name).replace(key.startsWith("getCanonical") ? /\$/g : /(?!)/, ".");
    case "isArray()Z":
      return c.name.startsWith("[") ? 1 : 0;
    case "isPrimitive()Z":
      return PRIMS.has(c.name) ? 1 : 0;
    case "isInterface()Z":
      return info()?.isInterface || isJdkInterface(c.name) ? 1 : 0;
    case "isEnum()Z":
      return info()?.isEnum ? 1 : 0;
    case "isRecord()Z":
      return info()?.superName === "java/lang/Record" ? 1 : 0;
    // Nesting from the binary name (javac's naming): Outer$1 anonymous, Outer$1Local local, Outer$Inner member.
    case "isAnonymousClass()Z":
      return /\$\d+$/.test(c.name) ? 1 : 0;
    case "isLocalClass()Z":
      return /\$\d+[A-Za-z_]/.test(c.name) ? 1 : 0;
    case "isMemberClass()Z":
      return /\$[A-Za-z_][^$]*$/.test(c.name) && !c.name.startsWith("[") ? 1 : 0;
    case "isHidden()Z":
    case "isSealed()Z":
      return 0;
    // Modifiers from what's known of the class: public; interface + abstract; enum + final; nested member
    // classes as static (config classes' usual shape; Gson's Excluder skips non-static inner classes).
    // Primitives and arrays: public final abstract. (Euphoria Patcher's shaded Gson, run 49045084209.)
    case "getModifiers()I": {
      if (c.name.startsWith("[") || PRIMS.has(c.name)) return 0x1 | 0x10 | 0x400;
      const i = info();
      const iface = i?.isInterface || isJdkInterface(c.name);
      let m = 0x1;
      if (iface) m |= 0x200 | 0x400;
      if (i?.isEnum) m |= 0x10 | 0x4000;
      if (/\$[A-Za-z_][^$]*$/.test(c.name) && !/\$\d/.test(c.name)) m |= 0x8;
      return m;
    }
    // From the binary name: java/util/Map$Entry is enclosed by java/util/Map.
    case "getEnclosingClass()Ljava/lang/Class;":
    case "getDeclaringClass()Ljava/lang/Class;": {
      if (c.name.startsWith("[") || !c.name.includes("$")) return null;
      if (key.startsWith("getDeclaring") && /\$\d/.test(c.name)) return null;
      return new JClassRef(c.name.slice(0, c.name.lastIndexOf("$")).replace(/\$\d+$/, ""));
    }
    // Generic signatures aren't kept: no type variables (code that reads them sees a raw class).
    case "getTypeParameters()[Ljava/lang/reflect/TypeVariable;":
      return new JArray("[Ljava/lang/reflect/TypeVariable;", []);
    case "getEnumConstants()[Ljava/lang/Object;": {
      const i = info();
      if (!i) {
        const g = vm.gameEnumConstants?.(c.name);
        if (g) {
          vm.noteGameEnum?.(c.name);
          return new JArray(`[L${c.name};`, g);
        }
        vm.log(`getEnumConstants: ${dotted(c.name)} is not a mod enum (null)`);
      }
      const v = i?.values;
      if (!v && i) vm.log(`getEnumConstants: ${dotted(c.name)} is not an enum here (super ${i.superName ?? "none"}): null`);
      return v ? new JArray(`[L${c.name};`, [...v]) : null;
    }
    case "isInstance(Ljava/lang/Object;)Z":
      return vm.isInstance?.(a[0], c.name) ? 1 : 0;
    case "cast(Ljava/lang/Object;)Ljava/lang/Object;":
      if (a[0] !== null && !vm.isInstance?.(a[0], c.name)) vm.throwJava("java/lang/ClassCastException", `Cannot cast to ${dotted(c.name)}`);
      return a[0];
    case "isAssignableFrom(Ljava/lang/Class;)Z": {
      const o = a[0] as JClassRef;
      if (o.name === c.name || c.name === "java/lang/Object") return 1;
      const seen = new Set<string>();
      const q = [o.name];
      while (q.length) {
        const n = q.shift()!;
        if (n === c.name) return 1;
        if (seen.has(n)) continue;
        seen.add(n);
        const i = vm.classInfo?.(n);
        if (i) q.push(...i.interfaces, ...(i.superName ? [i.superName] : []));
        else if (builtinSubclassOf(n, c.name) || BOX_SUPERS[n]?.includes(c.name) || (KIND_TYPES.string[0] === n && KIND_TYPES.string.includes(c.name))) return 1;
      }
      return 0;
    }
    case "asSubclass(Ljava/lang/Class;)Ljava/lang/Class;": {
      // The same class, typed as a subclass of the argument (a ClassCastException when it isn't one).
      const of = a[0] as JClassRef;
      if (classRefMethod(of, "isAssignableFrom(Ljava/lang/Class;)Z", [c], vm) !== 1) vm.throwJava("java/lang/ClassCastException", `${dotted(c.name)} is not a subclass of ${dotted(of.name)}`);
      return c;
    }
    case "getComponentType()Ljava/lang/Class;":
      return c.name.startsWith("[") ? new JClassRef(c.name.slice(1).replace(/^L(.*);$/, "$1")) : null;
    case "getSuperclass()Ljava/lang/Class;": {
      const sn = info()?.superName ?? BUILTIN_SUPER[c.name] ?? null;
      return sn ? new JClassRef(sn) : null;
    }
    case "getPackageName()Ljava/lang/String;":
      return dotted(c.name.slice(0, Math.max(0, c.name.lastIndexOf("/"))));
    case "getPackage()Ljava/lang/Package;":
      return PRIMS.has(c.name) || c.name.startsWith("[") ? null : new jutil.JPackage(dotted(c.name.slice(0, Math.max(0, c.name.lastIndexOf("/")))));
    case "hashCode()I":
      return stringHash(c.name);
    case "equals(Ljava/lang/Object;)Z":
      return a[0] instanceof JClassRef && a[0].name === c.name ? 1 : 0;
    case "toString()Ljava/lang/String;":
      return PRIMS.has(c.name) ? c.name : `${info()?.isInterface || isJdkInterface(c.name) ? "interface" : "class"} ${dotted(c.name)}`;
  }
  return NO;
}

jtext.setBox(box);

/**
 * StringRepresentable.fromEnum(() -> values()) for a MOD enum: the game's version casts the values to
 * its own enum type and threw ClassCastException (run 48689518846: Fzzy Config, Forge Config API Port,
 * MaLiLib, Tom's Storage, in their enums' static init). Made here from game parts instead: a Codec by
 * serialized name (DFU's Codec.stringResolver, else Codec.STRING.xmap). Game enums: the game's own.
 */
function modEnumCodec(supplier: unknown, vm: VM): unknown {
  const values = jutil.call(vm, supplier, "Supplier", []);
  if (!(values instanceof JArray)) return NO;
  const items = Array.from(values.data as ArrayLike<unknown>);
  if (!items.length || !items.every((x) => x instanceof JObject && !x.host)) return NO;
  const nameOf = (e: unknown) => vm.callVirtual(e, "getSerializedName", "()Ljava/lang/String;", []);
  const enc = new jutil.JNativeFn("java/util/function/Function", ([e]) => nameOf(e));
  const dec = new jutil.JNativeFn("java/util/function/Function", ([n]) => items.find((e) => nameOf(e) === n) ?? null);
  const C = "com/mojang/serialization/Codec";
  try {
    if (vm.invokeStaticGame) return vm.invokeStaticGame(C, "stringResolver", `(Ljava/util/function/Function;Ljava/util/function/Function;)L${C};`, [enc, dec]);
  } catch (e) {
    if (!(e instanceof HostError) || e.code !== "UNSUPPORTED") throw e;
  }
  const str = vm.getGameField?.(C, "STRING", "Lcom/mojang/serialization/PrimitiveCodec;", null);
  if (!str || !vm.invokeVirtual) throw new HostError("UNSUPPORTED", "StringRepresentable.fromEnum for a mod enum: no Codec.stringResolver or Codec.STRING in this build", "net/minecraft/util/StringRepresentable.fromEnum");
  return vm.invokeVirtual(C, "xmap", `(Ljava/util/function/Function;Ljava/util/function/Function;)L${C};`, str, [dec, enc]);
}
