/**
 * More of java.util / java.lang for mod code: streams and collectors, sets, deques, Collections /
 * Objects / Arrays helpers, Comparator factories, Character and number helpers, String.format,
 * regex Pattern/Matcher, UUID, charsets. Chosen from what real 26.2 mods call (tools/mod-refs.ts
 * lists the java library calls the runtime lacks, by number of mods).
 *
 * Streams are eager (each step makes a list): fine for mod-sized data, no infinite streams.
 * Set iteration is insertion order (TreeSet: sorted), like HashMap here.
 *
 * Clean-room: written from the Java SE API documentation (names, descriptors, behaviour).
 */
import * as more from "./jmore.ts";
import { HostError, HostRef, JArray, JBox, JClassRef, JLambda, JObject, JOptional } from "./values.ts";
import { JEntry, JIterator, JList, JMap, box, javaEquals, javaHash, mapEntries, mapView, stringHash, type VM } from "./classlib.ts";
import { JInStream, JOutStream, JReader, JWriter } from "./vfs.ts";
import { JThread, blockForever } from "./threads.ts";

export const NOT_UTIL = Symbol("not util");

// ---------------------------------------------------------------------------------------------
// Objects

/** A function made by the class library (Comparator.comparing, Function.identity, ...). */
export class JNativeFn {
  constructor(
    readonly iface: string,
    readonly f: (args: unknown[]) => unknown,
  ) {}
}
export class JSet {
  readonly m = new Map<unknown, unknown>();
  constructor(
    readonly kind: "hash" | "linked" | "tree",
    readonly cmp: unknown = null,
    readonly immutable = false,
  ) {}
}
/** One pipeline stage: gets an element, passes what it produces to `next`; false stops the whole stream. */
type Stage = (x: unknown, next: (y: unknown) => boolean) => boolean;
/**
 * A java.util.stream pipeline. Like Java's, it is lazy: intermediate operations are stages that run
 * element by element when a terminal operation pulls (so side effects interleave as in Java), and
 * short-circuiting operations (findFirst, anyMatch, limit, takeWhile...) stop pulling early.
 */
export class JStream {
  private cache: unknown[] | null;
  constructor(
    readonly src: unknown[],
    /** null: objects; "I"/"J"/"D": IntStream/LongStream/DoubleStream (primitive values). */
    readonly prim: "I" | "J" | "D" | null = null,
    /** Stage factories (fresh state per run: limit/skip counters). */
    readonly stages: (() => Stage)[] = [],
  ) {
    this.cache = stages.length ? null : src;
  }
  /** All elements (runs the pipeline once). */
  get items(): unknown[] {
    if (!this.cache) {
      const out: unknown[] = [];
      this.each((y) => (out.push(y), true));
      this.cache = out;
    }
    return this.cache;
  }
  /** Runs the pipeline; the sink returns false to stop early. */
  each(sink: (y: unknown) => boolean): void {
    if (this.cache) {
      for (const y of this.cache) if (!sink(y)) return;
      return;
    }
    let next = sink;
    for (let i = this.stages.length - 1; i >= 0; i--) {
      const stage = this.stages[i](),
        n = next;
      next = (x) => stage(x, n);
    }
    for (const x of this.src) if (!next(x)) return;
  }
  then(stage: () => Stage, prim: JStream["prim"] = this.prim): JStream {
    return new JStream(this.src, prim, [...this.stages, stage]);
  }
}
/** java.util.ServiceLoader over META-INF/services files of the loaded mods (providers are mod classes). */
export class JServiceLoader {
  constructor(readonly service: string) {}
}
export class JServiceProvider {
  constructor(
    readonly cls: string,
    readonly get: () => unknown,
  ) {}
}
export class JCollector {
  constructor(
    readonly kind: string,
    readonly args: unknown[],
  ) {}
}
export class JOptionalPrim {
  constructor(
    readonly prim: "I" | "J" | "D",
    readonly v: number | bigint | null,
  ) {}
}
/** java.util.Random with Java's exact generator (seeded sequences match the JVM's). */
export class JRandom {
  seed: bigint;
  gauss: number | null = null;
  constructor(seed: bigint) {
    this.seed = (seed ^ 0x5deece66dn) & MASK48;
  }
}
const MASK48 = (1n << 48n) - 1n;
function rnext(r: JRandom, bits: number): number {
  r.seed = (r.seed * 0x5deece66dn + 0xbn) & MASK48;
  return Number(BigInt.asIntN(32, r.seed >> BigInt(48 - bits)));
}
function randomSeed(): bigint {
  const b = new Uint32Array(2);
  crypto.getRandomValues(b);
  return (BigInt(b[0]) << 32n) | BigInt(b[1]);
}
function rNextInt(r: JRandom, bound: number, vm: VM): number {
  if (bound <= 0) vm.throwJava("java/lang/IllegalArgumentException", "bound must be positive");
  let x = rnext(r, 31);
  const m = bound - 1;
  if ((bound & m) === 0) return Number((BigInt(bound) * BigInt(x)) >> 31n);
  for (let u = x; ((u - (x = u % bound) + m) | 0) < 0; u = rnext(r, 31));
  return x;
}
function randomMethod(r: JRandom, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (name + desc) {
    case "nextInt()I":
      return rnext(r, 32);
    case "nextInt(I)I":
      return rNextInt(r, a[0] as number, vm);
    case "nextInt(II)I": {
      const lo = a[0] as number, hi = a[1] as number;
      if (lo >= hi) vm.throwJava("java/lang/IllegalArgumentException", "bound must be greater than origin");
      const n = hi - lo;
      return n > 0 ? lo + rNextInt(r, n, vm) : lo + (rnext(r, 32) >>> 0) % (hi - lo);
    }
    case "nextLong()J":
      return BigInt.asIntN(64, (BigInt(rnext(r, 32)) << 32n) + BigInt(rnext(r, 32)));
    case "nextBoolean()Z":
      return rnext(r, 1) !== 0 ? 1 : 0;
    case "nextFloat()F":
      return Math.fround(rnext(r, 24) / (1 << 24));
    case "nextFloat(F)F":
      return Math.fround((rnext(r, 24) / (1 << 24)) * (a[0] as number));
    case "nextFloat(FF)F":
      return Math.fround((a[0] as number) + (rnext(r, 24) / (1 << 24)) * ((a[1] as number) - (a[0] as number)));
    case "nextDouble()D":
      return (rnext(r, 26) * 2 ** 27 + rnext(r, 27)) * 2 ** -53;
    case "nextDouble(D)D":
      return (rnext(r, 26) * 2 ** 27 + rnext(r, 27)) * 2 ** -53 * (a[0] as number);
    case "nextDouble(DD)D":
      return (a[0] as number) + (rnext(r, 26) * 2 ** 27 + rnext(r, 27)) * 2 ** -53 * ((a[1] as number) - (a[0] as number));
    case "nextGaussian()D": {
      if (r.gauss !== null) {
        const g = r.gauss;
        r.gauss = null;
        return g;
      }
      let v1: number, v2: number, s: number;
      do {
        v1 = 2 * ((rnext(r, 26) * 2 ** 27 + rnext(r, 27)) * 2 ** -53) - 1;
        v2 = 2 * ((rnext(r, 26) * 2 ** 27 + rnext(r, 27)) * 2 ** -53) - 1;
        s = v1 * v1 + v2 * v2;
      } while (s >= 1 || s === 0);
      const mul = Math.sqrt((-2 * Math.log(s)) / s);
      r.gauss = v2 * mul;
      return v1 * mul;
    }
    case "setSeed(J)V":
      r.seed = (BigInt(a[0] as bigint) ^ 0x5deece66dn) & MASK48;
      r.gauss = null;
      return undefined;
    case "nextBytes([B)V": {
      const d = (a[0] as JArray).data as Int8Array;
      for (let i = 0; i < d.length; ) for (let rnd = rnext(r, 32), n = Math.min(d.length - i, 4); n-- > 0; rnd >>= 8) d[i++] = rnd;
      return undefined;
    }
    case "hashCode()I":
      return vm.identityHash(r);
  }
  return NOT_UTIL;
}

export class JListIter {
  last = -1;
  constructor(
    readonly l: JList,
    public i: number,
  ) {}
}
export class JPattern {
  constructor(
    readonly src: string,
    readonly re: RegExp,
  ) {}
}
export class JMatcher {
  m: RegExpExecArray | null = null;
  pos = 0;
  /** region(start, end): find() looks only there (end null: the whole input). */
  rs = 0;
  re: number | null = null;
  constructor(
    readonly p: JPattern,
    public s: string,
  ) {}
}
export class JUuid {
  constructor(
    readonly hi: bigint,
    readonly lo: bigint,
  ) {}
}
export class JCharset {
  constructor(readonly name: string) {}
}
export class JBigInt {
  constructor(readonly v: bigint) {}
}
/** Path.getFileSystem().newWatchService(): nothing changes mod files behind their back here. */
export class JWatch {
  constructor(readonly kind: "fs" | "service" | "key") {}
}
export class JLocale {
  constructor(readonly tag: string) {}
}
/** Executors: tasks run at once on the game thread (no real threads in mod code). */
export class JExecutor {
  shut = false;
}
/** A finished CompletableFuture / Future: a value or an exception. */
export class JFuture {
  constructor(
    public value: unknown,
    public error: unknown = null,
  ) {}
}
/** AtomicInteger / AtomicLong / AtomicBoolean / AtomicReference (one thread: a plain cell). */
export class JAtomic {
  constructor(
    readonly kind: "I" | "J" | "Z" | "L",
    public v: unknown,
  ) {}
}
/**
 * Atomic{Reference,Integer,Long}FieldUpdater (Kotlin coroutines, lock-free code): reads and writes a
 * field of the mod's own objects by name. Only the mod's own classes: a game or JDK class is refused,
 * so this is no way into game or JDK internals.
 */
export class JFieldUpdater {
  constructor(
    readonly kind: "I" | "J" | "L",
    readonly key: string,
  ) {}
}
/** MixinExtras' LocalRef / Local<Type>Ref handed to a handler: get() reads the local; set() is recorded only. */
export class JLocalRef {
  constructor(
    public v: unknown,
    readonly onSet: () => void,
  ) {}
}
/** commons-lang Pair / ImmutablePair. */
export class JPair {
  constructor(
    readonly l: unknown,
    readonly r: unknown,
  ) {}
}
/** Guava's ThreadFactoryBuilder (Cicada): settings, then build() makes a ThreadFactory. */
export class JThreadFactoryBuilder {
  nameFormat: string | null = null;
  daemon = false;
  base: unknown = null;
}
const TFB = "com/google/common/util/concurrent/ThreadFactoryBuilder";

/** commons-lang MutableObject. */
export class JMutable {
  constructor(public v: unknown) {}
}
/** slf4j / log4j / Mojang LogUtils logger: lines go to the mod's log (strikes don't apply). */
export class JLogger {
  constructor(
    readonly name: string,
    readonly api: "slf4j" | "log4j",
  ) {}
}

/**
 * An slf4j/log4j Marker (MarkerFactory.getMarker): loggers here drop markers, so a name and children
 * are all it holds. Forge Config API Port's ConfigTracker makes one in its static initializer (Puzzles
 * Lib mods: Cut Through, Easy Anvils, Easy Magic, Visual Workbench, run 49045084209).
 */
export class JMarker {
  readonly refs: JMarker[] = [];
  constructor(
    readonly name: string,
    readonly api: "slf4j" | "log4j",
  ) {}
}
const MARKERS = new Map<string, JMarker>();
const markerOf = (name: string, api: "slf4j" | "log4j") => MARKERS.get(`${api}:${name}`) ?? MARKERS.set(`${api}:${name}`, new JMarker(name, api)).get(`${api}:${name}`)!;

/** java.util.logging.Logger (SnakeYAML and other bundled libraries): lines go to the mod's log. */
export class JJulLogger {
  level: JJulLevel | null = null;
  constructor(readonly name: string) {}
}
export class JJulLevel {
  constructor(
    readonly name: string,
    readonly value: number,
  ) {}
}
const JUL_LEVELS: Record<string, JJulLevel> = Object.fromEntries(
  ([["OFF", 2147483647], ["SEVERE", 1000], ["WARNING", 900], ["INFO", 800], ["CONFIG", 700], ["FINE", 500], ["FINER", 400], ["FINEST", 300], ["ALL", -2147483648]] as const).map(([n, v]) => [n, new JJulLevel(n, v)]),
);
/** Charset.newDecoder/newEncoder: configuration chains work; decoding through buffers isn't here. */
export class JCharsetCoder {
  constructor(
    readonly charset: string,
    readonly kind: "decoder" | "encoder",
  ) {}
}
/** A constant of a small JDK class that only names something (CodingErrorAction.REPORT). */
const LOG4J_INT: Record<string, number> = { OFF: 0, FATAL: 100, ERROR: 200, WARN: 300, INFO: 400, DEBUG: 500, TRACE: 600, ALL: 2147483647 };
const SYS_SEVERITY: Record<string, number> = { ALL: -2147483648, TRACE: 400, DEBUG: 500, INFO: 800, WARNING: 900, ERROR: 1000, OFF: 2147483647 };
export class JNamedConst {
  constructor(
    readonly owner: string,
    readonly name: string,
  ) {}
}
const CODING_ACTIONS: Record<string, JNamedConst> = Object.fromEntries(["IGNORE", "REPLACE", "REPORT"].map((n) => [n, new JNamedConst("java/nio/charset/CodingErrorAction", n)]));
/** Class.getPackage(): a name only (no manifest versions). */
export class JPackage {
  constructor(readonly name: string) {}
}

/** java.time.LocalDateTime / LocalDate from the browser clock (local time): REI checks the date at init. */
export class JDateTime {
  constructor(
    readonly kind: "java/time/LocalDateTime" | "java/time/LocalDate" | "java/time/LocalTime" | "java/time/ZonedDateTime",
    readonly d: Date,
  ) {}
}
const dpad = (n: number, w = 2) => String(n).padStart(w, "0");
function dateFormat(dt: JDateTime, pattern: string): string {
  const d = dt.d;
  const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
  return pattern.replace(/'([^']*)'|y{2,4}|u{2,4}|M{1,4}|d{1,2}|H{1,2}|h{1,2}|m{1,2}|s{1,2}|S{1,3}|a/g, (t, lit) => {
    if (lit !== undefined) return lit;
    switch (t[0]) {
      case "y":
      case "u":
        return t.length === 2 ? dpad(d.getFullYear() % 100) : String(d.getFullYear());
      case "M":
        return t.length >= 4 ? MONTHS[d.getMonth()] : t.length === 3 ? MONTHS[d.getMonth()].slice(0, 3) : t.length === 2 ? dpad(d.getMonth() + 1) : String(d.getMonth() + 1);
      case "d":
        return t.length === 2 ? dpad(d.getDate()) : String(d.getDate());
      case "H":
        return t.length === 2 ? dpad(d.getHours()) : String(d.getHours());
      case "h":
        return t.length === 2 ? dpad(d.getHours() % 12 || 12) : String(d.getHours() % 12 || 12);
      case "m":
        return t.length === 2 ? dpad(d.getMinutes()) : String(d.getMinutes());
      case "s":
        return t.length === 2 ? dpad(d.getSeconds()) : String(d.getSeconds());
      case "S":
        return dpad(d.getMilliseconds(), 3).slice(0, t.length);
      case "a":
        return d.getHours() < 12 ? "AM" : "PM";
    }
    return t;
  });
}
/** Java's LocalTime.toString: HH:mm, then :ss and .SSS only when not zero. */
function isoTime(d: Date): string {
  let t = `${dpad(d.getHours())}:${dpad(d.getMinutes())}`;
  if (d.getSeconds() || d.getMilliseconds()) t += `:${dpad(d.getSeconds())}`;
  if (d.getMilliseconds()) t += `.${dpad(d.getMilliseconds(), 3)}`;
  return t;
}
const ISO_PATTERNS: Record<string, string> = { ISO_LOCAL_DATE: "yyyy-MM-dd", ISO_DATE: "yyyy-MM-dd", ISO_LOCAL_TIME: "HH:mm:ss", ISO_LOCAL_DATE_TIME: "yyyy-MM-dd'T'HH:mm:ss", ISO_DATE_TIME: "yyyy-MM-dd'T'HH:mm:ss", BASIC_ISO_DATE: "yyyyMMdd" };
function dateTimeMethod(dt: JDateTime, name: string, args: unknown[], vm: VM): unknown {
  const d = dt.d;
  switch (name) {
    case "getYear":
      return d.getFullYear();
    case "getMonthValue":
      return d.getMonth() + 1;
    case "getDayOfMonth":
      return d.getDate();
    case "getDayOfYear":
      return Math.floor((Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) - Date.UTC(d.getFullYear(), 0, 1)) / 86400000) + 1;
    case "getHour":
      return d.getHours();
    case "getMinute":
      return d.getMinutes();
    case "getSecond":
      return d.getSeconds();
    case "getNano":
      return d.getMilliseconds() * 1_000_000;
    case "toLocalDate":
      return new JDateTime("java/time/LocalDate", new Date(d.getFullYear(), d.getMonth(), d.getDate()));
    case "format": {
      const f = args[0];
      if (!(f instanceof JNamedConst) || f.owner !== "java/time/format/DateTimeFormatter") return NOT_UTIL;
      return dateFormat(dt, ISO_PATTERNS[f.name] ?? f.name);
    }
    case "isBefore":
      return args[0] instanceof JDateTime && d.getTime() < args[0].d.getTime() ? 1 : 0;
    case "isAfter":
      return args[0] instanceof JDateTime && d.getTime() > args[0].d.getTime() ? 1 : 0;
    case "equals":
      return args[0] instanceof JDateTime && args[0].kind === dt.kind && d.getTime() === args[0].d.getTime() ? 1 : 0;
    case "hashCode":
      return d.getTime() | 0;
    case "compareTo":
      return args[0] instanceof JDateTime ? Math.sign(d.getTime() - args[0].d.getTime()) : vm.throwJava("java/lang/ClassCastException", null);
    case "toString":
      if (dt.kind === "java/time/LocalDate") return dateFormat(dt, "yyyy-MM-dd");
      if (dt.kind === "java/time/LocalTime") return isoTime(d);
      return `${dateFormat(dt, "yyyy-MM-dd")}T${isoTime(d)}${dt.kind === "java/time/ZonedDateTime" ? "Z[UTC]" : ""}`;
  }
  return NOT_UTIL;
}

/** Guava CacheBuilder / Cache / LoadingCache (Kiwi, Skin Layers 3D): a map; sizes and expiry are accepted, not enforced. */
export class JCacheBuilder {}
export class JCache {
  readonly m = new JMap();
  constructor(readonly loader: unknown) {}
}
const UTIL_CLASSES = [JCacheBuilder, JCache, JDateTime, JLocalRef, JFieldUpdater, JThreadFactoryBuilder, JServiceLoader, JServiceProvider, JRandom, JNativeFn, JSet, JStream, JCollector, JOptionalPrim, JListIter, JPattern, JMatcher, JUuid, JCharset, JLocale, JLogger, JBigInt, JWatch, JPair, JMutable, JExecutor, JFuture, JAtomic, JJulLogger, JJulLevel, JPackage, JCharsetCoder, JNamedConst, JMarker];
export const isUtilObject = (v: unknown): boolean => UTIL_CLASSES.some((c) => v instanceof c);

const COLL = ["java/util/Collection", "java/lang/Iterable", "java/util/SequencedCollection"];
export function utilInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JCacheBuilder) return cls === "com/google/common/cache/CacheBuilder";
  if (v instanceof JCache) return cls === "com/google/common/cache/Cache" || (v.loader !== null && (cls === "com/google/common/cache/LoadingCache" || cls === "com/google/common/base/Function"));
  if (v instanceof JDateTime) return cls === v.kind || cls === "java/lang/Comparable" || cls === "java/time/chrono/ChronoZonedDateTime" && v.kind === "java/time/ZonedDateTime" || cls === "java/time/temporal/TemporalAccessor" || cls === "java/time/temporal/Temporal" || cls === "java/time/chrono/ChronoLocalDateTime" || cls === "java/time/chrono/ChronoLocalDate";
  if (v instanceof JServiceLoader) return cls === "java/util/ServiceLoader" || cls === "java/lang/Iterable";
  if (v instanceof JServiceProvider) return cls === "java/util/ServiceLoader$Provider" || cls === "java/util/function/Supplier";
  if (v instanceof JNativeFn) return cls === v.iface || (v.iface === "java/text/Collator" && cls === "java/util/Comparator");
  if (v instanceof JLocalRef) return /^com\/llamalad7\/mixinextras\/sugar\/ref\/Local\w*Ref$/.test(cls);
  if (v instanceof JFieldUpdater) return cls === `java/util/concurrent/atomic/Atomic${{ I: "Integer", J: "Long", L: "Reference" }[v.kind]}FieldUpdater`;
  if (v instanceof JSet && v.immutable && (cls === "com/google/common/collect/ImmutableSet" || cls === "com/google/common/collect/ImmutableCollection")) return true;
  if (v instanceof JSet) return [...COLL, "java/util/Set", "java/util/AbstractSet", v.kind === "tree" ? "java/util/TreeSet" : v.kind === "linked" ? "java/util/LinkedHashSet" : "java/util/HashSet", ...(v.kind === "linked" ? ["java/util/concurrent/CopyOnWriteArraySet"] : v.kind === "tree" ? ["java/util/concurrent/ConcurrentSkipListSet"] : []), ...(v.kind === "hash" ? ["java/util/concurrent/ConcurrentHashMap$KeySetView"] : []), ...(v.kind === "tree" ? ["java/util/SortedSet", "java/util/NavigableSet"] : []), ...(v.kind === "linked" ? ["java/util/HashSet", "java/util/SequencedSet"] : [])].includes(cls);
  if (v instanceof JStream) return cls === (v.prim === "I" ? "java/util/stream/IntStream" : v.prim === "J" ? "java/util/stream/LongStream" : v.prim === "D" ? "java/util/stream/DoubleStream" : "java/util/stream/Stream") || cls === "java/util/stream/BaseStream" || cls === "java/lang/AutoCloseable";
  if (v instanceof JCollector) return cls === "java/util/stream/Collector";
  if (v instanceof JOptionalPrim) return cls === `java/util/Optional${v.prim === "I" ? "Int" : v.prim === "J" ? "Long" : "Double"}`;
  if (v instanceof JListIter) return cls === "java/util/ListIterator" || cls === "java/util/Iterator";
  if (v instanceof JPattern) return cls === "java/util/regex/Pattern";
  if (v instanceof JMatcher) return cls === "java/util/regex/Matcher" || cls === "java/util/regex/MatchResult";
  if (v instanceof JUuid) return cls === "java/util/UUID" || cls === "java/lang/Comparable";
  if (v instanceof JCharset) return cls === "java/nio/charset/Charset";
  if (v instanceof JLocale) return cls === "java/util/Locale";
  if (v instanceof JLogger) return cls === (v.api === "slf4j" ? "org/slf4j/Logger" : "org/apache/logging/log4j/Logger");
  if (v instanceof JJulLogger) return cls === "java/util/logging/Logger";
  if (v instanceof JMarker) return cls === (v.api === "slf4j" ? "org/slf4j/Marker" : "org/apache/logging/log4j/Marker") || cls === "java/io/Serializable";
  if (v instanceof JJulLevel) return cls === "java/util/logging/Level" || cls === "java/io/Serializable";
  if (v instanceof JPackage) return cls === "java/lang/Package" || cls === "java/lang/reflect/AnnotatedElement";
  if (v instanceof JCharsetCoder) return cls === (v.kind === "decoder" ? "java/nio/charset/CharsetDecoder" : "java/nio/charset/CharsetEncoder");
  if (v instanceof JNamedConst) return cls === v.owner;
  if (v instanceof JBigInt) return ["java/math/BigInteger", "java/lang/Number", "java/lang/Comparable"].includes(cls);
  if (v instanceof JPair) return ["org/apache/commons/lang3/tuple/Pair", "org/apache/commons/lang3/tuple/ImmutablePair", "java/util/Map$Entry"].includes(cls);
  if (v instanceof JMutable) return cls === "org/apache/commons/lang3/mutable/MutableObject" || cls === "org/apache/commons/lang3/mutable/Mutable";
  if (v instanceof JThreadFactoryBuilder) return cls === TFB;
  if (v instanceof JExecutor) return ["java/util/concurrent/Executor", "java/util/concurrent/ExecutorService", "java/util/concurrent/ScheduledExecutorService", "java/lang/AutoCloseable", "java/util/concurrent/AbstractExecutorService", "java/util/concurrent/ThreadPoolExecutor", "java/util/concurrent/ScheduledThreadPoolExecutor"].includes(cls);
  if (v instanceof JFuture) return ["java/util/concurrent/Future", "java/util/concurrent/CompletableFuture", "java/util/concurrent/CompletionStage", "java/util/concurrent/ScheduledFuture"].includes(cls);
  if (v instanceof JAtomic) return cls === `java/util/concurrent/atomic/Atomic${{ I: "Integer", J: "Long", Z: "Boolean", L: "Reference" }[v.kind]}` || (v.kind !== "Z" && v.kind !== "L" && cls === "java/lang/Number");
  if (v instanceof JWatch) return cls === (v.kind === "fs" ? "java/nio/file/FileSystem" : v.kind === "service" ? "java/nio/file/WatchService" : "java/nio/file/WatchKey");
  return undefined;
}

export function utilToString(v: unknown, vm: VM): string | null {
  if (v instanceof JDateTime) return dateTimeMethod(v, "toString", [], vm) as string;
  if (v instanceof JSet) return `[${setItems(v, vm).map((x) => vm.str(x)).join(", ")}]`;
  if (v instanceof JOptionalPrim) return v.v === null ? `Optional${v.prim === "I" ? "Int" : v.prim === "J" ? "Long" : "Double"}.empty` : `Optional${v.prim === "I" ? "Int" : v.prim === "J" ? "Long" : "Double"}[${String(v.v)}]`;
  if (v instanceof JUuid) return uuidString(v);
  if (v instanceof JCharset) return v.name;
  if (v instanceof JLocale) return v.tag;
  if (v instanceof JMarker) return v.name;
  if (v instanceof JPattern) return v.src;
  if (v instanceof JBigInt) return v.v.toString();
  if (v instanceof JPair) return `(${vm.str(v.l)},${vm.str(v.r)})`;
  if (v instanceof JMutable) return vm.str(v.v);
  if (v instanceof JPackage) return `package ${v.name}`;
  if (v instanceof JNamedConst) return v.name;
  if (v instanceof JJulLevel) return v.name;
  return null;
}

export function utilEquals(a: unknown, b: unknown, vm: VM): boolean | null {
  if (a instanceof JSet) {
    if (!(b instanceof JSet) || a.m.size !== b.m.size) return false;
    for (const x of a.m.values()) if (!setHas(b, x, vm)) return false;
    return true;
  }
  if (a instanceof JUuid) return b instanceof JUuid && a.hi === b.hi && a.lo === b.lo;
  if (a instanceof JBigInt) return b instanceof JBigInt && a.v === b.v;
  if (a instanceof JPair) return b instanceof JPair && eqN(a.l, b.l, vm) && eqN(a.r, b.r, vm);
  return null;
}

// ---------------------------------------------------------------------------------------------
// Calling functional objects (lambdas, class-library functions, mod classes implementing them)

interface Sam {
  name: string;
  desc: string;
}
const SAM: Record<string, Sam> = {
  Function: { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;" },
  BiFunction: { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;" },
  Predicate: { name: "test", desc: "(Ljava/lang/Object;)Z" },
  BiPredicate: { name: "test", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Z" },
  Consumer: { name: "accept", desc: "(Ljava/lang/Object;)V" },
  BiConsumer: { name: "accept", desc: "(Ljava/lang/Object;Ljava/lang/Object;)V" },
  Supplier: { name: "get", desc: "()Ljava/lang/Object;" },
  Comparator: { name: "compare", desc: "(Ljava/lang/Object;Ljava/lang/Object;)I" },
  ToIntFunction: { name: "applyAsInt", desc: "(Ljava/lang/Object;)I" },
  ToLongFunction: { name: "applyAsLong", desc: "(Ljava/lang/Object;)J" },
  ToDoubleFunction: { name: "applyAsDouble", desc: "(Ljava/lang/Object;)D" },
  IntFunction: { name: "apply", desc: "(I)Ljava/lang/Object;" },
  IntPredicate: { name: "test", desc: "(I)Z" },
  IntUnaryOperator: { name: "applyAsInt", desc: "(I)I" },
  IntBinaryOperator: { name: "applyAsInt", desc: "(II)I" },
  LongBinaryOperator: { name: "applyAsLong", desc: "(JJ)J" },
  FilenameFilter: { name: "accept", desc: "(Ljava/io/File;Ljava/lang/String;)Z" },
  FileFilter: { name: "accept", desc: "(Ljava/io/File;)Z" },
  IntConsumer: { name: "accept", desc: "(I)V" },
  BinaryOperator: { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;" },
  UnaryOperator: { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;" },
  Runnable: { name: "run", desc: "()V" },
  Callable: { name: "call", desc: "()Ljava/lang/Object;" },
};

/** The single abstract method of a well-known functional interface. */
export function samFor(iface: string): Sam | null {
  const short = iface.slice(iface.lastIndexOf("/") + 1);
  if (!(iface.startsWith("java/util/function/") || iface === "java/lang/Runnable" || iface === "java/util/Comparator" || iface === "java/util/concurrent/Callable" || iface === "java/io/FilenameFilter" || iface === "java/io/FileFilter")) return null;
  return SAM[short] ?? null;
}

/** Default methods (reversed, thenComparing, andThen, negate...) on a mod's lambda. */
export function lambdaDefaultMethod(l: JLambda, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (!samFor(l.iface) && l.iface !== "java/util/Comparator") return NOT_UTIL;
  return nativeFnMethod(new JNativeFn(l.iface, (a) => vm.callLambda(l, a)), name, desc, args, vm);
}

/** Calls `fn` (any functional object) with `args`. */
export function call(vm: VM, fn: unknown, kind: keyof typeof SAM, args: unknown[]): unknown {
  if (fn instanceof JNativeFn) return fn.f(args);
  if (fn instanceof JLambda) return vm.callLambda(fn, args);
  if (fn === null || fn === undefined) vm.throwJava("java/lang/NullPointerException", null);
  const s = SAM[kind];
  return vm.callVirtual(fn, s.name, s.desc, args);
}
const truthy = (v: unknown) => v === 1 || v === true;

/** Natural order (Comparable): strings, boxes, UUIDs, mod objects with compareTo. */
export function naturalCompare(a: unknown, b: unknown, vm: VM): number {
  if (a === null || b === null || a === undefined || b === undefined) vm.throwJava("java/lang/NullPointerException", null);
  if (typeof a === "string" && typeof b === "string") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "number" && typeof b === "number") return a < b ? -1 : a > b ? 1 : 0;
  if (typeof a === "bigint" && typeof b === "bigint") return a < b ? -1 : a > b ? 1 : 0;
  if (a instanceof JBox && b instanceof JBox) {
    const x = a.v, y = b.v;
    if (typeof x === "number" && typeof y === "number" && (Number.isNaN(x) || Number.isNaN(y))) return Number.isNaN(x) ? (Number.isNaN(y) ? 0 : 1) : -1;
    return x < y ? -1 : x > y ? 1 : 0;
  }
  if (a instanceof JUuid && b instanceof JUuid) return a.hi !== b.hi ? (a.hi < b.hi ? -1 : 1) : a.lo < b.lo ? -1 : a.lo > b.lo ? 1 : 0;
  return Number(vm.callVirtual(a, "compareTo", "(Ljava/lang/Object;)I", [b]));
}
const cmpWith = (vm: VM, cmp: unknown) => (a: unknown, b: unknown) => (cmp === null || cmp === undefined ? naturalCompare(a, b, vm) : Number(call(vm, cmp, "Comparator", [a, b])));
/** Stable sort (Java's object sorts are stable). */
function sortItems(items: unknown[], vm: VM, cmp: unknown): unknown[] {
  return items.map((v, i) => [v, i] as const).sort((x, y) => cmpWith(vm, cmp)(x[0], y[0]) || x[1] - y[1]).map((x) => x[0]);
}
const comparator = (f: (a: unknown, b: unknown) => number) => new JNativeFn("java/util/Comparator", ([a, b]) => f(a, b));

// ---------------------------------------------------------------------------------------------
// Collections as arrays

/** Items of any collection, array or stream (a snapshot). */
export function items(v: unknown, vm: VM): unknown[] {
  if (v instanceof JList) return v.items;
  if (v instanceof JSet) return setItems(v, vm);
  if (v instanceof JArray) return Array.from(v.data as ArrayLike<unknown>);
  if (v instanceof JStream) return v.items;
  if (v instanceof JMap) return mapEntries(v, vm).map(([k, x]) => new JEntry(k, x));
  if (v === null || v === undefined) vm.throwJava("java/lang/NullPointerException", null);
  // A mod-defined Iterable or a game collection: walk its iterator.
  const out: unknown[] = [];
  const it = vm.callVirtual(v, "iterator", "()Ljava/util/Iterator;", []);
  while (truthy(vm.callVirtual(it, "hasNext", "()Z", []))) out.push(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []));
  return out;
}
function setKey(v: unknown): unknown {
  if (typeof v === "string") return "S" + v;
  if (v instanceof JBox) return `B${v.cls}:${typeof v.v === "bigint" ? v.v.toString() : Object.is(v.v, -0) ? "-0" : String(v.v)}`;
  if (v instanceof JUuid) return `U${v.hi}:${v.lo}`;
  if (v instanceof JClassRef) return "C" + v.name;
  if (v instanceof HostRef) return "H" + String(v.handle);
  return v;
}
function setHas(s: JSet, v: unknown, vm: VM): boolean {
  if (s.m.has(setKey(v))) return true;
  if (v instanceof JObject) for (const x of s.m.values()) if (javaEquals(x, v, vm)) return true;
  return false;
}
function setAdd(s: JSet, v: unknown, vm: VM): boolean {
  if (setHas(s, v, vm)) return false;
  if (s.kind === "tree" && (v === null || v === undefined)) vm.throwJava("java/lang/NullPointerException", null);
  s.m.set(setKey(v), v);
  return true;
}
function setDelete(s: JSet, v: unknown, vm: VM): boolean {
  if (s.m.delete(setKey(v))) return true;
  if (v instanceof JObject) for (const [k, x] of s.m) if (javaEquals(x, v, vm)) return s.m.delete(k);
  return false;
}
function setItems(s: JSet, vm: VM): unknown[] {
  const xs = [...s.m.values()];
  return s.kind === "tree" ? sortItems(xs, vm, s.cmp) : xs;
}
/** A mutable HashSet of strings (handed to mod code by the runtime, e.g. a mixin plugin's targets). */
export function newStringSet(items: string[]): JSet {
  const s = new JSet("hash");
  for (const x of items) s.m.set("S" + x, x);
  return s;
}
function newSet(kind: JSet["kind"], from: unknown[], vm: VM, immutable = false, cmp: unknown = null): JSet {
  const s = new JSet(kind, cmp);
  for (const x of from) setAdd(s, x, vm);
  return immutable ? Object.assign(new JSet(kind, cmp, true), { m: s.m }) : s;
}
const list = (xs: unknown[], immutable = false) => new JList(xs, immutable);
function mutableSet(s: JSet, vm: VM): void {
  if (s.immutable) vm.throwJava("java/lang/UnsupportedOperationException", null);
}

// ---------------------------------------------------------------------------------------------
// Static members

const S = (owner: string, name: string, desc: string) => `${owner}.${name}${desc}`;
type Fn = (a: unknown[], vm: VM) => unknown;
const EMULATED_VIRTUAL_LATE: [string, string[]][] = [];
const STATIC: Record<string, Fn> = {};
{
  const AT = "java/util/concurrent/atomic/";
  const make = (kind: "I" | "J" | "L") => (a: unknown[], vm: VM) => {
    const cls = a[0] instanceof JClassRef ? a[0].name.replace(/\./g, "/") : null;
    const field = a[a.length - 1];
    if (!cls || typeof field !== "string") vm.throwJava("java/lang/IllegalArgumentException", "field updater needs a class and a field name");
    if (!vm.classInfo?.(cls!)) throw new HostError("SECURITY", `blocked: a field updater on ${cls!.replace(/\//g, ".")} (only a mod's own classes)`);
    return new JFieldUpdater(kind, `${cls}.${field}`);
  };
  STATIC[`${AT}AtomicReferenceFieldUpdater.newUpdater(Ljava/lang/Class;Ljava/lang/Class;Ljava/lang/String;)L${AT}AtomicReferenceFieldUpdater;`] = make("L");
  STATIC[`${AT}AtomicIntegerFieldUpdater.newUpdater(Ljava/lang/Class;Ljava/lang/String;)L${AT}AtomicIntegerFieldUpdater;`] = make("I");
  STATIC[`${AT}AtomicLongFieldUpdater.newUpdater(Ljava/lang/Class;Ljava/lang/String;)L${AT}AtomicLongFieldUpdater;`] = make("J");
  const methods = ["get", "set", "lazySet", "getAndSet", "compareAndSet", "weakCompareAndSet", "incrementAndGet", "decrementAndGet", "getAndIncrement", "getAndDecrement", "addAndGet", "getAndAdd", "updateAndGet", "getAndUpdate", "accumulateAndGet", "getAndAccumulate"];
  for (const k of ["Reference", "Integer", "Long"]) EMULATED_VIRTUAL_LATE.push([`${AT}Atomic${k}FieldUpdater`, methods]);
}
const def = (key: string, f: Fn) => (STATIC[key] = f);

// Collections
const C = "java/util/Collections";
def(S(C, "emptyList", "()Ljava/util/List;"), () => list([], true));
def(S(C, "emptyIterator", "()Ljava/util/Iterator;"), () => new JIterator([]));
def(S(C, "emptyListIterator", "()Ljava/util/ListIterator;"), () => new JIterator([]));
def(S(C, "emptySet", "()Ljava/util/Set;"), (_a, vm) => newSet("hash", [], vm, true));
def(S(C, "emptyMap", "()Ljava/util/Map;"), () => new JMap(true));
def(S(C, "singletonList", "(Ljava/lang/Object;)Ljava/util/List;"), ([x]) => list([x], true));
def(S(C, "singleton", "(Ljava/lang/Object;)Ljava/util/Set;"), ([x], vm) => newSet("hash", [x], vm, true));
def(S(C, "singletonMap", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map;"), ([k, v], vm) => mapOf([[k, v]], vm, true));
for (const [n, d] of [["unmodifiableList", "(Ljava/util/List;)Ljava/util/List;"], ["unmodifiableCollection", "(Ljava/util/Collection;)Ljava/util/Collection;"]] as const) def(S(C, n, d), ([l], vm) => list([...items(l, vm)], true));
def(S(C, "unmodifiableSet", "(Ljava/util/Set;)Ljava/util/Set;"), ([s], vm) => newSet(s instanceof JSet ? s.kind : "linked", items(s, vm), vm, true, s instanceof JSet ? s.cmp : null));
// A game (or mod-made) map: a read-only snapshot of its entries (Continuity's config, run 47869559074,
// wrapped a game map and struck on "unmodifiableMap of a game map").
def(S(C, "unmodifiableMap", "(Ljava/util/Map;)Ljava/util/Map;"), ([m], vm) => {
  if (m instanceof JMap) return Object.assign(new JMap(true), { m: m.m });
  if (m === null) vm.throwJava("java/lang/NullPointerException", null);
  const pairs = items(vm.callVirtual(m, "entrySet", "()Ljava/util/Set;", []), vm).map((e) => [vm.callVirtual(e, "getKey", "()Ljava/lang/Object;", []), vm.callVirtual(e, "getValue", "()Ljava/lang/Object;", [])] as [unknown, unknown]);
  return mapOf(pairs, vm, true);
});
def(S(C, "sort", "(Ljava/util/List;)V"), ([l], vm) => void sortList(l, null, vm));
def(S(C, "sort", "(Ljava/util/List;Ljava/util/Comparator;)V"), ([l, c], vm) => void sortList(l, c, vm));
def(S(C, "reverse", "(Ljava/util/List;)V"), ([l], vm) => void (asJList(l, vm).items.reverse()));
def(S(C, "shuffle", "(Ljava/util/List;)V"), ([l], vm) => {
  const xs = asJList(l, vm).items;
  for (let i = xs.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [xs[i], xs[j]] = [xs[j], xs[i]];
  }
});
def(S(C, "swap", "(Ljava/util/List;II)V"), ([l, i, j], vm) => {
  const xs = asJList(l, vm).items;
  [xs[i as number], xs[j as number]] = [xs[j as number], xs[i as number]];
});
def(S(C, "max", "(Ljava/util/Collection;)Ljava/lang/Object;"), ([c], vm) => extreme(items(c, vm), null, 1, vm));
def(S(C, "min", "(Ljava/util/Collection;)Ljava/lang/Object;"), ([c], vm) => extreme(items(c, vm), null, -1, vm));
def(S(C, "max", "(Ljava/util/Collection;Ljava/util/Comparator;)Ljava/lang/Object;"), ([c, k], vm) => extreme(items(c, vm), k, 1, vm));
def(S(C, "min", "(Ljava/util/Collection;Ljava/util/Comparator;)Ljava/lang/Object;"), ([c, k], vm) => extreme(items(c, vm), k, -1, vm));
def(S(C, "addAll", "(Ljava/util/Collection;[Ljava/lang/Object;)Z"), ([c, arr], vm) => {
  let changed = false;
  for (const x of items(arr, vm)) changed = truthy(vm.callVirtual(c, "add", "(Ljava/lang/Object;)Z", [x])) || changed;
  return changed ? 1 : 0;
});
def(S(C, "nCopies", "(ILjava/lang/Object;)Ljava/util/List;"), ([n, x]) => list(Array.from({ length: n as number }, () => x), true));
def(S(C, "frequency", "(Ljava/util/Collection;Ljava/lang/Object;)I"), ([c, x], vm) => items(c, vm).filter((y) => javaEquals(y, x, vm) || (x === null && y === null)).length);
def(S(C, "reverseOrder", "()Ljava/util/Comparator;"), (_a, vm) => comparator((a, b) => naturalCompare(b, a, vm)));
def(S(C, "reverseOrder", "(Ljava/util/Comparator;)Ljava/util/Comparator;"), ([c], vm) => comparator((a, b) => cmpWith(vm, c)(b, a)));
// List / Set / Map factories (immutable)
for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
  const os = "Ljava/lang/Object;".repeat(n);
  def(S("java/util/Set", "of", `(${os})Ljava/util/Set;`), (a, vm) => setOf(a, vm));
}
def(S("java/util/Set", "of", "()Ljava/util/Set;"), (_a, vm) => newSet("linked", [], vm, true));
// ConcurrentHashMap.newKeySet(): a concurrent set; one thread here, so a plain hash set.
def(S("java/util/concurrent/ConcurrentHashMap", "newKeySet", "()Ljava/util/concurrent/ConcurrentHashMap$KeySetView;"), (_a, vm) => newSet("hash", [], vm));
def(S("java/util/concurrent/ConcurrentHashMap", "newKeySet", "(I)Ljava/util/concurrent/ConcurrentHashMap$KeySetView;"), (_a, vm) => newSet("hash", [], vm));
def(S("java/util/Set", "of", "([Ljava/lang/Object;)Ljava/util/Set;"), ([arr], vm) => setOf(items(arr, vm), vm));
def(S("java/util/Set", "copyOf", "(Ljava/util/Collection;)Ljava/util/Set;"), ([c], vm) => newSet("linked", items(c, vm), vm, true));
def(S("java/util/List", "copyOf", "(Ljava/util/Collection;)Ljava/util/List;"), ([c], vm) => list([...items(c, vm)], true));
for (const n of [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]) {
  def(S("java/util/List", "of", `(${"Ljava/lang/Object;".repeat(n)})Ljava/util/List;`), (a) => list([...a], true));
  def(S("java/util/Map", "of", `(${"Ljava/lang/Object;".repeat(2 * n)})Ljava/util/Map;`), (a, vm) => mapOf(Array.from({ length: n }, (_, i) => [a[2 * i], a[2 * i + 1]] as [unknown, unknown]), vm, true));
}
def(S("java/util/Map", "of", "()Ljava/util/Map;"), () => new JMap(true));
def(S("java/util/Map", "entry", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/Map$Entry;"), ([k, v]) => new JEntry(k, v));
def(S("java/util/Map", "copyOf", "(Ljava/util/Map;)Ljava/util/Map;"), ([m], vm) => (m instanceof JMap ? Object.assign(new JMap(true), { m: new Map(m.m) }) : vm.throwJava("java/lang/UnsupportedOperationException", null)));
// Objects
const O = "java/util/Objects";
def(S(O, "hash", "([Ljava/lang/Object;)I"), ([arr], vm) => {
  let h = 1;
  for (const x of items(arr, vm)) h = (Math.imul(31, h) + (x === null ? 0 : javaHash(x, vm))) | 0;
  return h;
});
def(S(O, "hashCode", "(Ljava/lang/Object;)I"), ([x], vm) => (x === null ? 0 : javaHash(x, vm)));
def(S(O, "isNull", "(Ljava/lang/Object;)Z"), ([x]) => (x === null ? 1 : 0));
def(S(O, "nonNull", "(Ljava/lang/Object;)Z"), ([x]) => (x === null ? 0 : 1));
def(S(O, "toString", "(Ljava/lang/Object;)Ljava/lang/String;"), ([x], vm) => vm.str(x));
def(S(O, "toString", "(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/String;"), ([x, d], vm) => (x === null ? d : vm.str(x)));
def(S(O, "requireNonNullElseGet", "(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;"), ([x, s], vm) => (x !== null ? x : call(vm, s, "Supplier", [])));
def(S(O, "requireNonNull", "(Ljava/lang/Object;Ljava/util/function/Supplier;)Ljava/lang/Object;"), ([x, s], vm) => (x !== null ? x : vm.throwJava("java/lang/NullPointerException", vm.str(call(vm, s, "Supplier", [])))));
def(S(O, "compare", "(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/Comparator;)I"), ([a, b, c], vm) => (a === b ? 0 : cmpWith(vm, c)(a, b)));
def(S(O, "checkIndex", "(II)I"), ([i, n], vm) => ((i as number) < 0 || (i as number) >= (n as number) ? vm.throwJava("java/lang/IndexOutOfBoundsException", `Index ${i} out of bounds for length ${n}`) : i));
// Arrays
const A = "java/util/Arrays";
def(S(A, "stream", "([Ljava/lang/Object;)Ljava/util/stream/Stream;"), ([arr], vm) => new JStream(items(arr, vm)));
def(S(A, "stream", "([I)Ljava/util/stream/IntStream;"), ([arr], vm) => new JStream(items(arr, vm), "I"));
def(S(A, "stream", "([D)Ljava/util/stream/DoubleStream;"), ([arr], vm) => new JStream(items(arr, vm), "D"));
def(S(A, "stream", "([J)Ljava/util/stream/LongStream;"), ([arr], vm) => new JStream(items(arr, vm), "J"));
def(S(A, "sort", "([Ljava/lang/Object;)V"), ([arr], vm) => void sortArray(arr as JArray, null, vm));
def(S(A, "sort", "([Ljava/lang/Object;Ljava/util/Comparator;)V"), ([arr, c], vm) => void sortArray(arr as JArray, c, vm));
for (const t of ["I", "J", "D", "F", "S", "B", "C"]) {
  def(S(A, "sort", `([${t})V`), ([arr]) => {
    const d = (arr as JArray).data as unknown as { sort(f?: (a: never, b: never) => number): void };
    d.sort(t === "D" || t === "F" ? ((a: number, b: number) => (a < b ? -1 : a > b ? 1 : 0)) as never : undefined);
  });
  def(S(A, "fill", `([${t}${t})V`), ([arr, v]) => void ((arr as JArray).data as { fill(v: never): void }).fill(v as never));
  def(S(A, "equals", `([${t}[${t})Z`), ([a, b]) => (a === b || (a instanceof JArray && b instanceof JArray && a.length === b.length && Array.from(a.data as ArrayLike<unknown>).every((x, i) => x === (b.data as ArrayLike<unknown>)[i])) ? 1 : 0));
  def(S(A, "copyOf", `([${t}I)[${t}`), ([arr, n], vm) => copyArray(arr as JArray, 0, n as number, vm));
  def(S(A, "copyOfRange", `([${t}II)[${t}`), ([arr, from, to], vm) => copyArray(arr as JArray, from as number, to as number, vm));
  def(S(A, "hashCode", `([${t})I`), ([arr], vm) => (arr === null ? 0 : Array.from((arr as JArray).data as ArrayLike<unknown>).reduce<number>((h, x) => (Math.imul(31, h) + javaHash(box(t, x), vm)) | 0, 1)));
}
def(S(A, "fill", "([Ljava/lang/Object;Ljava/lang/Object;)V"), ([arr, v]) => void ((arr as JArray).data as unknown[]).fill(v));
def(S(A, "copyOf", "([Ljava/lang/Object;I)[Ljava/lang/Object;"), ([arr, n], vm) => copyArray(arr as JArray, 0, n as number, vm));
def(S(A, "copyOfRange", "([Ljava/lang/Object;II)[Ljava/lang/Object;"), ([arr, f, t], vm) => copyArray(arr as JArray, f as number, t as number, vm));
def(S(A, "equals", "([Ljava/lang/Object;[Ljava/lang/Object;)Z"), ([a, b], vm) => (a === b || (a instanceof JArray && b instanceof JArray && a.length === b.length && items(a, vm).every((x, i) => (x === null ? (b.data as unknown[])[i] === null : javaEquals(x, (b.data as unknown[])[i], vm)))) ? 1 : 0));
def(S(A, "hashCode", "([Ljava/lang/Object;)I"), ([arr], vm) => (arr === null ? 0 : items(arr, vm).reduce<number>((h, x) => (Math.imul(31, h) + (x === null ? 0 : javaHash(x, vm))) | 0, 1)));
def(S(A, "toString", "([Ljava/lang/Object;)Ljava/lang/String;"), ([arr], vm) => (arr === null ? "null" : `[${items(arr, vm).map((x) => vm.str(x)).join(", ")}]`));
for (const t of ["J", "D", "F", "Z", "C", "S", "B"]) def(S(A, "toString", `([${t})Ljava/lang/String;`), ([arr], vm) => (arr === null ? "null" : `[${items(arr, vm).map((x) => (t === "C" ? String.fromCharCode(x as number) : t === "Z" ? (x ? "true" : "false") : vm.str(box(t, x)))).join(", ")}]`));
// Streams
const ST = "java/util/stream/Stream";
def(S(ST, "of", "(Ljava/lang/Object;)Ljava/util/stream/Stream;"), ([x]) => new JStream([x]));
def(S(ST, "of", "([Ljava/lang/Object;)Ljava/util/stream/Stream;"), ([arr], vm) => new JStream(items(arr, vm)));
def(S(ST, "empty", "()Ljava/util/stream/Stream;"), () => new JStream([]));
def(S(ST, "ofNullable", "(Ljava/lang/Object;)Ljava/util/stream/Stream;"), ([x]) => new JStream(x === null ? [] : [x]));
def(S(ST, "concat", "(Ljava/util/stream/Stream;Ljava/util/stream/Stream;)Ljava/util/stream/Stream;"), ([a, b]) => new JStream([...(a as JStream).items, ...(b as JStream).items]));
def(S(ST, "iterate", "(Ljava/lang/Object;Ljava/util/function/Predicate;Ljava/util/function/UnaryOperator;)Ljava/util/stream/Stream;"), ([seed, has, next], vm) => {
  const out: unknown[] = [];
  for (let x = seed; truthy(call(vm, has, "Predicate", [x])); x = call(vm, next, "UnaryOperator", [x])) {
    out.push(x);
    if (out.length > 1_000_000) throw new HostError("ALLOC", "Stream.iterate produced over a million items");
  }
  return new JStream(out);
});
const IS = "java/util/stream/IntStream";
def(S(IS, "range", "(II)Ljava/util/stream/IntStream;"), ([a, b]) => new JStream(rangeOf(a as number, b as number), "I"));
def(S(IS, "rangeClosed", "(II)Ljava/util/stream/IntStream;"), ([a, b]) => new JStream(rangeOf(a as number, (b as number) + 1), "I"));
def(S(IS, "of", "([I)Ljava/util/stream/IntStream;"), ([arr], vm) => new JStream(items(arr, vm), "I"));
def(S(IS, "of", "(I)Ljava/util/stream/IntStream;"), ([x]) => new JStream([x], "I"));
def(S(IS, "empty", "()Ljava/util/stream/IntStream;"), () => new JStream([], "I"));
def(S("java/util/stream/StreamSupport", "stream", "(Ljava/util/Spliterator;Z)Ljava/util/stream/Stream;"), () => NOT_UTIL);
// Collectors
const CO = "java/util/stream/Collectors";
const coll = (kind: string) => (a: unknown[]) => new JCollector(kind, a);
for (const [n, d] of [
  ["toList", "()Ljava/util/stream/Collector;"],
  ["toUnmodifiableList", "()Ljava/util/stream/Collector;"],
  ["toSet", "()Ljava/util/stream/Collector;"],
  ["toUnmodifiableSet", "()Ljava/util/stream/Collector;"],
  ["joining", "()Ljava/util/stream/Collector;"],
  ["joining", "(Ljava/lang/CharSequence;)Ljava/util/stream/Collector;"],
  ["joining", "(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;)Ljava/util/stream/Collector;"],
  ["toMap", "(Ljava/util/function/Function;Ljava/util/function/Function;)Ljava/util/stream/Collector;"],
  ["toMap", "(Ljava/util/function/Function;Ljava/util/function/Function;Ljava/util/function/BinaryOperator;)Ljava/util/stream/Collector;"],
  ["toMap", "(Ljava/util/function/Function;Ljava/util/function/Function;Ljava/util/function/BinaryOperator;Ljava/util/function/Supplier;)Ljava/util/stream/Collector;"],
  ["groupingBy", "(Ljava/util/function/Function;)Ljava/util/stream/Collector;"],
  ["groupingBy", "(Ljava/util/function/Function;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["groupingBy", "(Ljava/util/function/Function;Ljava/util/function/Supplier;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["partitioningBy", "(Ljava/util/function/Predicate;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["summingLong", "(Ljava/util/function/ToLongFunction;)Ljava/util/stream/Collector;"],
  ["summarizingInt", "(Ljava/util/function/ToIntFunction;)Ljava/util/stream/Collector;"],
  ["summarizingLong", "(Ljava/util/function/ToLongFunction;)Ljava/util/stream/Collector;"],
  ["summarizingDouble", "(Ljava/util/function/ToDoubleFunction;)Ljava/util/stream/Collector;"],
  ["summingDouble", "(Ljava/util/function/ToDoubleFunction;)Ljava/util/stream/Collector;"],
  ["averagingInt", "(Ljava/util/function/ToIntFunction;)Ljava/util/stream/Collector;"],
  ["averagingDouble", "(Ljava/util/function/ToDoubleFunction;)Ljava/util/stream/Collector;"],
  ["toUnmodifiableMap", "(Ljava/util/function/Function;Ljava/util/function/Function;)Ljava/util/stream/Collector;"],
  ["reducing", "(Ljava/lang/Object;Ljava/util/function/BinaryOperator;)Ljava/util/stream/Collector;"],
  ["minBy", "(Ljava/util/Comparator;)Ljava/util/stream/Collector;"],
  ["maxBy", "(Ljava/util/Comparator;)Ljava/util/stream/Collector;"],
  ["filtering", "(Ljava/util/function/Predicate;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["flatMapping", "(Ljava/util/function/Function;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["collectingAndThen", "(Ljava/util/stream/Collector;Ljava/util/function/Function;)Ljava/util/stream/Collector;"],
  ["partitioningBy", "(Ljava/util/function/Predicate;)Ljava/util/stream/Collector;"],
  ["counting", "()Ljava/util/stream/Collector;"],
  ["toCollection", "(Ljava/util/function/Supplier;)Ljava/util/stream/Collector;"],
  ["mapping", "(Ljava/util/function/Function;Ljava/util/stream/Collector;)Ljava/util/stream/Collector;"],
  ["summingInt", "(Ljava/util/function/ToIntFunction;)Ljava/util/stream/Collector;"],
] as const)
  def(S(CO, n, d), coll(n));
def(S("java/util/stream/Collector", "of", "(Ljava/util/function/Supplier;Ljava/util/function/BiConsumer;Ljava/util/function/BinaryOperator;[Ljava/util/stream/Collector$Characteristics;)Ljava/util/stream/Collector;"), coll("of"));
def(S("java/util/stream/Collector", "of", "(Ljava/util/function/Supplier;Ljava/util/function/BiConsumer;Ljava/util/function/BinaryOperator;Ljava/util/function/Function;[Ljava/util/stream/Collector$Characteristics;)Ljava/util/stream/Collector;"), coll("of"));
// Comparator / Function factories
const CMP = "java/util/Comparator";
def(S(CMP, "naturalOrder", "()Ljava/util/Comparator;"), (_a, vm) => comparator((a, b) => naturalCompare(a, b, vm)));
def(S(CMP, "reverseOrder", "()Ljava/util/Comparator;"), (_a, vm) => comparator((a, b) => naturalCompare(b, a, vm)));
def(S(CMP, "comparing", "(Ljava/util/function/Function;)Ljava/util/Comparator;"), ([f], vm) => comparator((a, b) => naturalCompare(call(vm, f, "Function", [a]), call(vm, f, "Function", [b]), vm)));
def(S(CMP, "comparing", "(Ljava/util/function/Function;Ljava/util/Comparator;)Ljava/util/Comparator;"), ([f, c], vm) => comparator((a, b) => cmpWith(vm, c)(call(vm, f, "Function", [a]), call(vm, f, "Function", [b]))));
def(S(CMP, "comparingInt", "(Ljava/util/function/ToIntFunction;)Ljava/util/Comparator;"), ([f], vm) => comparator((a, b) => Math.sign(Number(call(vm, f, "ToIntFunction", [a])) - Number(call(vm, f, "ToIntFunction", [b])))));
def(S(CMP, "comparingDouble", "(Ljava/util/function/ToDoubleFunction;)Ljava/util/Comparator;"), ([f], vm) => comparator((a, b) => naturalCompare(call(vm, f, "ToDoubleFunction", [a]), call(vm, f, "ToDoubleFunction", [b]), vm)));
def(S(CMP, "comparingLong", "(Ljava/util/function/ToLongFunction;)Ljava/util/Comparator;"), ([f], vm) => comparator((a, b) => naturalCompare(call(vm, f, "ToLongFunction", [a]), call(vm, f, "ToLongFunction", [b]), vm)));
def(S("java/util/function/Function", "identity", "()Ljava/util/function/Function;"), () => new JNativeFn("java/util/function/Function", ([x]) => x));
def(S("java/util/function/UnaryOperator", "identity", "()Ljava/util/function/UnaryOperator;"), () => new JNativeFn("java/util/function/UnaryOperator", ([x]) => x));
// commons-lang3's function helpers (the game ships commons-lang3; PuzzlesLib's mods call Consumers.nop()).
const CL3F = "org/apache/commons/lang3/function";
def(S(`${CL3F}/Consumers`, "nop", "()Ljava/util/function/Consumer;"), () => new JNativeFn("java/util/function/Consumer", () => undefined));
def(S(`${CL3F}/Consumers`, "accept", "(Ljava/util/function/Consumer;Ljava/lang/Object;)V"), ([c, x], vm) => void (c !== null && vm.callVirtual(c, "accept", "(Ljava/lang/Object;)V", [x])));
def(S(`${CL3F}/Suppliers`, "get", "(Ljava/util/function/Supplier;)Ljava/lang/Object;"), ([s], vm) => (s === null ? null : vm.callVirtual(s, "get", "()Ljava/lang/Object;", [])));
def(S(`${CL3F}/Functions`, "identity", "()Ljava/util/function/Function;"), () => new JNativeFn("java/util/function/Function", ([x]) => x));
def(S(`${CL3F}/Functions`, "apply", "(Ljava/util/function/Function;Ljava/lang/Object;)Ljava/lang/Object;"), ([f, x], vm) => (f === null ? null : vm.callVirtual(f, "apply", "(Ljava/lang/Object;)Ljava/lang/Object;", [x])));
def(S(`${CL3F}/Predicates`, "truePredicate", "()Ljava/util/function/Predicate;"), () => new JNativeFn("java/util/function/Predicate", () => 1));
def(S(`${CL3F}/Predicates`, "falsePredicate", "()Ljava/util/function/Predicate;"), () => new JNativeFn("java/util/function/Predicate", () => 0));
// Character
const CH = "java/lang/Character";
const cp = (x: unknown) => String.fromCodePoint(Number(x));
for (const t of ["I", "C"]) {
  const pred = (n: string, re: RegExp) => def(S(CH, n, `(${t})Z`), ([x]) => (re.test(cp(x)) ? 1 : 0));
  pred("isDigit", /^\p{Nd}$/u);
  pred("isLetter", /^\p{L}$/u);
  pred("isLetterOrDigit", /^[\p{L}\p{Nd}]$/u);
  pred("isAlphabetic", /^\p{Alphabetic}$/u);
  pred("isUpperCase", /^\p{Lu}$/u);
  pred("isLowerCase", /^\p{Ll}$/u);
  pred("isSpaceChar", /^\p{Zs}|\p{Zl}|\p{Zp}$/u);
  pred("isISOControl", /^[\u0000-\u001f\u007f-\u009f]$/);
  pred("isUnicodeIdentifierPart", /^[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\u0000-\u0008\u000e-\u001b\u007f-\u009f]$/u);
  pred("isJavaIdentifierPart", /^[\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}\p{Sc}]$/u);
  pred("isJavaIdentifierStart", /^[\p{L}\p{Nl}\p{Pc}\p{Sc}]$/u);
  def(S(CH, "isWhitespace", `(${t})Z`), ([x]) => ([9, 10, 11, 12, 13, 28, 29, 30, 31].includes(Number(x)) || (/^[\p{Zs}\p{Zl}\p{Zp}]$/u.test(cp(x)) && ![0xa0, 0x2007, 0x202f].includes(Number(x))) ? 1 : 0));
  def(S(CH, "toUpperCase", `(${t})${t}`), ([x]) => (cp(x).toUpperCase().length === cp(x).length ? cp(x).toUpperCase().codePointAt(0) : x));
  def(S(CH, "toLowerCase", `(${t})${t}`), ([x]) => (cp(x).toLowerCase().length === cp(x).length ? cp(x).toLowerCase().codePointAt(0) : x));
  def(S(CH, "getNumericValue", `(${t})I`), ([x]) => {
    const n = Number.parseInt(cp(x), 36);
    return Number.isNaN(n) ? -1 : n;
  });
  def(S(CH, "digit", `(${t}I)I`), ([x, r]) => {
    const n = Number.parseInt(cp(x), r as number);
    return Number.isNaN(n) || n >= (r as number) ? -1 : n;
  });
}
def(S(CH, "forDigit", "(II)C"), ([d, r]) => ((d as number) < 0 || (d as number) >= (r as number) ? 0 : (d as number).toString(r as number).charCodeAt(0)));
def(S(CH, "toChars", "(I)[C"), ([x]) => {
  const s = cp(x);
  return new JArray("[C", Uint16Array.from({ length: s.length }, (_, i) => s.charCodeAt(i)));
});
def(S(CH, "toChars", "(I[CI)I"), ([x, arr, at]) => {
  const s = cp(x);
  for (let i = 0; i < s.length; i++) ((arr as JArray).data as Uint16Array)[(at as number) + i] = s.charCodeAt(i);
  return s.length;
});
def(S(CH, "charCount", "(I)I"), ([x]) => ((x as number) >= 0x10000 ? 2 : 1));
def(S(CH, "isBmpCodePoint", "(I)Z"), ([x]) => ((x as number) >>> 16 === 0 ? 1 : 0));
def(S(CH, "isSupplementaryCodePoint", "(I)Z"), ([x]) => ((x as number) >= 0x10000 && (x as number) <= 0x10ffff ? 1 : 0));
def(S(CH, "isValidCodePoint", "(I)Z"), ([x]) => ((x as number) >= 0 && (x as number) <= 0x10ffff ? 1 : 0));
def(S(CH, "isHighSurrogate", "(C)Z"), ([x]) => ((x as number) >= 0xd800 && (x as number) <= 0xdbff ? 1 : 0));
def(S(CH, "isLowSurrogate", "(C)Z"), ([x]) => ((x as number) >= 0xdc00 && (x as number) <= 0xdfff ? 1 : 0));
def(S(CH, "isSurrogate", "(C)Z"), ([x]) => ((x as number) >= 0xd800 && (x as number) <= 0xdfff ? 1 : 0));
def(S(CH, "toCodePoint", "(CC)I"), ([h, l]) => (((h as number) - 0xd800) << 10) + ((l as number) - 0xdc00) + 0x10000);
def(S(CH, "codePointAt", "([CI)I"), ([arr, i]) => String.fromCharCode(...((arr as JArray).data as Uint16Array)).codePointAt(i as number));
def(S(CH, "codePointAt", "(Ljava/lang/CharSequence;I)I"), ([s, i], vm) => vm.str(s).codePointAt(i as number));
def(S(CH, "codePointCount", "([CII)I"), ([arr, o, n]) => [...String.fromCharCode(...((arr as JArray).data as Uint16Array).subarray(o as number, (o as number) + (n as number)))].length);
def(S(CH, "isEmoji", "(I)Z"), ([x]) => (/^\p{Emoji}$/u.test(cp(x)) ? 1 : 0));
def(S(CH, "valueOf", "(C)Ljava/lang/Character;"), ([x]) => box("C", x));
def(S(CH, "compare", "(CC)I"), ([a, b]) => (a as number) - (b as number));
// Numbers
const javaNum = (s: string, vm: VM): number => {
  const t = s.trim();
  if (!/^[+-]?(NaN|Infinity|((\d+\.?\d*|\.\d+)([eE][+-]?\d+)?)[fFdD]?)$/.test(t)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s}"`);
  return Number(t.replace(/[fFdD]$/, ""));
};
def(S("java/lang/Double", "valueOf", "(Ljava/lang/String;)Ljava/lang/Double;"), ([s], vm) => box("D", javaNum(vm.str(s), vm)));
def(S("java/lang/Float", "valueOf", "(Ljava/lang/String;)Ljava/lang/Float;"), ([s], vm) => box("F", Math.fround(javaNum(vm.str(s), vm))));
def(S("java/lang/Float", "parseFloat", "(Ljava/lang/String;)F"), ([s], vm) => Math.fround(javaNum(vm.str(s), vm)));
def(S("java/lang/Byte", "valueOf", "(B)Ljava/lang/Byte;"), ([x]) => box("B", x));
def(S("java/lang/Short", "valueOf", "(S)Ljava/lang/Short;"), ([x]) => box("S", x));
const parseLong = (s: string, radix: number, vm: VM, unsigned = false): bigint => {
  const t = s;
  const ok = new RegExp(`^[+-]?[${"0123456789abcdefghijklmnopqrstuvwxyz".slice(0, radix)}]+$`, "i").test(t);
  if (!ok) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s}"${radix !== 10 ? ` under radix ${radix}` : ""}`);
  const neg = t.startsWith("-");
  let v = 0n;
  for (const c of t.replace(/^[+-]/, "")) v = v * BigInt(radix) + BigInt(Number.parseInt(c, 36));
  if (neg) v = -v;
  const max = unsigned ? (1n << 64n) - 1n : (1n << 63n) - 1n, min = unsigned ? 0n : -(1n << 63n);
  if (v > max || v < min) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s}"`);
  return BigInt.asIntN(64, v);
};
def(S("java/lang/Long", "parseLong", "(Ljava/lang/String;I)J"), ([s, r], vm) => parseLong(vm.str(s), r as number, vm));
def(S("java/lang/Long", "parseUnsignedLong", "(Ljava/lang/String;I)J"), ([s, r], vm) => parseLong(vm.str(s), r as number, vm, true));
def(S("java/lang/Long", "valueOf", "(Ljava/lang/String;)Ljava/lang/Long;"), ([s], vm) => box("J", parseLong(vm.str(s), 10, vm)));
def(S("java/lang/Long", "toHexString", "(J)Ljava/lang/String;"), ([x]) => BigInt.asUintN(64, x as bigint).toString(16));
def(S("java/lang/Long", "toBinaryString", "(J)Ljava/lang/String;"), ([x]) => BigInt.asUintN(64, x as bigint).toString(2));
def(S("java/lang/Long", "toString", "(JI)Ljava/lang/String;"), ([x, r]) => (x as bigint).toString(r as number));
def(S("java/lang/Integer", "parseUnsignedInt", "(Ljava/lang/String;I)I"), ([s, r], vm) => Number(BigInt.asIntN(32, parseLong(vm.str(s), r as number, vm, true))));
def(S("java/lang/Integer", "toString", "(II)Ljava/lang/String;"), ([x, r]) => (x as number).toString(r as number));
def(S("java/lang/Integer", "toOctalString", "(I)Ljava/lang/String;"), ([x]) => ((x as number) >>> 0).toString(8));
def(S("java/lang/Integer", "reverse", "(I)I"), ([x]) => {
  let v = x as number, r = 0;
  for (let i = 0; i < 32; i++) (r = (r << 1) | (v & 1)), (v >>>= 1);
  return r | 0;
});
def(S("java/lang/Integer", "numberOfLeadingZeros", "(I)I"), ([x]) => Math.clz32(x as number));
def(S("java/lang/Integer", "numberOfTrailingZeros", "(I)I"), ([x]) => ((x as number) === 0 ? 32 : 31 - Math.clz32((x as number) & -(x as number))));
def(S("java/lang/Integer", "highestOneBit", "(I)I"), ([x]) => ((x as number) === 0 ? 0 : (1 << (31 - Math.clz32(x as number))) | 0));
def(S("java/lang/Integer", "rotateRight", "(II)I"), ([x, d]) => (((x as number) >>> ((d as number) & 31)) | ((x as number) << (32 - ((d as number) & 31)))) | 0);
def(S("java/lang/Long", "rotateLeft", "(JI)J"), ([x, d]) => BigInt.asIntN(64, (BigInt.asUintN(64, x as bigint) << BigInt((d as number) & 63)) | (BigInt.asUintN(64, x as bigint) >> BigInt((64 - ((d as number) & 63)) & 63))));
def(S("java/lang/Long", "rotateRight", "(JI)J"), ([x, d]) => BigInt.asIntN(64, (BigInt.asUintN(64, x as bigint) >> BigInt((d as number) & 63)) | (BigInt.asUintN(64, x as bigint) << BigInt((64 - ((d as number) & 63)) & 63))));
def(S("java/lang/Integer", "rotateLeft", "(II)I"), ([x, d]) => (((x as number) << ((d as number) & 31)) | ((x as number) >>> (32 - ((d as number) & 31)))) | 0);
def(S("java/lang/Integer", "divideUnsigned", "(II)I"), ([a, b]) => (((a as number) >>> 0) / ((b as number) >>> 0)) | 0);
def(S("java/lang/Integer", "toUnsignedLong", "(I)J"), ([x]) => BigInt((x as number) >>> 0));
def(S("java/lang/Boolean", "parseBoolean", "(Ljava/lang/String;)Z"), ([s]) => (typeof s === "string" && s.toLowerCase() === "true" ? 1 : 0));
def(S("java/lang/Boolean", "valueOf", "(Ljava/lang/String;)Ljava/lang/Boolean;"), ([s]) => box("Z", typeof s === "string" && s.toLowerCase() === "true" ? 1 : 0));
def(S("java/lang/Boolean", "logicalXor", "(ZZ)Z"), ([a, b]) => (truthy(a) !== truthy(b) ? 1 : 0));
def(S("java/lang/Float", "isFinite", "(F)Z"), ([x]) => (Number.isFinite(x) ? 1 : 0));
def(S("java/lang/Float", "isInfinite", "(F)Z"), ([x]) => (Math.abs(x as number) === Infinity ? 1 : 0));
def(S("java/lang/Integer", "compareUnsigned", "(II)I"), ([a, b]) => Math.sign(((a as number) >>> 0) - ((b as number) >>> 0)));
def(S("java/lang/Integer", "valueOf", "(Ljava/lang/String;I)Ljava/lang/Integer;"), ([s, r], vm) => box("I", Number(BigInt.asIntN(32, parseLong(vm.str(s), r as number, vm)))));
def(S("java/lang/Long", "valueOf", "(Ljava/lang/String;I)Ljava/lang/Long;"), ([s, r], vm) => box("J", parseLong(vm.str(s), r as number, vm)));
def(S("java/lang/Math", "nextUp", "(F)F"), ([x]) => {
  const f = new Float32Array([x as number]);
  const i = new Int32Array(f.buffer);
  if (Number.isNaN(f[0]) || f[0] === Infinity) return f[0];
  if (f[0] === 0) return 1.4e-45;
  i[0] += f[0] > 0 ? 1 : -1;
  return f[0];
});
// BigInteger (JS bigint)
const BI = "java/math/BigInteger";
const bi = (v: unknown, vm: VM): bigint => (v instanceof JBigInt ? v.v : vm.throwJava("java/lang/NullPointerException", null));
def(S(BI, "valueOf", "(J)Ljava/math/BigInteger;"), ([x]) => new JBigInt(x as bigint));
// String statics
def(S("java/lang/String", "format", "(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;"), ([f, arr], vm) => javaFormat(vm.str(f), arr === null ? [] : items(arr, vm), vm));
def(S("java/lang/String", "format", "(Ljava/util/Locale;Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;"), ([_l, f, arr], vm) => javaFormat(vm.str(f), arr === null ? [] : items(arr, vm), vm));
def(S("java/lang/String", "valueOf", "([CII)Ljava/lang/String;"), ([arr, o, n]) => String.fromCharCode(...((arr as JArray).data as Uint16Array).subarray(o as number, (o as number) + (n as number))));
def(S("java/lang/String", "copyValueOf", "([C)Ljava/lang/String;"), ([arr]) => String.fromCharCode(...((arr as JArray).data as Uint16Array)));
// Loggers (slf4j, log4j, Mojang LogUtils): every mod has one.
const loggerName = (a: unknown[], vm: VM) => (a.length === 0 ? "mod" : a[0] instanceof JClassRef ? a[0].name.replace(/\//g, ".") : vm.str(a[0]));
for (const d of ["(Ljava/lang/String;)Lorg/slf4j/Logger;", "(Ljava/lang/Class;)Lorg/slf4j/Logger;"]) def(S("org/slf4j/LoggerFactory", "getLogger", d), (a, vm) => new JLogger(loggerName(a, vm), "slf4j"));
def(S("com/mojang/logging/LogUtils", "getLogger", "()Lorg/slf4j/Logger;"), () => new JLogger("mod", "slf4j"));
def(S("org/slf4j/MarkerFactory", "getMarker", "(Ljava/lang/String;)Lorg/slf4j/Marker;"), ([n], vm) => markerOf(vm.str(n), "slf4j"));
def(S("org/slf4j/MarkerFactory", "getDetachedMarker", "(Ljava/lang/String;)Lorg/slf4j/Marker;"), ([n], vm) => new JMarker(vm.str(n), "slf4j"));
def(S("org/apache/logging/log4j/MarkerManager", "getMarker", "(Ljava/lang/String;)Lorg/apache/logging/log4j/Marker;"), ([n], vm) => markerOf(vm.str(n), "log4j"));
def(S("org/apache/logging/log4j/MarkerManager", "exists", "(Ljava/lang/String;)Z"), ([n], vm) => (MARKERS.has(`log4j:${vm.str(n)}`) ? 1 : 0));
for (const d of [
  "()Lorg/apache/logging/log4j/Logger;",
  "(Ljava/lang/String;)Lorg/apache/logging/log4j/Logger;",
  "(Ljava/lang/Class;)Lorg/apache/logging/log4j/Logger;",
  "(Ljava/lang/Object;)Lorg/apache/logging/log4j/Logger;",
  // With a MessageFactory (formatting style): the mod's own factory isn't consulted; {} and %s both work.
  "(Ljava/lang/String;Lorg/apache/logging/log4j/message/MessageFactory;)Lorg/apache/logging/log4j/Logger;",
  "(Ljava/lang/Class;Lorg/apache/logging/log4j/message/MessageFactory;)Lorg/apache/logging/log4j/Logger;",
  "(Ljava/lang/Object;Lorg/apache/logging/log4j/message/MessageFactory;)Lorg/apache/logging/log4j/Logger;",
])
  def(S("org/apache/logging/log4j/LogManager", "getLogger", d), (a, vm) => new JLogger(loggerName(a, vm), "log4j"));
def(S("org/apache/logging/log4j/LogManager", "getFormatterLogger", "(Ljava/lang/String;)Lorg/apache/logging/log4j/Logger;"), ([n], vm) => new JLogger(vm.str(n), "log4j"));
const JUL = "java/util/logging/Logger";
const julLoggers = new Map<string, JJulLogger>();
const julLogger = (n: string) => julLoggers.get(n) ?? (julLoggers.set(n, new JJulLogger(n)), julLoggers.get(n)!);
def(S(JUL, "getLogger", "(Ljava/lang/String;)Ljava/util/logging/Logger;"), ([n], vm) => julLogger(vm.str(n)));
def(S(JUL, "getLogger", "(Ljava/lang/String;Ljava/lang/String;)Ljava/util/logging/Logger;"), ([n], vm) => julLogger(vm.str(n)));
def(S(JUL, "getGlobal", "()Ljava/util/logging/Logger;"), () => julLogger("global"));
def(S(JUL, "getAnonymousLogger", "()Ljava/util/logging/Logger;"), () => new JJulLogger(""));
def(S("java/util/logging/Level", "parse", "(Ljava/lang/String;)Ljava/util/logging/Level;"), ([n], vm) => JUL_LEVELS[vm.str(n).toUpperCase()] ?? vm.throwJava("java/lang/IllegalArgumentException", `Bad level "${vm.str(n)}"`));
// java.text.Collator: the browser's locale-aware compare (Intl.Collator), the strength left at the default.
{
  const collator = (_a: unknown[], vm: VM) => {
    const c = new Intl.Collator();
    return new JNativeFn("java/text/Collator", ([x, y]) => (x === null || y === null ? vm.throwJava("java/lang/NullPointerException", null) : Math.sign(c.compare(vm.str(x), vm.str(y)))));
  };
  def(S("java/text/Collator", "getInstance", "()Ljava/text/Collator;"), collator);
  def(S("java/text/Collator", "getInstance", "(Ljava/util/Locale;)Ljava/text/Collator;"), collator);
}
// java.util.HexFormat without delimiters, prefixes or suffixes (the common use: bytes to hex and back).
const HEX_FORMATS = { lower: new JNamedConst("java/util/HexFormat", "lower"), upper: new JNamedConst("java/util/HexFormat", "upper") };
def(S("java/util/HexFormat", "of", "()Ljava/util/HexFormat;"), () => HEX_FORMATS.lower);
def(S("java/util/HexFormat", "isHexDigit", "(I)Z"), ([c]) => (/^[0-9a-fA-F]$/.test(String.fromCharCode(c as number)) ? 1 : 0));
def(S("java/util/HexFormat", "fromHexDigit", "(I)I"), ([c], vm) => { const v = parseInt(String.fromCharCode(c as number), 16); return Number.isNaN(v) ? vm.throwJava("java/lang/NumberFormatException", "not a hex digit") : v; });
def(S("java/util/HexFormat", "fromHexDigits", "(Ljava/lang/CharSequence;)I"), ([t], vm) => parseInt(vm.str(t), 16) | 0);
// java.lang.StackWalker: getCallerClass (mods use it to find which of their classes called a helper).
// Only the interpreted frames are seen (mod code); walk/forEach over frames aren't here.
const STACK_WALKER = new JNamedConst("java/lang/StackWalker", "walker");
for (const d of ["()", "(Ljava/lang/StackWalker$Option;)", "(Ljava/util/Set;)", "(Ljava/util/Set;I)", "([Ljava/lang/StackWalker$Option;)"]) def(S("java/lang/StackWalker", "getInstance", `${d}Ljava/lang/StackWalker;`), () => STACK_WALKER);
// java.time.format.DateTimeFormatter: made at class init by mods that only format dates later (REI).
// Formatting needs java.time's dates, which aren't here: that part says so when it runs.
{
  const DTF = "java/time/format/DateTimeFormatter";
  const fmt = (p: string) => new JNamedConst(DTF, p);
  def(S(DTF, "ofPattern", "(Ljava/lang/String;)Ljava/time/format/DateTimeFormatter;"), ([p], vm) => fmt(vm.str(p)));
  def(S(DTF, "ofPattern", "(Ljava/lang/String;Ljava/util/Locale;)Ljava/time/format/DateTimeFormatter;"), ([p], vm) => fmt(vm.str(p)));
}
// java.net.URLEncoder / URLDecoder (application/x-www-form-urlencoded, UTF-8): string functions only.
{
  const enc = (t: string) => encodeURIComponent(t).replace(/%20/g, "+").replace(/[!'()~]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`).replace(/\*/g, "*");
  const dec = (t: string, vm: VM) => {
    try {
      return decodeURIComponent(t.replace(/\+/g, " "));
    } catch {
      return vm.throwJava("java/lang/IllegalArgumentException", `URLDecoder: illegal escape in ${t}`);
    }
  };
  for (const d of ["(Ljava/lang/String;)", "(Ljava/lang/String;Ljava/lang/String;)", "(Ljava/lang/String;Ljava/nio/charset/Charset;)"]) {
    def(S("java/net/URLEncoder", "encode", `${d}Ljava/lang/String;`), ([t], vm) => enc(vm.str(t)));
    def(S("java/net/URLDecoder", "decode", `${d}Ljava/lang/String;`), ([t], vm) => dec(vm.str(t), vm));
  }
}
// Java 11 null streams (YACL, Dynamic Crosshair): writers and streams that drop or give nothing.
def(S("java/io/Writer", "nullWriter", "()Ljava/io/Writer;"), () => new JWriter(null));
def(S("java/io/OutputStream", "nullOutputStream", "()Ljava/io/OutputStream;"), () => new JOutStream(null));
def(S("java/io/InputStream", "nullInputStream", "()Ljava/io/InputStream;"), () => new JInStream(new Uint8Array()));
def(S("java/io/Reader", "nullReader", "()Ljava/io/Reader;"), () => new JReader(""));
def(S("java/time/LocalDateTime", "now", "()Ljava/time/LocalDateTime;"), () => new JDateTime("java/time/LocalDateTime", new Date()));
def(S("java/time/LocalDate", "now", "()Ljava/time/LocalDate;"), () => { const n = new Date(); return new JDateTime("java/time/LocalDate", new Date(n.getFullYear(), n.getMonth(), n.getDate())); });
def(S("java/time/LocalDate", "of", "(III)Ljava/time/LocalDate;"), ([y, m, d]) => new JDateTime("java/time/LocalDate", new Date(y as number, (m as number) - 1, d as number)));
def(S("java/time/LocalDateTime", "of", "(IIIII)Ljava/time/LocalDateTime;"), ([y, m, d, h, mi]) => new JDateTime("java/time/LocalDateTime", new Date(y as number, (m as number) - 1, d as number, h as number, mi as number)));
def(S("java/time/LocalDateTime", "of", "(IIIIII)Ljava/time/LocalDateTime;"), ([y, m, d, h, mi, sec]) => new JDateTime("java/time/LocalDateTime", new Date(y as number, (m as number) - 1, d as number, h as number, mi as number, sec as number)));
// log4j util Strings (mods call it directly).
{
  const LS = "org/apache/logging/log4j/util/Strings";
  const cs = (v: unknown, vm: VM) => (v === null || v === undefined ? null : vm.str(v));
  def(S(LS, "isEmpty", "(Ljava/lang/CharSequence;)Z"), ([v], vm) => (cs(v, vm) ?? "") === "" ? 1 : 0);
  def(S(LS, "isNotEmpty", "(Ljava/lang/CharSequence;)Z"), ([v], vm) => (cs(v, vm) ?? "") === "" ? 0 : 1);
  def(S(LS, "isBlank", "(Ljava/lang/String;)Z"), ([v], vm) => (cs(v, vm) ?? "").trim() === "" ? 1 : 0);
  def(S(LS, "isNotBlank", "(Ljava/lang/String;)Z"), ([v], vm) => (cs(v, vm) ?? "").trim() === "" ? 0 : 1);
  def(S(LS, "trimToNull", "(Ljava/lang/String;)Ljava/lang/String;"), ([v], vm) => { const t = (cs(v, vm) ?? "").trim(); return t === "" ? null : t; });
  def(S(LS, "quote", "(Ljava/lang/String;)Ljava/lang/String;"), ([v], vm) => `'${cs(v, vm)}'`);
  def(S(LS, "dquote", "(Ljava/lang/String;)Ljava/lang/String;"), ([v], vm) => `"${cs(v, vm)}"`);
}
// ---- commons-lang / commons-io: the parts mods use (the libraries themselves aren't bridged).
const SU = "org/apache/commons/lang3/StringUtils";
const CS = "Ljava/lang/CharSequence;", STR = "Ljava/lang/String;";
const str = (v: unknown, vm: VM): string | null => (v === null || v === undefined ? null : vm.str(v));
const padStr = (s: string | null, n: number, p: string, left: boolean) => (s === null ? null : s.length >= n || !p ? s : left ? p.repeat(Math.ceil((n - s.length) / p.length)).slice(0, n - s.length) + s : s + p.repeat(Math.ceil((n - s.length) / p.length)).slice(0, n - s.length));
for (const [side, left] of [["leftPad", true], ["rightPad", false]] as const) {
  def(S(SU, side, `(${STR}I)${STR}`), ([s, n], vm) => padStr(str(s, vm), n as number, " ", left));
  def(S(SU, side, `(${STR}IC)${STR}`), ([s, n, c], vm) => padStr(str(s, vm), n as number, String.fromCharCode(c as number), left));
  def(S(SU, side, `(${STR}I${STR})${STR}`), ([s, n, p], vm) => padStr(str(s, vm), n as number, str(p, vm) || " ", left));
}
def(S(SU, "repeat", `(${STR}I)${STR}`), ([s, n], vm) => (s === null ? null : vm.str(s).repeat(Math.max(0, n as number))));
def(S(SU, "repeat", `(CI)${STR}`), ([c, n]) => String.fromCharCode(c as number).repeat(Math.max(0, n as number)));
def(S(SU, "isEmpty", `(${CS})Z`), ([s], vm) => (!str(s, vm) ? 1 : 0));
def(S(SU, "isNotEmpty", `(${CS})Z`), ([s], vm) => (str(s, vm) ? 1 : 0));
def(S(SU, "isBlank", `(${CS})Z`), ([s], vm) => (!str(s, vm)?.trim() ? 1 : 0));
def(S(SU, "isNotBlank", `(${CS})Z`), ([s], vm) => (str(s, vm)?.trim() ? 1 : 0));
def(S(SU, "contains", `(${CS}I)Z`), ([s, c], vm) => (str(s, vm)?.includes(String.fromCodePoint(c as number)) ? 1 : 0));
def(S(SU, "contains", `(${CS}${CS})Z`), ([s, t], vm) => (s !== null && t !== null && vm.str(s).includes(vm.str(t)) ? 1 : 0));
def(S(SU, "containsIgnoreCase", `(${CS}${CS})Z`), ([s, t], vm) => (s !== null && t !== null && vm.str(s).toLowerCase().includes(vm.str(t).toLowerCase()) ? 1 : 0));
def(S(SU, "containsNone", `(${CS}${STR})Z`), ([s, cs], vm) => (s === null || cs === null || ![...vm.str(cs)].some((c) => vm.str(s).includes(c)) ? 1 : 0));
def(S(SU, "containsAny", `(${CS}${CS})Z`), ([s, cs], vm) => (s !== null && cs !== null && [...vm.str(cs)].some((c) => vm.str(s).includes(c)) ? 1 : 0));
def(S(SU, "startsWithIgnoreCase", `(${CS}${CS})Z`), ([s, p], vm) => (s !== null && p !== null && vm.str(s).toLowerCase().startsWith(vm.str(p).toLowerCase()) ? 1 : 0));
def(S(SU, "endsWithIgnoreCase", `(${CS}${CS})Z`), ([s, p], vm) => (s !== null && p !== null && vm.str(s).toLowerCase().endsWith(vm.str(p).toLowerCase()) ? 1 : 0));
def(S(SU, "wrap", `(${STR}C)${STR}`), ([s, c], vm) => (s === null || !vm.str(s) || !c ? str(s, vm) : `${String.fromCharCode(c as number)}${vm.str(s)}${String.fromCharCode(c as number)}`));
def(S(SU, "wrap", `(${STR}${STR})${STR}`), ([s, w], vm) => (s === null || !vm.str(s) || !str(w, vm) ? str(s, vm) : `${vm.str(w)}${vm.str(s)}${vm.str(w)}`));
def(S(SU, "capitalize", `(${STR})${STR}`), ([s], vm) => (s === null ? null : vm.str(s).charAt(0).toUpperCase() + vm.str(s).slice(1)));
def(S(SU, "uncapitalize", `(${STR})${STR}`), ([s], vm) => (s === null ? null : vm.str(s).charAt(0).toLowerCase() + vm.str(s).slice(1)));
def(S(SU, "defaultString", `(${STR})${STR}`), ([s], vm) => str(s, vm) ?? "");
def(S(SU, "defaultString", `(${STR}${STR})${STR}`), ([s, d], vm) => str(s, vm) ?? str(d, vm));
def(S(SU, "equals", `(${CS}${CS})Z`), ([a, b], vm) => (str(a, vm) === str(b, vm) ? 1 : 0));
def(S(SU, "equalsIgnoreCase", `(${CS}${CS})Z`), ([a, b], vm) => (str(a, vm)?.toLowerCase() === str(b, vm)?.toLowerCase() ? 1 : 0));
def(S(SU, "trim", `(${STR})${STR}`), ([s], vm) => str(s, vm)?.trim() ?? null);
def(S(SU, "strip", `(${STR})${STR}`), ([s], vm) => str(s, vm)?.trim() ?? null);
def(S(SU, "lowerCase", `(${STR})${STR}`), ([s], vm) => str(s, vm)?.toLowerCase() ?? null);
def(S(SU, "upperCase", `(${STR})${STR}`), ([s], vm) => str(s, vm)?.toUpperCase() ?? null);
def(S(SU, "reverse", `(${STR})${STR}`), ([s], vm) => (s === null ? null : [...vm.str(s)].reverse().join("")));
def(S(SU, "abbreviate", `(${STR}I)${STR}`), ([s, n], vm) => (s === null ? null : vm.str(s).length <= (n as number) ? vm.str(s) : vm.str(s).slice(0, (n as number) - 3) + "..."));
def(S(SU, "countMatches", `(${CS}${CS})I`), ([s, t], vm) => (s === null || !str(t, vm) ? 0 : vm.str(s).split(vm.str(t)).length - 1));
def(S(SU, "isNumeric", `(${CS})Z`), ([s], vm) => (/^\p{Nd}+$/u.test(str(s, vm) ?? "") ? 1 : 0));
def(S(SU, "isAlpha", `(${CS})Z`), ([s], vm) => (/^\p{L}+$/u.test(str(s, vm) ?? "") ? 1 : 0));
for (const [n, f] of [
  ["substringBefore", (s: string, t: string) => (s.indexOf(t) < 0 ? s : s.slice(0, s.indexOf(t)))],
  ["substringAfter", (s: string, t: string) => (s.indexOf(t) < 0 ? "" : s.slice(s.indexOf(t) + t.length))],
  ["substringBeforeLast", (s: string, t: string) => (s.lastIndexOf(t) < 0 ? s : s.slice(0, s.lastIndexOf(t)))],
  ["substringAfterLast", (s: string, t: string) => (s.lastIndexOf(t) < 0 ? "" : s.slice(s.lastIndexOf(t) + t.length))],
  ["removeStart", (s: string, t: string) => (t && s.startsWith(t) ? s.slice(t.length) : s)],
  ["removeEnd", (s: string, t: string) => (t && s.endsWith(t) ? s.slice(0, -t.length) : s)],
] as const)
  def(S(SU, n, `(${STR}${STR})${STR}`), ([s, t], vm) => (s === null ? null : f(vm.str(s), str(t, vm) ?? "")));
def(S(SU, "join", `([Ljava/lang/Object;${STR})${STR}`), ([arr, sep], vm) => (arr === null ? null : items(arr, vm).map((x) => (x === null ? "" : vm.str(x))).join(str(sep, vm) ?? "")));
def(S(SU, "join", `(Ljava/lang/Iterable;${STR})${STR}`), ([it, sep], vm) => (it === null ? null : items(it, vm).map((x) => (x === null ? "" : vm.str(x))).join(str(sep, vm) ?? "")));
def(S("org/apache/commons/lang3/text/WordUtils", "capitalize", `(${STR})${STR}`), ([s], vm) => (s === null ? null : vm.str(s).replace(/(^|\s)(\S)/g, (_m, a: string, b: string) => a + b.toUpperCase())));
def(S("org/apache/commons/text/WordUtils", "capitalize", `(${STR})${STR}`), ([s], vm) => (s === null ? null : vm.str(s).replace(/(^|\s)(\S)/g, (_m, a: string, b: string) => a + b.toUpperCase())));
def(S("org/apache/commons/lang3/RandomStringUtils", "random", `(I${STR})${STR}`), ([n, chars], vm) => {
  const cs = [...vm.str(chars)];
  return Array.from({ length: n as number }, () => cs[Math.floor(Math.random() * cs.length)]).join("");
});
def(S("org/apache/commons/lang3/RandomStringUtils", "randomAlphanumeric", `(I)${STR}`), ([n]) => Array.from({ length: n as number }, () => "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789"[Math.floor(Math.random() * 62)]).join(""));
// commons-lang3 Validate: the checks throw what the library throws.
{
  const V = "org/apache/commons/lang3/Validate";
  const O = "Ljava/lang/Object;";
  const fmt = (m: unknown, a: unknown, vm: VM) => {
    let msg = m === null || m === undefined ? "" : vm.str(m);
    const xs = a instanceof JArray ? Array.from(a.data as ArrayLike<unknown>) : [];
    let i = 0;
    msg = msg.replace(/%s/g, () => (i < xs.length ? vm.str(xs[i++]) : "%s"));
    return msg;
  };
  def(S(V, "notNull", `(${O})${O}`), ([o], vm) => (o === null ? vm.throwJava("java/lang/NullPointerException", "The validated object is null") : o));
  def(S(V, "notNull", `(${O}${STR}[${O})${O}`), ([o, m, a], vm) => (o === null ? vm.throwJava("java/lang/NullPointerException", fmt(m, a, vm)) : o));
  def(S(V, "isTrue", "(Z)V"), ([b], vm) => (b ? undefined : vm.throwJava("java/lang/IllegalArgumentException", "The validated expression is false")));
  def(S(V, "isTrue", `(Z${STR}[${O})V`), ([b, m, a], vm) => (b ? undefined : vm.throwJava("java/lang/IllegalArgumentException", fmt(m, a, vm))));
  def(S(V, "isTrue", `(Z${STR}J)V`), ([b, m, x], vm) => (b ? undefined : vm.throwJava("java/lang/IllegalArgumentException", vm.str(m).replace("%s", String(x)))));
  def(S(V, "validState", "(Z)V"), ([b], vm) => (b ? undefined : vm.throwJava("java/lang/IllegalStateException", "The validated state is false")));
  def(S(V, "validState", `(Z${STR}[${O})V`), ([b, m, a], vm) => (b ? undefined : vm.throwJava("java/lang/IllegalStateException", fmt(m, a, vm))));
  def(S(V, "notEmpty", `(${CS})${CS}`), ([o], vm) => (o === null ? vm.throwJava("java/lang/NullPointerException", "The validated character sequence is empty") : vm.str(o) === "" ? vm.throwJava("java/lang/IllegalArgumentException", "The validated character sequence is empty") : o));
  def(S(V, "notBlank", `(${CS})${CS}`), ([o], vm) => (o === null ? vm.throwJava("java/lang/NullPointerException", "The validated character sequence is blank") : vm.str(o).trim() === "" ? vm.throwJava("java/lang/IllegalArgumentException", "The validated character sequence is blank") : o));
}
const AU = "org/apache/commons/lang3/ArrayUtils";
for (const [p, w] of [["D", "Double"], ["F", "Float"], ["I", "Integer"], ["J", "Long"], ["Z", "Boolean"], ["S", "Short"], ["B", "Byte"], ["C", "Character"]] as const) {
  def(S(AU, "toObject", `([${p})[Ljava/lang/${w};`), ([arr]) => (arr === null ? null : new JArray(`[Ljava/lang/${w};`, Array.from((arr as JArray).data as ArrayLike<unknown>, (x) => box(p, x)))));
  def(S(AU, "toPrimitive", `([Ljava/lang/${w};)[${p}`), ([arr], vm) => {
    if (arr === null) return null;
    const xs = items(arr, vm).map((x) => (x instanceof JBox ? x.v : vm.throwJava("java/lang/NullPointerException", null)));
    const T = { D: Float64Array, F: Float32Array, I: Int32Array, J: BigInt64Array, Z: Int8Array, S: Int16Array, B: Int8Array, C: Uint16Array }[p];
    return new JArray(`[${p}`, (T as unknown as { from(x: unknown[]): never }).from(xs));
  });
}
def(S(AU, "isEmpty", "([Ljava/lang/Object;)Z"), ([arr]) => (arr === null || (arr as JArray).length === 0 ? 1 : 0));
def(S(AU, "contains", "([Ljava/lang/Object;Ljava/lang/Object;)Z"), ([arr, x], vm) => (arr !== null && items(arr, vm).some((y) => eqN(y, x, vm)) ? 1 : 0));
def(S("org/apache/commons/lang3/exception/ExceptionUtils", "getStackTrace", `(Ljava/lang/Throwable;)${STR}`), ([t], vm) => `${vm.str(t)}\n`);
def(S("org/apache/commons/lang3/exception/ExceptionUtils", "getMessage", `(Ljava/lang/Throwable;)${STR}`), ([t], vm) => (t === null ? "" : vm.str(t)));
for (const [n, d] of [["of", "(Ljava/lang/Object;Ljava/lang/Object;)Lorg/apache/commons/lang3/tuple/Pair;"], ["of", "(Ljava/lang/Object;Ljava/lang/Object;)Lorg/apache/commons/lang3/tuple/ImmutablePair;"]] as const) {
  def(S("org/apache/commons/lang3/tuple/Pair", n, d), ([l, r]) => new JPair(l, r));
  def(S("org/apache/commons/lang3/tuple/ImmutablePair", n, d), ([l, r]) => new JPair(l, r));
}
const FU = "org/apache/commons/io/FilenameUtils";
const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\")) + 1);
def(S(FU, "getName", `(${STR})${STR}`), ([p], vm) => (p === null ? null : baseName(vm.str(p))));
def(S(FU, "getExtension", `(${STR})${STR}`), ([p], vm) => {
  if (p === null) return null;
  const n = baseName(vm.str(p));
  return n.lastIndexOf(".") < 0 ? "" : n.slice(n.lastIndexOf(".") + 1);
});
def(S(FU, "getBaseName", `(${STR})${STR}`), ([p], vm) => {
  if (p === null) return null;
  const n = baseName(vm.str(p));
  return n.lastIndexOf(".") < 0 ? n : n.slice(0, n.lastIndexOf("."));
});
def(S(FU, "removeExtension", `(${STR})${STR}`), ([p], vm) => {
  if (p === null) return null;
  const s = vm.str(p);
  const dot = s.lastIndexOf("."), sep = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  return dot > sep ? s.slice(0, dot) : s;
});
const EU = "org/apache/commons/lang3/EnumUtils";
const enumNames = (c: unknown, vm: VM): string[] => {
  const info = c instanceof JClassRef ? vm.classInfo?.(c.name) : null;
  return (info?.values ?? []).map((v) => String((v as JObject).fields.get("@name")));
};
def(S(EU, "isValidEnum", `(Ljava/lang/Class;${STR})Z`), ([c, n], vm) => (n !== null && enumNames(c, vm).includes(vm.str(n)) ? 1 : 0));
def(S(EU, "isValidEnumIgnoreCase", `(Ljava/lang/Class;${STR})Z`), ([c, n], vm) => (n !== null && enumNames(c, vm).some((x) => x.toLowerCase() === vm.str(n).toLowerCase()) ? 1 : 0));
def(S(EU, "getEnum", `(Ljava/lang/Class;${STR})Ljava/lang/Enum;`), ([c, n], vm) => {
  const info = c instanceof JClassRef ? vm.classInfo?.(c.name) : null;
  return (info?.values ?? []).find((v) => n !== null && (v as JObject).fields.get("@name") === vm.str(n)) ?? null;
});

// java.util.EnumSet: a linked set in declaration order (mod enums: classInfo values; game enums: the
// build's constants). Notenoughanimations' setup used EnumSet.of (run 47835564290).
const ES = "java/util/EnumSet";
const enumValues = (c: unknown, vm: VM): unknown[] => {
  if (!(c instanceof JClassRef)) return [];
  const info = vm.classInfo?.(c.name);
  if (info?.values) return [...info.values];
  return vm.gameEnumConstants?.(c.name) ?? [];
};
const enumSet = (xs: unknown[], vm: VM) => newSet("linked", xs, vm);
def(S(ES, "noneOf", "(Ljava/lang/Class;)Ljava/util/EnumSet;"), (_a, vm) => enumSet([], vm));
def(S(ES, "allOf", "(Ljava/lang/Class;)Ljava/util/EnumSet;"), ([c], vm) => enumSet(enumValues(c, vm), vm));
def(S(ES, "of", "(Ljava/lang/Enum;)Ljava/util/EnumSet;"), (a, vm) => enumSet(a, vm));
def(S(ES, "of", "(Ljava/lang/Enum;Ljava/lang/Enum;)Ljava/util/EnumSet;"), (a, vm) => enumSet(a, vm));
def(S(ES, "of", "(Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;)Ljava/util/EnumSet;"), (a, vm) => enumSet(a, vm));
def(S(ES, "of", "(Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;)Ljava/util/EnumSet;"), (a, vm) => enumSet(a, vm));
def(S(ES, "of", "(Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;Ljava/lang/Enum;)Ljava/util/EnumSet;"), (a, vm) => enumSet(a, vm));
def(S(ES, "of", "(Ljava/lang/Enum;[Ljava/lang/Enum;)Ljava/util/EnumSet;"), ([first, rest], vm) => enumSet([first, ...(rest instanceof JArray ? (rest.data as unknown[]) : [])], vm));
def(S(ES, "copyOf", "(Ljava/util/Collection;)Ljava/util/EnumSet;"), ([c], vm) => enumSet(items(c, vm), vm));
def(S(ES, "copyOf", "(Ljava/util/EnumSet;)Ljava/util/EnumSet;"), ([c], vm) => enumSet(items(c, vm), vm));
def(S(ES, "range", "(Ljava/lang/Enum;Ljava/lang/Enum;)Ljava/util/EnumSet;"), ([from, to], vm) => {
  const all = enumValues(new JClassRef(from instanceof JObject ? (from.cls.superName === "java/lang/Enum" ? from.cls.name : (from.cls.superName as string)) : from instanceof HostRef ? from.cls : ""), vm);
  const i = all.indexOf(from), j = all.indexOf(to);
  return enumSet(i >= 0 && j >= i ? all.slice(i, j + 1) : [from, to], vm);
});
def(S(ES, "complementOf", "(Ljava/util/EnumSet;)Ljava/util/EnumSet;"), ([s], vm) => {
  const have = items(s, vm);
  const first = have[0];
  if (first === undefined) return enumSet([], vm); // Java knows the type from an empty set; this can't
  const all = enumValues(new JClassRef(first instanceof JObject ? (first.cls.superName === "java/lang/Enum" ? first.cls.name : (first.cls.superName as string)) : first instanceof HostRef ? first.cls : ""), vm);
  return enumSet(all.filter((x) => !have.includes(x)), vm);
});

/** Members the class library provides for libraries the build doesn't bridge (the scanner asks). */
const EMULATED_VIRTUAL: Record<string, string[]> = {
  "org/apache/commons/lang3/tuple/Pair": ["getLeft", "getRight", "getKey", "getValue", "toString", "equals", "hashCode"],
  "org/apache/commons/lang3/tuple/ImmutablePair": ["getLeft", "getRight", "getKey", "getValue", "toString", "equals", "hashCode"],
  "org/apache/commons/lang3/mutable/MutableObject": ["get", "getValue", "setValue", "toString", "equals", "hashCode"],
};
EMULATED_VIRTUAL["java/util/Random"] = ["nextInt", "nextLong", "nextBoolean", "nextFloat", "nextDouble", "nextGaussian", "setSeed", "nextBytes"];
EMULATED_VIRTUAL["java/util/concurrent/ThreadLocalRandom"] = EMULATED_VIRTUAL["java/util/Random"];
for (const [k, v] of EMULATED_VIRTUAL_LATE) EMULATED_VIRTUAL[k] = v;
EMULATED_VIRTUAL[TFB] = ["setNameFormat", "setDaemon", "setPriority", "setUncaughtExceptionHandler", "setThreadFactory", "build"];
EMULATED_VIRTUAL["java/util/Properties"] = ["getProperty", "setProperty", "stringPropertyNames", "load", "store", "get", "put", "containsKey", "remove", "keySet", "entrySet", "isEmpty", "size"];
const EMULATED_CTORS = new Set([`${TFB}()V`, "java/util/Properties()V", "java/util/Properties(Ljava/util/Properties;)V", "java/util/Random()V", "java/util/Random(J)V", "java/util/EnumMap(Ljava/lang/Class;)V", "org/apache/commons/lang3/mutable/MutableObject()V", "org/apache/commons/lang3/mutable/MutableObject(Ljava/lang/Object;)V", "org/apache/commons/lang3/tuple/ImmutablePair(Ljava/lang/Object;Ljava/lang/Object;)V"]);
/** PriorityQueue (a JList with pq): stable sort by its comparator, least first. */
export function pqSort(q: JList, vm: VM): void {
  if (q.pq) q.items.sort(cmpWith(vm, q.pq.cmp));
}

export function utilProvides(owner: string, name: string, desc: string): boolean {
  if (`${owner}.${name}${desc}` in STATIC) return true;
  if (name === "<init>") return EMULATED_CTORS.has(`${owner}${desc}`);
  return EMULATED_VIRTUAL[owner]?.includes(name) ?? false;
}
const eqN = (a: unknown, b: unknown, vm: VM) => (a === null || a === undefined ? b === null || b === undefined : javaEquals(a, b, vm));

// ---- java.util.concurrent, single-threaded: executors run tasks at once; futures are finished.
const EX = "java/util/concurrent/Executors";
for (const [n, d] of [
  ["newSingleThreadExecutor", "()Ljava/util/concurrent/ExecutorService;"],
  ["newSingleThreadExecutor", "(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;"],
  ["newFixedThreadPool", "(I)Ljava/util/concurrent/ExecutorService;"],
  ["newFixedThreadPool", "(ILjava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;"],
  ["newCachedThreadPool", "()Ljava/util/concurrent/ExecutorService;"],
  ["newWorkStealingPool", "()Ljava/util/concurrent/ExecutorService;"],
  ["newVirtualThreadPerTaskExecutor", "()Ljava/util/concurrent/ExecutorService;"],
  ["newSingleThreadScheduledExecutor", "()Ljava/util/concurrent/ScheduledExecutorService;"],
  ["newSingleThreadScheduledExecutor", "(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ScheduledExecutorService;"],
  ["newScheduledThreadPool", "(I)Ljava/util/concurrent/ScheduledExecutorService;"],
  ["newScheduledThreadPool", "(ILjava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ScheduledExecutorService;"],
  ["newThreadPerTaskExecutor", "(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;"],
  ["newWorkStealingPool", "(I)Ljava/util/concurrent/ExecutorService;"],
  ["newCachedThreadPool", "(Ljava/util/concurrent/ThreadFactory;)Ljava/util/concurrent/ExecutorService;"],
] as const)
  def(S(EX, n, d), () => new JExecutor());
// (Executors here ignore thread factories; a mod that makes a thread with one gets a Thread whose
// start() runs the task at once, as threads.ts does.)
def(S(EX, "defaultThreadFactory", "()Ljava/util/concurrent/ThreadFactory;"), () => new JNativeFn("java/util/concurrent/ThreadFactory", ([r]) => new JThread("pool-1-thread-1", r)));
const CF = "java/util/concurrent/CompletableFuture";
const runNow = (vm: VM, fn: unknown, kind: keyof typeof SAM): JFuture => {
  try {
    return new JFuture(call(vm, fn, kind, []));
  } catch (e) {
    if (e instanceof HostError) throw e; // engine errors (budget, security) stay strikes
    return new JFuture(null, e);
  }
};
for (const d of ["(Ljava/lang/Runnable;)Ljava/util/concurrent/CompletableFuture;", "(Ljava/lang/Runnable;Ljava/util/concurrent/Executor;)Ljava/util/concurrent/CompletableFuture;"]) def(S(CF, "runAsync", d), ([r], vm) => runNow(vm, r, "Runnable"));
for (const d of ["(Ljava/util/function/Supplier;)Ljava/util/concurrent/CompletableFuture;", "(Ljava/util/function/Supplier;Ljava/util/concurrent/Executor;)Ljava/util/concurrent/CompletableFuture;"]) def(S(CF, "supplyAsync", d), ([f], vm) => runNow(vm, f, "Supplier"));
def(S(CF, "completedFuture", "(Ljava/lang/Object;)Ljava/util/concurrent/CompletableFuture;"), ([v]) => new JFuture(v));
def(S(CF, "allOf", "([Ljava/util/concurrent/CompletableFuture;)Ljava/util/concurrent/CompletableFuture;"), () => new JFuture(null));

// System properties: fixed, harmless values (nothing about the device or the player).
const PROPS: Record<string, string> = {
  "line.separator": "\n",
  "file.separator": "/",
  "path.separator": ":",
  "java.version": "25",
  "java.specification.version": "25",
  "java.vendor": "Eaglercraft Live Mods",
  "os.name": "Browser",
  "os.arch": "wasm",
  "user.dir": "/",
  "user.home": "/",
  "java.io.tmpdir": "/tmp",
  "file.encoding": "UTF-8",
  "user.language": "en",
  // No desktop UI here: AWT/Swing calls throw HeadlessException (interp.ts headless()).
  "java.awt.headless": "true",
};
// Properties mods set (MidnightLib sets java.awt.headless): kept in the page, read back by mods; the
// fixed ones above don't change.
const SET_PROPS = new Map<string, string>();
const prop = (k: string): string | null => (Object.hasOwn(PROPS, k) ? PROPS[k] : (SET_PROPS.get(k) ?? null));
def(S("java/lang/System", "getProperty", "(Ljava/lang/String;)Ljava/lang/String;"), ([k], vm) => prop(vm.str(k)));
def(S("java/lang/System", "getProperty", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;"), ([k, d], vm) => prop(vm.str(k)) ?? d);
def(S("java/lang/System", "setProperty", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;"), ([k, v], vm) => {
  const key = vm.str(k);
  const old = prop(key);
  if (!Object.hasOwn(PROPS, key)) SET_PROPS.set(key, vm.str(v));
  return old;
});
def(S("java/lang/System", "clearProperty", "(Ljava/lang/String;)Ljava/lang/String;"), ([k], vm) => {
  const key = vm.str(k);
  const old = prop(key);
  SET_PROPS.delete(key);
  return old;
});
def(S("java/lang/Boolean", "getBoolean", "(Ljava/lang/String;)Z"), ([k], vm) => (prop(vm.str(k))?.toLowerCase() === "true" ? 1 : 0));
def(S("java/lang/Integer", "getInteger", "(Ljava/lang/String;I)Ljava/lang/Integer;"), ([, d]) => box("I", d));
// Charsets, Locale, UUID, Pattern
def(S("java/nio/charset/Charset", "forName", "(Ljava/lang/String;)Ljava/nio/charset/Charset;"), ([n], vm) => charsetFor(vm.str(n), vm));
def(S("java/nio/charset/Charset", "defaultCharset", "()Ljava/nio/charset/Charset;"), () => new JCharset("UTF-8"));
def(S("java/util/Locale", "getDefault", "()Ljava/util/Locale;"), () => new JLocale("en_US"));
def(S("java/util/UUID", "randomUUID", "()Ljava/util/UUID;"), () => {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
  return new JUuid(BigInt.asIntN(64, BigInt(`0x${hex.slice(0, 16)}`)), BigInt.asIntN(64, BigInt(`0x${hex.slice(16)}`)));
});
def(S("java/util/UUID", "fromString", "(Ljava/lang/String;)Ljava/util/UUID;"), ([s], vm) => {
  const t = vm.str(s);
  if (!/^[0-9a-fA-F]{1,8}-[0-9a-fA-F]{1,4}-[0-9a-fA-F]{1,4}-[0-9a-fA-F]{1,4}-[0-9a-fA-F]{1,12}$/.test(t)) vm.throwJava("java/lang/IllegalArgumentException", `Invalid UUID string: ${t}`);
  const [a, b, c, d, e] = t.split("-").map((x) => BigInt(`0x${x}`));
  return new JUuid(BigInt.asIntN(64, (a << 32n) | (b << 16n) | c), BigInt.asIntN(64, (d << 48n) | e));
});
def(S("java/util/UUID", "nameUUIDFromBytes", "([B)Ljava/util/UUID;"), () => NOT_UTIL);
def(S("java/util/regex/Pattern", "compile", "(Ljava/lang/String;)Ljava/util/regex/Pattern;"), ([s], vm) => newPattern(vm.str(s), 0, vm));
def(S("java/util/regex/Pattern", "compile", "(Ljava/lang/String;I)Ljava/util/regex/Pattern;"), ([s, f], vm) => newPattern(vm.str(s), f as number, vm));
def(S("java/util/regex/Pattern", "matches", "(Ljava/lang/String;Ljava/lang/CharSequence;)Z"), ([r, s], vm) => (wholeMatch(newPattern(vm.str(r), 0, vm), vm.str(s)) ? 1 : 0));
def(S("java/util/regex/Pattern", "quote", "(Ljava/lang/String;)Ljava/lang/String;"), ([s], vm) => `\\Q${vm.str(s)}\\E`);
def(S("java/util/regex/Matcher", "quoteReplacement", "(Ljava/lang/String;)Ljava/lang/String;"), ([s], vm) => vm.str(s).replace(/[\\$]/g, (c) => `\\${c}`));

// Random, primitive optionals, synchronized wrappers (single-threaded: the collection itself).
def(S("java/util/concurrent/ThreadLocalRandom", "current", "()Ljava/util/concurrent/ThreadLocalRandom;"), () => new JRandom(randomSeed()));
for (const [o, p] of [["java/util/OptionalInt", "I"], ["java/util/OptionalLong", "J"], ["java/util/OptionalDouble", "D"]] as const) {
  def(S(o, "empty", `()L${o};`), () => new JOptionalPrim(p, null));
  def(S(o, "of", `(${p})L${o};`), ([v]) => new JOptionalPrim(p, v as number | bigint));
}
for (const t of ["Map", "List", "Set", "Collection", "SortedMap", "SortedSet", "NavigableMap"]) def(S(C, `synchronized${t}`, `(Ljava/util/${t};)Ljava/util/${t};`), ([c]) => c);
def(S(C, "newSetFromMap", "(Ljava/util/Map;)Ljava/util/Set;"), () => new JSet("linked"));

/** Elements of any Java Iterable (a mod list, a set, a game collection). */
function iterItems(v: unknown, vm: VM): unknown[] {
  if (v instanceof JList) return [...v.items];
  const call = (o: unknown, owner: string, name: string, desc: string) => (vm.invokeVirtual ? vm.invokeVirtual(owner, name, desc, o, []) : vm.callVirtual(o, name, desc, []));
  const it = call(v, "java/lang/Iterable", "iterator", "()Ljava/util/Iterator;");
  const out: unknown[] = [];
  while (call(it, "java/util/Iterator", "hasNext", "()Z")) out.push(call(it, "java/util/Iterator", "next", "()Ljava/lang/Object;"));
  return out;
}

// Guava's collection factories: made here, so mod objects can go in them (a game-made Java map can
// only hold game objects; run 47113143610: Cloth Config's categories in Maps.newLinkedHashMap()).
{
  const G = "com/google/common/collect/";
  const items = (v: unknown, vm: VM): unknown[] => (v instanceof JArray ? [...(v.data as unknown[])] : v === null || v === undefined ? [] : [...iterItems(v, vm)]);
  for (const [cls, name, ret] of [["Lists", "newArrayList", "Ljava/util/ArrayList;"], ["Lists", "newLinkedList", "Ljava/util/LinkedList;"], ["Lists", "newCopyOnWriteArrayList", "Ljava/util/concurrent/CopyOnWriteArrayList;"]] as const) {
    def(S(G + cls, name, `()${ret}`), () => list([]));
    def(S(G + cls, name, `(Ljava/lang/Iterable;)${ret}`), ([c], vm) => list(items(c, vm)));
  }
  def(S(G + "Lists", "newArrayList", "([Ljava/lang/Object;)Ljava/util/ArrayList;"), ([a], vm) => list(items(a, vm)));
  def(S(G + "Lists", "newArrayListWithCapacity", "(I)Ljava/util/ArrayList;"), () => list([]));
  def(S(G + "Lists", "newArrayListWithExpectedSize", "(I)Ljava/util/ArrayList;"), () => list([]));
  for (const [name, ret] of [["newHashMap", "Ljava/util/HashMap;"], ["newLinkedHashMap", "Ljava/util/LinkedHashMap;"], ["newConcurrentMap", "Ljava/util/concurrent/ConcurrentMap;"], ["newIdentityHashMap", "Ljava/util/IdentityHashMap;"]] as const) def(S(G + "Maps", name, `()${ret}`), () => new JMap());
  def(S(G + "Maps", "newHashMapWithExpectedSize", "(I)Ljava/util/HashMap;"), () => new JMap());
  // Queues: one thread here, so every queue kind is the array-backed list ArrayDeque uses.
  for (const [name, ret] of [["newConcurrentLinkedQueue", "Ljava/util/concurrent/ConcurrentLinkedQueue;"], ["newArrayDeque", "Ljava/util/ArrayDeque;"], ["newLinkedBlockingQueue", "Ljava/util/concurrent/LinkedBlockingQueue;"], ["newLinkedBlockingDeque", "Ljava/util/concurrent/LinkedBlockingDeque;"], ["newConcurrentLinkedDeque", "Ljava/util/concurrent/ConcurrentLinkedDeque;"]] as const) {
    def(S(G + "Queues", name, `()${ret}`), () => list([]));
    def(S(G + "Queues", name, `(Ljava/lang/Iterable;)${ret}`), ([c], vm) => list(items(c, vm)));
  }
  def(S(G + "Maps", "newLinkedHashMapWithExpectedSize", "(I)Ljava/util/LinkedHashMap;"), () => new JMap());
  for (const [name, kind, ret] of [["newHashSet", "hash", "Ljava/util/HashSet;"], ["newLinkedHashSet", "linked", "Ljava/util/LinkedHashSet;"]] as const) {
    def(S(G + "Sets", name, `()${ret}`), () => new JSet(kind));
    def(S(G + "Sets", name, `(Ljava/lang/Iterable;)${ret}`), ([c], vm) => newSet(kind, items(c, vm), vm));
  }
  def(S(G + "Sets", "newHashSet", "([Ljava/lang/Object;)Ljava/util/HashSet;"), ([a], vm) => newSet("hash", items(a, vm), vm));
  def(S(G + "Sets", "newConcurrentHashSet", "()Ljava/util/Set;"), () => new JSet("hash"));
  // Identity sets: mod objects compare by identity here unless they override equals (Puzzles Lib's event registry).
  def(S(G + "Sets", "newIdentityHashSet", "()Ljava/util/Set;"), () => new JSet("hash"));
  def(S(G + "ImmutableList", "toImmutableList", "()Ljava/util/stream/Collector;"), () => new JCollector("toUnmodifiableList", []));
  def(S(G + "ImmutableSet", "toImmutableSet", "()Ljava/util/stream/Collector;"), () => new JCollector("toUnmodifiableSet", []));
}
// Guava Predicates: functions made here (Shoulder Surfing).
{
  const P = "com/google/common/base/Predicates";
  const PR = "com/google/common/base/Predicate";
  def(S(P, "alwaysTrue", `()L${PR};`), () => new JNativeFn(PR, () => 1));
  def(S(P, "alwaysFalse", `()L${PR};`), () => new JNativeFn(PR, () => 0));
  def(S(P, "isNull", `()L${PR};`), () => new JNativeFn(PR, ([x]) => (x === null || x === undefined ? 1 : 0)));
  def(S(P, "notNull", `()L${PR};`), () => new JNativeFn(PR, ([x]) => (x === null || x === undefined ? 0 : 1)));
  def(S(P, "not", `(L${PR};)L${PR};`), ([p], vm) => new JNativeFn(PR, ([x]) => (truthy(vm.callVirtual(p, "apply", "(Ljava/lang/Object;)Z", [x])) ? 0 : 1)));
  def(S(P, "equalTo", `(Ljava/lang/Object;)L${PR};`), ([t], vm) => new JNativeFn(PR, ([x]) => ((t === null ? x === null : javaEquals(t, x, vm)) ? 1 : 0)));
}
// commons-lang3 BooleanUtils / IntStreams (Architectury, Lootr): a null Boolean is neither true nor false.
{
  const B = "org/apache/commons/lang3/BooleanUtils";
  const bv = (x: unknown): 0 | 1 | null => (x === null || x === undefined ? null : Number(x instanceof JBox ? x.v : x) ? 1 : 0);
  def(S(B, "isTrue", "(Ljava/lang/Boolean;)Z"), ([x]) => (bv(x) === 1 ? 1 : 0));
  def(S(B, "isFalse", "(Ljava/lang/Boolean;)Z"), ([x]) => (bv(x) === 0 ? 1 : 0));
  def(S(B, "isNotTrue", "(Ljava/lang/Boolean;)Z"), ([x]) => (bv(x) === 1 ? 0 : 1));
  def(S(B, "isNotFalse", "(Ljava/lang/Boolean;)Z"), ([x]) => (bv(x) === 0 ? 0 : 1));
  def(S(B, "toBoolean", "(Ljava/lang/Boolean;)Z"), ([x]) => (bv(x) === 1 ? 1 : 0));
  def(S(B, "toBooleanDefaultIfNull", "(Ljava/lang/Boolean;Z)Z"), ([x, d]) => (bv(x) ?? (truthy(d) ? 1 : 0)));
  def(S(B, "negate", "(Ljava/lang/Boolean;)Ljava/lang/Boolean;"), ([x]) => (bv(x) === null ? null : box("Z", bv(x) ? 0 : 1)));
  const IS2 = "org/apache/commons/lang3/stream/IntStreams";
  def(S(IS2, "range", "(I)Ljava/util/stream/IntStream;"), ([n]) => new JStream(rangeOf(0, n as number), "I"));
  def(S(IS2, "rangeClosed", "(I)Ljava/util/stream/IntStream;"), ([n]) => new JStream(rangeOf(0, (n as number) + 1), "I"));
}
// Validate.notEmpty for collections, maps and arrays (Friends&Foes, Do a Barrel Roll, CWB).
{
  const V = "org/apache/commons/lang3/Validate";
  const O = "Ljava/lang/Object;";
  const fmt = (m: unknown, a: unknown, vm: VM) => {
    let i = 0;
    const xs = a instanceof JArray ? Array.from(a.data as ArrayLike<unknown>) : [];
    return (m === null || m === undefined ? "" : vm.str(m)).replace(/%s/g, () => (i < xs.length ? vm.str(xs[i++]) : "%s"));
  };
  const size = (o: unknown, vm: VM) => (o instanceof JArray ? (o.data as ArrayLike<unknown>).length : Number(vm.callVirtual(o, "size", "()I", [])));
  for (const [t, what] of [["Ljava/util/Collection;", "collection"], ["Ljava/util/Map;", "map"], [`[${O}`, "array"]] as const) {
    const check = (o: unknown, msg: (() => string) | null, vm: VM) => {
      if (o === null || o === undefined) vm.throwJava("java/lang/NullPointerException", msg ? msg() : `The validated ${what} is empty`);
      if (size(o, vm) === 0) vm.throwJava("java/lang/IllegalArgumentException", msg ? msg() : `The validated ${what} is empty`);
      return o;
    };
    def(S(V, "notEmpty", `(${t})${t}`), ([o], vm) => check(o, null, vm));
    def(S(V, "notEmpty", `(${t}Ljava/lang/String;[${O})${t}`), ([o, m, a], vm) => check(o, () => fmt(m, a, vm), vm));
  }
  def(S(V, "notEmpty", "(Ljava/lang/CharSequence;Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/CharSequence;"), ([o, m, a], vm) => {
    if (o === null || o === undefined) vm.throwJava("java/lang/NullPointerException", fmt(m, a, vm));
    if (vm.str(o) === "") vm.throwJava("java/lang/IllegalArgumentException", fmt(m, a, vm));
    return o;
  });
}
// Map.ofEntries (Carpet, Naturalist): an immutable map of the entries, in order.
def(S("java/util/Map", "ofEntries", "([Ljava/util/Map$Entry;)Ljava/util/Map;"), ([arr], vm) =>
  mapOf(
    items(arr, vm).map((e) => [vm.callVirtual(e, "getKey", "()Ljava/lang/Object;", []), vm.callVirtual(e, "getValue", "()Ljava/lang/Object;", [])] as [unknown, unknown]),
    vm,
    true,
  ),
);

/** Whether a static method key ("owner.name(desc)") is provided here (tools/mod-refs.ts coverage). */
export const utilHasStatic = (key: string): boolean => Object.hasOwn(STATIC, key);

export function utilInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const f = STATIC[`${owner}.${name}${desc}`];
  return f ? f(args, vm) : NOT_UTIL;
}

const PRIM_REFS: Record<string, JClassRef> = {};
const PRIM_TYPE: Record<string, string> = { "java/lang/Void": "void", "java/lang/Integer": "int", "java/lang/Long": "long", "java/lang/Boolean": "boolean", "java/lang/Byte": "byte", "java/lang/Short": "short", "java/lang/Character": "char", "java/lang/Float": "float", "java/lang/Double": "double" };

/** int.class etc. (the same object as Integer.TYPE); owner is the box class. */
export function primTypeRef(boxOwner: string): JClassRef | null {
  return Object.hasOwn(PRIM_TYPE, boxOwner) ? (PRIM_REFS[boxOwner] ??= new JClassRef(PRIM_TYPE[boxOwner])) : null;
}

const LOG4J_LEVELS: Record<string, JNamedConst> = {};
const EMPTY_COLLS: Record<string, unknown> = {};
const WALKER_OPTIONS: Record<string, JNamedConst> = {};
const DATE_FORMATS: Record<string, JNamedConst> = {};
export function utilGetStatic(owner: string, name: string): unknown {
  if (owner === "java/util/logging/Level") return Object.hasOwn(JUL_LEVELS, name) ? JUL_LEVELS[name] : NOT_UTIL;
  if (owner === "java/time/format/DateTimeFormatter" && /^(ISO_[A-Z_]+|BASIC_ISO_DATE|RFC_1123_DATE_TIME)$/.test(name)) return (DATE_FORMATS[name] ??= new JNamedConst(owner, name));
  if (owner === "java/lang/StackWalker$Option") return ["RETAIN_CLASS_REFERENCE", "SHOW_REFLECT_FRAMES", "SHOW_HIDDEN_FRAMES"].includes(name) ? (WALKER_OPTIONS[name] ??= new JNamedConst(owner, name)) : NOT_UTIL;
  if (owner === "org/apache/logging/log4j/Level") return ["OFF", "FATAL", "ERROR", "WARN", "INFO", "DEBUG", "TRACE", "ALL"].includes(name) ? (LOG4J_LEVELS[name] ??= new JNamedConst(owner, name)) : NOT_UTIL;
  if (owner === "java/util/Collections" && (name === "EMPTY_LIST" || name === "EMPTY_SET" || name === "EMPTY_MAP")) return (EMPTY_COLLS[name] ??= name === "EMPTY_LIST" ? list([], true) : name === "EMPTY_MAP" ? new JMap(true) : new JSet("hash", null, true));
  if (owner === "java/nio/charset/CodingErrorAction") return Object.hasOwn(CODING_ACTIONS, name) ? CODING_ACTIONS[name] : NOT_UTIL;
  if (owner === JUL && name === "GLOBAL_LOGGER_NAME") return "global";
  if (name === "TYPE" && Object.hasOwn(PRIM_TYPE, owner)) return (PRIM_REFS[owner] ??= new JClassRef(PRIM_TYPE[owner])); // Integer.TYPE == int.class (one object)
  if (owner === "java/nio/charset/StandardCharsets") return new JCharset(name.replace(/_/g, "-"));
  if (owner === "java/util/Locale") {
    const tags: Record<string, string> = { ROOT: "", ENGLISH: "en", US: "en_US", UK: "en_GB" };
    return name in tags ? new JLocale(tags[name]) : NOT_UTIL;
  }
  if (owner === "java/util/regex/Pattern") {
    const flags: Record<string, number> = { CASE_INSENSITIVE: 2, MULTILINE: 8, DOTALL: 32, UNICODE_CASE: 64, COMMENTS: 4, LITERAL: 16, UNICODE_CHARACTER_CLASS: 256 };
    return name in flags ? flags[name] : NOT_UTIL;
  }
  if (owner === "java/lang/String" && name === "CASE_INSENSITIVE_ORDER") return new JNativeFn("java/util/Comparator", ([a, b]) => {
    const x = String(a).toLowerCase(), y = String(b).toLowerCase();
    return x < y ? -1 : x > y ? 1 : 0;
  });
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// Constructors

export function utilConstruct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  switch (`${owner}${desc}`) {
    case `${TFB}()V`:
      vm.alloc(32);
      return new JThreadFactoryBuilder();
    case "java/util/Random()V":
      return new JRandom(randomSeed());
    case "java/util/Random(J)V":
      return new JRandom(BigInt(args[0] as bigint));
    case "java/util/Properties()V":
    case "java/util/Properties(I)V":
    case "java/util/Properties(Ljava/util/Properties;)V": {
      vm.alloc(32);
      const m = new JMap();
      PROPERTIES.add(m);
      // Defaults: copied in (lookups then find them; Java keeps them separate, store() differs).
      if (args[0] instanceof JMap) for (const [k, v] of mapEntries(args[0], vm)) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, v]);
      return m;
    }
    case "java/util/EnumMap(Ljava/lang/Class;)V":
      vm.alloc(32);
      return new JMap();
    case "java/util/HashSet()V":
    case "java/util/HashSet(I)V":
    case "java/util/HashSet(IF)V":
      vm.alloc(32);
      return new JSet("hash");
    case "java/util/LinkedHashSet()V":
    case "java/util/LinkedHashSet(I)V":
    case "java/util/concurrent/CopyOnWriteArraySet()V":
    case "java/util/concurrent/ConcurrentSkipListSet()V":
      vm.alloc(32);
      return new JSet(owner === "java/util/concurrent/ConcurrentSkipListSet" ? "tree" : "linked");
    case "java/util/concurrent/CopyOnWriteArraySet(Ljava/util/Collection;)V":
      return newSet("linked", items(args[0], vm), vm);
    case "java/util/TreeSet()V":
      return new JSet("tree");
    case "java/util/TreeSet(Ljava/util/Comparator;)V":
      return new JSet("tree", args[0]);
    case "java/util/HashSet(Ljava/util/Collection;)V":
      return newSet("hash", items(args[0], vm), vm);
    case "java/util/LinkedHashSet(Ljava/util/Collection;)V":
      return newSet("linked", items(args[0], vm), vm);
    case "java/util/TreeSet(Ljava/util/Collection;)V":
      return newSet("tree", items(args[0], vm), vm);
    case "java/util/LinkedList()V":
    case "java/util/ArrayDeque()V":
    case "java/util/ArrayDeque(I)V":
    case "java/util/concurrent/CopyOnWriteArrayList()V":
    // Concurrent and blocking queues (one thread here): the same array-backed list kind as ArrayDeque.
    case "java/util/concurrent/ConcurrentLinkedQueue()V":
    case "java/util/concurrent/ConcurrentLinkedDeque()V":
    case "java/util/concurrent/LinkedBlockingQueue()V":
    case "java/util/concurrent/LinkedBlockingQueue(I)V":
    case "java/util/concurrent/SynchronousQueue()V":
    case "java/util/concurrent/SynchronousQueue(Z)V":
    case "java/util/concurrent/LinkedTransferQueue()V":
    case "java/util/concurrent/LinkedBlockingDeque()V":
    case "java/util/concurrent/ArrayBlockingQueue(I)V":
      vm.alloc(32);
      return new JList();
    case "java/util/LinkedList(Ljava/util/Collection;)V":
    case "java/util/ArrayDeque(Ljava/util/Collection;)V":
    case "java/util/concurrent/ConcurrentLinkedQueue(Ljava/util/Collection;)V":
    case "java/util/concurrent/ConcurrentLinkedDeque(Ljava/util/Collection;)V":
    case "java/util/concurrent/CopyOnWriteArrayList(Ljava/util/Collection;)V":
      return new JList([...items(args[0], vm)]);
    case "java/util/TreeMap()V":
    case "java/util/concurrent/ConcurrentSkipListMap()V":
      return Object.assign(new JMap(), { tree: { cmp: null } });
    case "java/util/TreeMap(Ljava/util/Comparator;)V":
    case "java/util/concurrent/ConcurrentSkipListMap(Ljava/util/Comparator;)V":
      return Object.assign(new JMap(), { tree: { cmp: args[0] } });
    // PriorityQueue: a list kept sorted (classlib re-sorts after each add), so poll/peek take the least.
    case "java/util/PriorityQueue()V":
    case "java/util/PriorityQueue(I)V":
    case "java/util/concurrent/PriorityBlockingQueue()V":
    case "java/util/concurrent/PriorityBlockingQueue(I)V":
      vm.alloc(32);
      return Object.assign(new JList([]), { pq: { cmp: null } });
    case "java/util/PriorityQueue(Ljava/util/Comparator;)V":
      vm.alloc(32);
      return Object.assign(new JList([]), { pq: { cmp: args[0] } });
    case "java/util/PriorityQueue(ILjava/util/Comparator;)V":
    case "java/util/concurrent/PriorityBlockingQueue(ILjava/util/Comparator;)V":
      vm.alloc(32);
      return Object.assign(new JList([]), { pq: { cmp: args[1] } });
    case "java/util/PriorityQueue(Ljava/util/Collection;)V":
    case "java/util/concurrent/PriorityBlockingQueue(Ljava/util/Collection;)V": {
      const q = Object.assign(new JList([...items(args[0], vm)]), { pq: { cmp: null } });
      pqSort(q, vm);
      return q;
    }
    case "java/util/concurrent/ConcurrentHashMap()V":
    case "java/util/concurrent/ConcurrentHashMap(I)V":
    case "java/util/IdentityHashMap()V":
    case "java/util/WeakHashMap()V":
      vm.alloc(48);
      return new JMap();
    case "java/util/HashMap(Ljava/util/Map;)V":
    case "java/util/LinkedHashMap(Ljava/util/Map;)V":
    case "java/util/TreeMap(Ljava/util/Map;)V":
    {
      // (A mod class extending a Java map: its class-library map.)
      const src = args[0] instanceof JMap ? args[0] : args[0] instanceof JObject && args[0].fields.get("@delegate") instanceof JMap ? (args[0].fields.get("@delegate") as JMap) : null;
      return src ? Object.assign(new JMap(), { m: new Map(src.m), tree: owner === "java/util/TreeMap" ? { cmp: null } : null }) : NOT_UTIL;
    }
    case "java/lang/String([CII)V":
      return String.fromCharCode(...((args[0] as JArray).data as Uint16Array).subarray(args[1] as number, (args[1] as number) + (args[2] as number)));
    case "java/lang/String([B)V":
    case "java/lang/String([BLjava/nio/charset/Charset;)V":
      return new TextDecoder(args[1] instanceof JCharset && /8859|latin/i.test(args[1].name) ? "latin1" : "utf-8").decode(Uint8Array.from((args[0] as JArray).data as Int8Array, (b) => b & 0xff));
    case "java/lang/String([BIILjava/nio/charset/Charset;)V": {
      const d = Uint8Array.from((args[0] as JArray).data as Int8Array, (b) => b & 0xff).subarray(args[1] as number, (args[1] as number) + (args[2] as number));
      return new TextDecoder().decode(d);
    }
    case "java/util/UUID(JJ)V":
      return new JUuid(args[0] as bigint, args[1] as bigint);
    case "java/math/BigInteger(Ljava/lang/String;)V":
    case "java/math/BigInteger(Ljava/lang/String;I)V": {
      const t = vm.str(args[0]);
      const radix = args.length > 1 ? (args[1] as number) : 10;
      if (!new RegExp(`^[+-]?[${"0123456789abcdefghijklmnopqrstuvwxyz".slice(0, radix)}]+$`, "i").test(t)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${t}"`);
      const neg = t.startsWith("-");
      let v = 0n;
      for (const c of t.replace(/^[+-]/, "")) v = v * BigInt(radix) + BigInt(Number.parseInt(c, 36));
      return new JBigInt(neg ? -v : v);
    }
    case "java/util/concurrent/CompletableFuture()V":
      return new JFuture(null);
    case "java/util/concurrent/atomic/AtomicInteger()V":
      return new JAtomic("I", 0);
    case "java/util/concurrent/atomic/AtomicInteger(I)V":
      return new JAtomic("I", args[0]);
    case "java/util/concurrent/atomic/AtomicLong()V":
      return new JAtomic("J", 0n);
    case "java/util/concurrent/atomic/AtomicLong(J)V":
      return new JAtomic("J", args[0]);
    case "java/util/concurrent/atomic/AtomicBoolean()V":
      return new JAtomic("Z", 0);
    case "java/util/concurrent/atomic/AtomicBoolean(Z)V":
      return new JAtomic("Z", args[0] ? 1 : 0);
    case "java/util/concurrent/atomic/AtomicReference()V":
      return new JAtomic("L", null);
    case "java/util/concurrent/atomic/AtomicReference(Ljava/lang/Object;)V":
      return new JAtomic("L", args[0]);
    case "org/apache/commons/lang3/mutable/MutableObject()V":
      return new JMutable(null);
    case "org/apache/commons/lang3/mutable/MutableObject(Ljava/lang/Object;)V":
      return new JMutable(args[0]);
    case "org/apache/commons/lang3/tuple/ImmutablePair(Ljava/lang/Object;Ljava/lang/Object;)V":
      return new JPair(args[0], args[1]);
    case "java/lang/String([III)V": {
      const cps = ((args[0] as JArray).data as Int32Array).subarray(args[1] as number, (args[1] as number) + (args[2] as number));
      return String.fromCodePoint(...cps);
    }
    case "java/lang/String([BLjava/lang/String;)V":
      return new TextDecoder(/8859|latin/i.test(vm.str(args[1])) ? "latin1" : "utf-8").decode(Uint8Array.from((args[0] as JArray).data as Int8Array, (b) => b & 0xff));
  }
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// Instance methods

export function utilInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const key = name + desc;
  if (self instanceof JCacheBuilder) return name === "build" ? new JCache(args.length ? args[0] : null) : name === "toString" ? "CacheBuilder{}" : self;
  if (self instanceof JCache) return cacheMethod(self, name, desc, args, vm);
  if (self instanceof JDateTime) return dateTimeMethod(self, name, args, vm);
  if (self instanceof JServiceLoader) return serviceLoaderMethod(self, name, args, vm);
  if (self instanceof JServiceProvider) {
    if (name === "get") return self.get();
    if (name === "type") return new JClassRef(self.cls);
    return NOT_UTIL;
  }
  if (self instanceof JRandom) return randomMethod(self, name, desc, args, vm);
  if (self instanceof JNativeFn) return nativeFnMethod(self, name, desc, args, vm);
  if (self instanceof JSet) return setMethod(self, key, args, vm);
  if (self instanceof JStream) return streamMethod(self, name, desc, args, vm);
  if (self instanceof JOptionalPrim) return optPrimMethod(self, name, args, vm);
  if (self instanceof JListIter) return listIterMethod(self, key, args, vm);
  if (self instanceof JPattern) return patternMethod(self, key, args, vm);
  if (self instanceof JMatcher) return matcherMethod(self, key, args, vm);
  if (self instanceof JUuid) return uuidMethod(self, key, args);
  if (self instanceof JCharset) {
    if (name === "newDecoder" || name === "newEncoder") return new JCharsetCoder(self.name, name === "newDecoder" ? "decoder" : "encoder");
    if (name === "canEncode") return 1;
    return key === "name()Ljava/lang/String;" || key === "displayName()Ljava/lang/String;" || key === "toString()Ljava/lang/String;" ? self.name : NOT_UTIL;
  }
  if (self instanceof JCharsetCoder) {
    if (["onMalformedInput", "onUnmappableCharacter", "replaceWith", "reset"].includes(name)) return self;
    if (name === "charset") return new JCharset(self.charset);
    if (name === "malformedInputAction" || name === "unmappableCharacterAction") return CODING_ACTIONS.REPORT;
    if (name === "averageCharsPerByte" || name === "maxCharsPerByte" || name === "averageBytesPerChar") return 1;
    if (name === "maxBytesPerChar") return self.charset.toUpperCase() === "UTF-8" ? 3 : 1;
    // canEncode(char) / canEncode(CharSequence): Unicode charsets take everything; ASCII and Latin-1 by range.
    if (name === "canEncode" && self.kind === "encoder") {
      const cs = self.charset.toUpperCase().replace(/_/g, "-");
      const max = cs === "US-ASCII" || cs === "ASCII" ? 0x7f : cs === "ISO-8859-1" || cs === "LATIN1" ? 0xff : Infinity;
      const a = args[0];
      const text = typeof a === "number" ? String.fromCharCode(a) : String(a ?? "");
      for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > max) return 0;
      return 1;
    }
    return NOT_UTIL;
  }
  if (self instanceof JNamedConst && self.owner === "java/time/format/DateTimeFormatter") {
    if (name === "withLocale" || name === "withZone" || name === "withResolverStyle" || name === "withChronology" || name === "withDecimalStyle") return self;
    if (name === "toString") return self.name;
    if (name === "format" && args[0] instanceof JDateTime) return dateFormat(args[0], ISO_PATTERNS[self.name] ?? self.name);
    return NOT_UTIL;
  }
  if (self === STACK_WALKER && name === "getCallerClass") {
    const frames = (vm as unknown as { callStack?(): { cls: string }[] }).callStack?.() ?? [];
    // frames[0] is the method that asked; its caller is next (CallerSensitive semantics).
    const caller = frames[1] ?? vm.throwJava("java/lang/IllegalCallerException", "no caller frame");
    return new JClassRef((caller as { cls: string }).cls.replace(/\./g, "/"));
  }
  if (self instanceof JNamedConst && self.owner === "java/util/HexFormat") {
    const up = self.name === "upper";
    const hex = (v: bigint | number, digits: number) => {
      const t = (BigInt.asUintN(digits * 4, BigInt(v))).toString(16).padStart(digits, "0");
      return up ? t.toUpperCase() : t;
    };
    switch (name) {
      case "withUpperCase": return HEX_FORMATS.upper;
      case "withLowerCase": return HEX_FORMATS.lower;
      case "isUpperCase": return up ? 1 : 0;
      case "formatHex":
        if (desc.startsWith("([B)") || desc.startsWith("([BII)")) {
          const d = (args[0] as JArray).data as Int8Array;
          const from = desc.startsWith("([BII)") ? (args[1] as number) : 0, to = desc.startsWith("([BII)") ? (args[2] as number) : d.length;
          let o = "";
          for (let i = from; i < to; i++) o += hex(d[i], 2);
          return o;
        }
        return NOT_UTIL;
      case "parseHex": {
        const t = vm.str(args[0]);
        if (t.length % 2 || /[^0-9a-fA-F]/.test(t)) vm.throwJava("java/lang/IllegalArgumentException", `not a hex string: ${t}`);
        return new JArray("[B", Int8Array.from({ length: t.length / 2 }, (_, i) => parseInt(t.slice(i * 2, i * 2 + 2), 16)));
      }
      case "toHexDigits":
        if (desc === "(B)Ljava/lang/String;") return hex(args[0] as number, 2);
        if (desc === "(S)Ljava/lang/String;" || desc === "(C)Ljava/lang/String;") return hex(args[0] as number, 4);
        if (desc === "(I)Ljava/lang/String;") return hex(args[0] as number, 8);
        if (desc === "(J)Ljava/lang/String;") return hex(args[0] as bigint, 16);
        return NOT_UTIL;
      case "toString": return `uppercase: ${up}, delimiter: "", prefix: "", suffix: ""`;
    }
    return NOT_UTIL;
  }
  if (self instanceof JNamedConst && (self.owner === "org/apache/logging/log4j/Level" || self.owner === "java/lang/System$Logger$Level")) {
    // Log levels compare by severity: log4j's intLevel (OFF 0 ... ALL max), System.Logger's getSeverity
    // (ALL MIN_VALUE ... OFF MAX_VALUE). REI's Level.isLessSpecificThan, LibJF's System.Logger.Level.ERROR.
    const log4j = self.owner === "org/apache/logging/log4j/Level";
    const sev = (c: unknown) => (c instanceof JNamedConst ? (log4j ? LOG4J_INT[c.name] : SYS_SEVERITY[c.name]) ?? 0 : 0);
    switch (name) {
      case "intLevel":
        return LOG4J_INT[self.name] ?? 0;
      case "getSeverity":
        return SYS_SEVERITY[self.name] ?? 0;
      case "getName":
        return log4j ? self.name : self.name;
      case "ordinal":
        return (log4j ? Object.keys(LOG4J_INT) : Object.keys(SYS_SEVERITY)).indexOf(self.name);
      case "isLessSpecificThan":
        return sev(self) >= sev(args[0]) ? 1 : 0;
      case "isMoreSpecificThan":
        return sev(self) <= sev(args[0]) ? 1 : 0;
      case "isInRange":
        return sev(self) >= sev(args[0]) && sev(self) <= sev(args[1]) ? 1 : 0;
      case "compareTo":
        return Math.sign(sev(self) - sev(args[0]));
    }
  }
  if (self instanceof JNamedConst) {
    if (name === "toString" || name === "name") return self.name;
    if (name === "hashCode") return stringHash(self.name);
    if (name === "equals") return args[0] === self ? 1 : 0;
    return NOT_UTIL;
  }
  if (self instanceof JLocale && key === "getCountry()Ljava/lang/String;") return self.tag.split(/[_-]/)[1] ?? "";
  if (self instanceof JLocale && key === "getDisplayCountry()Ljava/lang/String;") return { US: "United States", GB: "United Kingdom" }[self.tag.split(/[_-]/)[1] ?? ""] ?? "";
  if (self instanceof JLocale) return key === "toString()Ljava/lang/String;" || key === "toLanguageTag()Ljava/lang/String;" ? self.tag.replace("_", key.startsWith("toLanguage") ? "-" : "_") : key === "getLanguage()Ljava/lang/String;" ? self.tag.split("_")[0] : NOT_UTIL;
  if (self instanceof JLogger) return loggerMethod(self, name, desc, args, vm);
  if (self instanceof JMarker) {
    switch (name) {
      case "getName":
      case "toString":
        return self.name;
      case "hashCode":
        return stringHash(self.name);
      case "equals":
        return args[0] === self ? 1 : 0;
      case "add":
      case "addParents":
        for (const m of args.flatMap((x) => (x instanceof JArray ? Array.from(x.data as ArrayLike<unknown>) : [x]))) if (m instanceof JMarker && !self.refs.includes(m)) self.refs.push(m);
        return name === "addParents" ? self : undefined;
      case "remove":
        return self.refs.splice(self.refs.indexOf(args[0] as JMarker) >>> 0, self.refs.includes(args[0] as JMarker) ? 1 : 0).length ? 1 : 0;
      case "hasReferences":
      case "hasChildren":
      case "hasParents":
        return self.refs.length ? 1 : 0;
      case "contains":
      case "isInstanceOf": {
        const want = typeof args[0] === "string" ? args[0] : args[0] instanceof JMarker ? args[0].name : vm.str(args[0]);
        const seen = new Set<JMarker>();
        const walk = (m: JMarker): boolean => !seen.has(m) && (seen.add(m), m.name === want || m.refs.some(walk));
        return walk(self) ? 1 : 0;
      }
    }
    return NOT_UTIL;
  }
  if (self instanceof JJulLogger) return julMethod(self, name, desc, args, vm);
  if (self instanceof JJulLevel) {
    if (name === "intValue") return self.value;
    if (name === "getName" || name === "toString" || name === "getLocalizedName") return self.name;
    if (name === "hashCode") return self.value;
    if (name === "equals") return args[0] === self ? 1 : 0;
    return NOT_UTIL;
  }
  if (self instanceof JPackage) {
    if (name === "getName") return self.name;
    if (name === "toString") return `package ${self.name}`;
    if (name === "hashCode") return stringHash(self.name);
    if (name === "equals") return args[0] instanceof JPackage && args[0].name === self.name ? 1 : 0;
    if (/^get(Implementation|Specification)(Title|Version|Vendor)$/.test(name)) return null;
    if (name === "isSealed") return 0;
    if (name === "getAnnotation" || name === "getDeclaredAnnotation") return null;
    if (name === "isAnnotationPresent") return 0;
    return NOT_UTIL;
  }
  if (self instanceof JBigInt) return bigIntMethod(self, name, desc, args, vm);
  if (self instanceof JExecutor) return executorMethod(self, name, desc, args, vm);
  if (self instanceof JFuture) return futureMethod(self, name, args, vm);
  if (self instanceof JAtomic) return atomicMethod(self, name, args, vm);
  if (self instanceof JFieldUpdater) return fieldUpdaterMethod(self, name, args, vm);
  if (self instanceof JLocalRef) {
    if (name === "get") return self.v;
    if (name === "set") {
      self.v = args[0];
      self.onSet();
      return undefined;
    }
    return NOT_UTIL;
  }
  if (self instanceof JPair) {
    if (name === "getLeft" || name === "getKey") return self.l;
    if (name === "getRight" || name === "getValue") return self.r;
    if (name === "toString") return utilToString(self, vm);
    if (name === "equals") return utilEquals(self, args[0], vm) ? 1 : 0;
    if (name === "hashCode") return ((self.l === null ? 0 : javaHash(self.l, vm)) ^ (self.r === null ? 0 : javaHash(self.r, vm))) | 0;
  }
  if (self instanceof JThreadFactoryBuilder) {
    switch (name) {
      case "setNameFormat":
        self.nameFormat = vm.str(args[0]);
        return self;
      case "setDaemon":
        self.daemon = !!args[0];
        return self;
      case "setThreadFactory":
        self.base = args[0];
        return self;
      case "setPriority":
      case "setUncaughtExceptionHandler":
        return self;
      case "build": {
        const fmt = self.nameFormat;
        const base = self.base;
        let n = 0;
        return new JNativeFn("java/util/concurrent/ThreadFactory", ([r]) => {
          if (base !== null) return vm.callVirtual(base, "newThread", "(Ljava/lang/Runnable;)Ljava/lang/Thread;", [r]);
          const name = fmt === null ? `pool-1-thread-${++n}` : fmt.replace(/%d/, String(n++));
          return new JThread(name, r);
        });
      }
    }
  }
  if (self instanceof JMutable) {
    if (name === "get" || name === "getValue") return self.v;
    if (name === "setValue") return void (self.v = args[0]);
    if (name === "toString") return vm.str(self.v);
  }
  if (self instanceof JWatch) return watchMethod(self, name, vm);
  if (self instanceof JCollector) return NOT_UTIL;
  return NOT_UTIL;
}

function executorMethod(x: JExecutor, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const reject = () => vm.throwJava("java/util/concurrent/RejectedExecutionException", "executor was shut down");
  switch (name) {
    case "execute":
      if (x.shut) reject();
      call(vm, a[0], "Runnable", []);
      return undefined;
    case "submit":
      if (x.shut) reject();
      // submit(Runnable) / submit(Callable): a lambda's SAM decides; both run now.
      return runNow(vm, a[0], desc.startsWith("(Ljava/util/concurrent/Callable;") ? "Callable" : "Runnable");
    case "schedule":
    case "scheduleAtFixedRate":
    case "scheduleWithFixedDelay":
      // Delayed and repeating tasks need a clock and threads: they don't run here (a limit).
      vm.log("scheduled task ignored (no background threads in live mods)");
      return new JFuture(null);
    case "shutdown":
    case "close":
      x.shut = true;
      return undefined;
    case "shutdownNow":
      x.shut = true;
      return new JList([]);
    case "isShutdown":
    case "isTerminated":
      return x.shut ? 1 : 0;
    case "awaitTermination":
      return 1;
    // Pool tuning (ThreadPoolExecutor / ScheduledThreadPoolExecutor): nothing to tune with one thread.
    case "allowCoreThreadTimeOut":
    case "setRemoveOnCancelPolicy":
    case "setKeepAliveTime":
    case "setCorePoolSize":
    case "setMaximumPoolSize":
    case "setThreadFactory":
    case "setRejectedExecutionHandler":
    case "setExecuteExistingDelayedTasksAfterShutdownPolicy":
    case "setContinueExistingPeriodicTasksAfterShutdownPolicy":
      return undefined;
    case "prestartAllCoreThreads":
    case "getActiveCount":
    case "getPoolSize":
      return 0;
    case "prestartCoreThread":
      return 0;
  }
  return NOT_UTIL;
}

function futureMethod(f: JFuture, name: string, a: unknown[], vm: VM): unknown {
  const rethrow = () => {
    if (f.error !== null) vm.throwJava("java/util/concurrent/ExecutionException", vm.str(f.error));
  };
  const then = (fn: () => unknown) => {
    if (f.error !== null) return f;
    try {
      return new JFuture(fn());
    } catch (e) {
      if (e instanceof HostError) throw e;
      return new JFuture(null, e);
    }
  };
  switch (name) {
    case "get":
    case "join":
    case "getNow":
    case "resultNow":
      rethrow();
      return f.value;
    case "isDone":
      return 1;
    case "isCancelled":
    case "cancel":
      return 0;
    case "isCompletedExceptionally":
      return f.error !== null ? 1 : 0;
    case "complete":
      f.value = a[0];
      return 1;
    case "completeExceptionally":
      f.error = a[0];
      return 1;
    case "thenApply":
    case "thenApplyAsync":
      return then(() => call(vm, a[0], "Function", [f.value]));
    case "thenAccept":
    case "thenAcceptAsync":
      return then(() => void call(vm, a[0], "Consumer", [f.value]));
    case "thenRun":
    case "thenRunAsync":
      return then(() => void call(vm, a[0], "Runnable", []));
    case "thenCompose":
    case "thenComposeAsync":
      return then(() => {
        const g = call(vm, a[0], "Function", [f.value]);
        return g instanceof JFuture ? g.value : g;
      });
    // Both finished (one thread): the function of both values, or the first failure (Better Stats).
    case "thenCombine":
    case "thenCombineAsync":
    case "thenAcceptBoth":
    case "thenAcceptBothAsync":
    case "runAfterBoth":
    case "runAfterBothAsync": {
      const g = a[0] instanceof JFuture ? a[0] : new JFuture(a[0]);
      if (f.error !== null) return new JFuture(null, f.error);
      if (g.error !== null) return new JFuture(null, g.error);
      return then(() => (name.startsWith("thenCombine") ? call(vm, a[1], "BiFunction", [f.value, g.value]) : name.startsWith("thenAccept") ? void call(vm, a[1], "BiConsumer", [f.value, g.value]) : void call(vm, a[1], "Runnable", [])));
    }
    case "state":
      return f.error !== null ? "FAILED" : "SUCCESS"; // Future.State constants are their names here (getStatic)
    case "exceptionally":
      return f.error === null ? f : new JFuture(call(vm, a[0], "Function", [f.error]));
    case "whenComplete":
    case "whenCompleteAsync":
      call(vm, a[0], "BiConsumer", [f.value, f.error]);
      return f;
    case "handle":
    case "handleAsync":
      return new JFuture(call(vm, a[0], "BiFunction", [f.value, f.error]));
    case "toCompletableFuture":
      return f;
  }
  return NOT_UTIL;
}

function atomicMethod(x: JAtomic, name: string, a: unknown[], vm: VM): unknown {
  const num = x.kind === "I" || x.kind === "J";
  const add = (d: unknown) => (x.kind === "J" ? BigInt.asIntN(64, (x.v as bigint) + (d as bigint)) : ((x.v as number) + (d as number)) | 0);
  const one = x.kind === "J" ? 1n : 1;
  switch (name) {
    case "get":
    case "getPlain":
    case "getAcquire":
    case "intValue":
    case "longValue":
      return name === "intValue" && x.kind === "J" ? Number(BigInt.asIntN(32, x.v as bigint)) : name === "longValue" && x.kind === "I" ? BigInt(x.v as number) : x.v;
    case "set":
    case "lazySet":
    case "setPlain":
    case "setRelease":
      x.v = a[0];
      return undefined;
    case "getAndSet": {
      const old = x.v;
      x.v = a[0];
      return old;
    }
    case "compareAndSet":
    case "weakCompareAndSet": {
      const same = x.kind === "L" ? x.v === a[0] : x.v === a[0] || (x.kind === "Z" && !!x.v === !!a[0]);
      if (same) x.v = a[1];
      return same ? 1 : 0;
    }
  }
  if (num) {
    switch (name) {
      case "incrementAndGet":
        return (x.v = add(one));
      case "decrementAndGet":
        return (x.v = add(x.kind === "J" ? -1n : -1));
      case "getAndIncrement": {
        const old = x.v;
        x.v = add(one);
        return old;
      }
      case "getAndDecrement": {
        const old = x.v;
        x.v = add(x.kind === "J" ? -1n : -1);
        return old;
      }
      case "addAndGet":
        return (x.v = add(a[0]));
      case "getAndAdd": {
        const old = x.v;
        x.v = add(a[0]);
        return old;
      }
      case "updateAndGet":
        return (x.v = call(vm, a[0], "UnaryOperator", [x.v]));
      case "doubleValue":
        return Number(x.v);
    }
  }
  // accumulateAndGet(x, fn) / getAndAccumulate: fn(old, x); getAndUpdate on numbers (AtomicInteger/Long).
  if (name === "accumulateAndGet" || name === "getAndAccumulate") {
    const old = x.v;
    x.v = call(vm, a[1], x.kind === "L" ? "BinaryOperator" : x.kind === "I" ? "IntBinaryOperator" : "LongBinaryOperator", [old, a[0]]);
    return name === "accumulateAndGet" ? x.v : old;
  }
  if (x.kind !== "L" && name === "getAndUpdate") {
    const old = x.v;
    x.v = call(vm, a[0], x.kind === "I" ? "IntUnaryOperator" : "LongUnaryOperator", [old]);
    return old;
  }
  if (x.kind === "L" && (name === "updateAndGet" || name === "getAndUpdate")) {
    const old = x.v;
    x.v = call(vm, a[0], "UnaryOperator", [x.v]);
    return name === "updateAndGet" ? x.v : old;
  }
  if (name === "toString") return x.kind === "L" ? vm.str(x.v) : x.kind === "Z" ? (x.v ? "true" : "false") : String(x.v);
  return NOT_UTIL;
}

function fieldUpdaterMethod(u: JFieldUpdater, name: string, a: unknown[], vm: VM): unknown {
  const obj = a[0];
  if (obj === null || obj === undefined) vm.throwJava("java/lang/NullPointerException", null);
  if (!(obj instanceof JObject)) vm.throwJava("java/lang/ClassCastException", "field updater used on an object of another class");
  const o = obj as JObject;
  const cell = new JAtomic(u.kind, o.fields.has(u.key) ? o.fields.get(u.key) : u.kind === "I" ? 0 : u.kind === "J" ? 0n : null);
  const extra = a.slice(1);
  // accumulateAndGet(obj, x, fn) / getAndAccumulate: fn(old, x).
  if (name === "accumulateAndGet" || name === "getAndAccumulate") {
    const old = cell.v;
    cell.v = call(vm, extra[1], u.kind === "L" ? "BinaryOperator" : u.kind === "I" ? "IntBinaryOperator" : "LongBinaryOperator", [old, extra[0]]);
    o.fields.set(u.key, cell.v);
    return name === "accumulateAndGet" ? cell.v : old;
  }
  const r = atomicMethod(cell, name, extra, vm);
  o.fields.set(u.key, cell.v);
  return r;
}

function bigIntMethod(b: JBigInt, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const o = () => bi(a[0], vm);
  switch (name) {
    case "add":
      return new JBigInt(b.v + o());
    case "subtract":
      return new JBigInt(b.v - o());
    case "multiply":
      return new JBigInt(b.v * o());
    case "divide":
      if (o() === 0n) vm.throwJava("java/lang/ArithmeticException", "BigInteger divide by zero");
      return new JBigInt(b.v / o());
    case "remainder":
      if (o() === 0n) vm.throwJava("java/lang/ArithmeticException", "BigInteger divide by zero");
      return new JBigInt(b.v % o());
    case "mod": {
      const m = o();
      if (m <= 0n) vm.throwJava("java/lang/ArithmeticException", "BigInteger: modulus not positive");
      return new JBigInt(((b.v % m) + m) % m);
    }
    case "pow":
      return new JBigInt(b.v ** BigInt(a[0] as number));
    case "negate":
      return new JBigInt(-b.v);
    case "abs":
      return new JBigInt(b.v < 0n ? -b.v : b.v);
    case "signum":
      return b.v > 0n ? 1 : b.v < 0n ? -1 : 0;
    case "compareTo":
      return b.v < o() ? -1 : b.v > o() ? 1 : 0;
    case "equals":
      return a[0] instanceof JBigInt && a[0].v === b.v ? 1 : 0;
    case "hashCode":
      return Number(BigInt.asIntN(32, b.v));
    case "max":
      return b.v >= o() ? b : a[0];
    case "min":
      return b.v <= o() ? b : a[0];
    case "toString":
      return desc === "(I)Ljava/lang/String;" ? b.v.toString(a[0] as number) : b.v.toString();
    case "longValue":
      return BigInt.asIntN(64, b.v);
    case "intValue":
      return Number(BigInt.asIntN(32, b.v));
    case "doubleValue":
      return Number(b.v);
    case "bitLength": {
      const x = b.v < 0n ? -b.v - 1n : b.v;
      return x === 0n ? 0 : x.toString(2).length;
    }
    case "testBit":
      return (b.v >> BigInt(a[0] as number)) & 1n ? 1 : 0;
    case "shiftLeft":
      return new JBigInt(b.v << BigInt(a[0] as number));
    case "shiftRight":
      return new JBigInt(b.v >> BigInt(a[0] as number));
  }
  return NOT_UTIL;
}

function watchMethod(w: JWatch, name: string, vm: VM): unknown {
  switch (name) {
    case "newWatchService":
      return new JWatch("service");
    case "poll":
      return null; // nothing ever changes
    case "take":
      return blockForever(vm); // Java blocks until a change: a watcher thread ends here (Durability Tooltip's config watcher)
    case "pollEvents":
      return new JList([]);
    case "reset":
    case "isValid":
      return 1;
    case "close":
    case "cancel":
      return undefined;
  }
  return NOT_UTIL;
}

const LEVELS = ["trace", "debug", "info", "warn", "error", "fatal"];
function loggerMethod(l: JLogger, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (/^is(Trace|Debug|Info|Warn|Error|Fatal)Enabled$/.test(name)) return name === "isTraceEnabled" || name === "isDebugEnabled" ? 0 : 1;
  // isEnabled(Level[, Marker]): the same levels as above (info and up).
  if (name === "isEnabled") return /^(TRACE|DEBUG|ALL)$/i.test(vm.str(a[0])) ? 0 : 1;
  if (name === "getName") return l.name;
  let level = name;
  let args = a;
  if (name === "log" && a.length && !(typeof a[0] === "string")) {
    level = vm.str(a[0]).toLowerCase(); // log(Level, ...)
    args = a.slice(1);
  }
  if (!LEVELS.includes(level)) return NOT_UTIL;
  if (level === "trace" || level === "debug") return undefined;
  // (Marker, ...) overloads: drop the marker.
  if (desc.startsWith("(Lorg/slf4j/Marker;") || desc.startsWith("(Lorg/apache/logging/log4j/Marker;")) args = args.slice(1);
  if (!args.length) return undefined;
  let rest = args.slice(1).flatMap((x) => (x instanceof JArray && !(x.type === "[B" || x.type === "[C") ? Array.from(x.data as ArrayLike<unknown>) : [x]));
  let thrown: unknown = null;
  if (rest.length && isThrowable(rest[rest.length - 1], vm)) thrown = rest.pop();
  let msg = typeof args[0] === "string" ? args[0] : vm.str(args[0]);
  let i = 0;
  msg = msg.replace(/\{\}/g, () => (i < rest.length ? vm.str(rest[i++]) : "{}"));
  if (thrown !== null) msg += ` (${vm.str(thrown)})`;
  vm.log(`${level.toUpperCase()} ${msg}`);
  rest = [];
  return undefined;
}
/** java.util.logging: INFO and above go to the mod's log, FINE and below are dropped (the default level). */
function julMethod(l: JJulLogger, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const threshold = (l.level ?? JUL_LEVELS.INFO).value;
  const text = (v: unknown) => (v === null || v === undefined ? "null" : typeof v === "string" ? v : vm.str(v));
  const emit = (lv: JJulLevel, msg: unknown, params: unknown[] = [], thrown: unknown = null) => {
    if (lv.value < threshold || lv.value === JUL_LEVELS.OFF.value) return undefined;
    let m = msg instanceof JNativeFn || (msg !== null && typeof msg === "object" && !(msg instanceof JObject) && !(typeof msg === "string")) ? text(call(vm, msg, "Supplier", [])) : text(msg);
    m = m.replace(/\{(\d+)\}/g, (all, k) => (Number(k) < params.length ? text(params[Number(k)]) : all));
    if (thrown !== null) m += ` (${vm.str(thrown)})`;
    vm.log(`${lv.name === "SEVERE" ? "ERROR" : lv.name === "WARNING" ? "WARN" : lv.name} ${m}`);
    return undefined;
  };
  switch (name) {
    case "severe": case "warning": case "info": case "config": case "fine": case "finer": case "finest":
      return emit(JUL_LEVELS[name.toUpperCase()], a[0]);
    case "log": {
      const lv = a[0] instanceof JJulLevel ? a[0] : JUL_LEVELS.INFO;
      if (desc === "(Ljava/util/logging/Level;Ljava/lang/String;Ljava/lang/Throwable;)V") return emit(lv, a[1], [], a[2]);
      if (desc === "(Ljava/util/logging/Level;Ljava/lang/String;Ljava/lang/Object;)V") return emit(lv, a[1], [a[2]]);
      if (desc === "(Ljava/util/logging/Level;Ljava/lang/String;[Ljava/lang/Object;)V") return emit(lv, a[1], a[2] instanceof JArray ? Array.from(a[2].data as ArrayLike<unknown>) : []);
      if (desc === "(Ljava/util/logging/Level;Ljava/lang/Throwable;Ljava/util/function/Supplier;)V") return emit(lv, call(vm, a[2], "Supplier", []), [], a[1]);
      return emit(lv, a[1]);
    }
    case "isLoggable":
      return a[0] instanceof JJulLevel && a[0].value >= threshold && a[0].value !== JUL_LEVELS.OFF.value ? 1 : 0;
    case "setLevel":
      l.level = a[0] instanceof JJulLevel ? a[0] : null;
      return undefined;
    case "getLevel":
      return l.level;
    case "getName":
      return l.name;
    case "getParent":
      return null;
    case "getHandlers":
      return new JArray("[Ljava/util/logging/Handler;", []);
    case "addHandler": case "removeHandler": case "setUseParentHandlers": case "setParent": case "entering": case "exiting": case "throwing":
      return undefined;
    case "getUseParentHandlers":
      return 1;
  }
  return NOT_UTIL;
}
const isThrowable = (v: unknown, vm: VM) => v instanceof JObject && (vm as { isInstance?(v: unknown, c: string): boolean }).isInstance?.(v, "java/lang/Throwable") === true;

/** More methods for lists (deques, sub-lists, list iterators, streams, arrays). */
export function utilListMethod(l: JList, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const xs = l.items;
  const mut = () => {
    if (l.immutable) vm.throwJava("java/lang/UnsupportedOperationException", null);
  };
  const empty = () => vm.throwJava("java/util/NoSuchElementException", null);
  if (name === "trimToSize" || name === "ensureCapacity") return undefined;
  // java.util.Vector / Stack names for list operations.
  switch (name) {
    case "addElement":
      mut();
      xs.push(a[0]);
      return undefined;
    case "elementAt":
      if ((a[0] as number) < 0 || (a[0] as number) >= xs.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", String(a[0]));
      return xs[a[0] as number];
    case "firstElement":
      return xs.length ? xs[0] : empty();
    case "lastElement":
      return xs.length ? xs[xs.length - 1] : empty();
    case "insertElementAt":
      mut();
      xs.splice(a[1] as number, 0, a[0]);
      return undefined;
    case "removeElementAt":
      mut();
      xs.splice(a[0] as number, 1);
      return undefined;
    case "removeAllElements":
      mut();
      xs.length = 0;
      return undefined;
    case "setElementAt":
      mut();
      xs[a[1] as number] = a[0];
      return undefined;
    case "setSize":
      mut();
      while (xs.length < (a[0] as number)) xs.push(null);
      xs.length = a[0] as number;
      return undefined;
    case "elements":
      return new JIterator([...xs]);
    case "empty":
      return xs.length === 0 ? 1 : 0;
    case "search": {
      for (let i = xs.length - 1; i >= 0; i--) if (javaEquals(xs[i], a[0], vm)) return xs.length - i;
      return -1;
    }
  }
  if ((l as { stack?: boolean }).stack) {
    // java.util.Stack: the top is the end (a Deque's push/pop/peek work at the head, below).
    const top = () => (xs.length ? xs[xs.length - 1] : vm.throwJava("java/util/EmptyStackException", null));
    if (name === "push") {
      mut();
      xs.push(a[0]);
      return a[0];
    }
    if (name === "pop") {
      const v = top();
      mut();
      xs.pop();
      return v;
    }
    if (name === "peek") return top();
  }
  switch (name + desc) {
    case "stream()Ljava/util/stream/Stream;":
    case "parallelStream()Ljava/util/stream/Stream;":
      return new JStream([...xs]);
    case "push(Ljava/lang/Object;)V":
    case "addFirst(Ljava/lang/Object;)V":
      mut();
      xs.unshift(a[0]);
      return undefined;
    case "offerFirst(Ljava/lang/Object;)Z":
      mut();
      xs.unshift(a[0]);
      return 1;
    case "addLast(Ljava/lang/Object;)V":
      mut();
      xs.push(a[0]);
      return undefined;
    case "offer(Ljava/lang/Object;)Z":
    case "offerLast(Ljava/lang/Object;)Z":
      mut();
      xs.push(a[0]);
      return 1;
    case "pop()Ljava/lang/Object;":
    case "removeFirst()Ljava/lang/Object;":
    case "remove()Ljava/lang/Object;":
    case "element()Ljava/lang/Object;":
    case "getFirst()Ljava/lang/Object;":
      if (!xs.length) empty();
      if (name === "element" || name === "getFirst") return xs[0];
      mut();
      return xs.shift();
    case "removeLast()Ljava/lang/Object;":
    case "getLast()Ljava/lang/Object;":
      if (!xs.length) empty();
      if (name === "getLast") return xs[xs.length - 1];
      mut();
      return xs.pop();
    case "peek()Ljava/lang/Object;":
    case "peekFirst()Ljava/lang/Object;":
      return xs.length ? xs[0] : null;
    case "peekLast()Ljava/lang/Object;":
      return xs.length ? xs[xs.length - 1] : null;
    case "poll()Ljava/lang/Object;":
    case "pollFirst()Ljava/lang/Object;":
      mut();
      return xs.length ? xs.shift() : null;
    case "pollLast()Ljava/lang/Object;":
      mut();
      return xs.length ? xs.pop() : null;
    case "descendingIterator()Ljava/util/Iterator;":
      return new JIterator([...xs].reverse());
    case "removeFirstOccurrence(Ljava/lang/Object;)Z":
    case "removeLastOccurrence(Ljava/lang/Object;)Z": {
      mut();
      let at = -1;
      if (name === "removeFirstOccurrence") at = xs.findIndex((x) => javaEquals(x, a[0], vm));
      else for (let i = xs.length - 1; i >= 0 && at < 0; i--) if (javaEquals(xs[i], a[0], vm)) at = i;
      if (at < 0) return 0;
      xs.splice(at, 1);
      return 1;
    }
    case "subList(II)Ljava/util/List;": {
      const [f, t] = a as number[];
      if (f < 0 || t > xs.length || f > t) vm.throwJava("java/lang/IndexOutOfBoundsException", `fromIndex: ${f}, toIndex: ${t}, size: ${xs.length}`);
      return new JList(xs.slice(f, t), l.immutable);
    }
    case "addAll(ILjava/util/Collection;)Z": {
      mut();
      const add = items(a[1], vm);
      xs.splice(a[0] as number, 0, ...add);
      return add.length ? 1 : 0;
    }
    case "listIterator()Ljava/util/ListIterator;":
      return new JListIter(l, 0);
    case "listIterator(I)Ljava/util/ListIterator;":
      return new JListIter(l, a[0] as number);
    case "toArray()[Ljava/lang/Object;":
      return new JArray("[Ljava/lang/Object;", [...xs]);
    case "toArray([Ljava/lang/Object;)[Ljava/lang/Object;": {
      const arr = a[0] as JArray;
      if (arr.length >= xs.length) {
        (arr.data as unknown[]).splice(0, xs.length, ...xs);
        if (arr.length > xs.length) (arr.data as unknown[])[xs.length] = null;
        return arr;
      }
      return new JArray(arr.type, [...xs]);
    }
    case "toArray(Ljava/util/function/IntFunction;)[Ljava/lang/Object;": {
      const arr = call(vm, a[0], "IntFunction", [xs.length]) as JArray;
      (arr.data as unknown[]).splice(0, xs.length, ...xs);
      return arr;
    }
    case "lastIndexOf(Ljava/lang/Object;)I": {
      for (let i = xs.length - 1; i >= 0; i--) if (xs[i] === a[0] || (a[0] !== null && javaEquals(xs[i], a[0], vm))) return i;
      return -1;
    }
    case "removeIf(Ljava/util/function/Predicate;)Z": {
      mut();
      const keep = xs.filter((x) => !truthy(call(vm, a[0], "Predicate", [x])));
      const changed = keep.length !== xs.length;
      l.items = keep;
      return changed ? 1 : 0;
    }
    case "replaceAll(Ljava/util/function/UnaryOperator;)V":
      mut();
      for (let i = 0; i < xs.length; i++) xs[i] = call(vm, a[0], "UnaryOperator", [xs[i]]);
      return undefined;
    case "containsAll(Ljava/util/Collection;)Z":
      return items(a[0], vm).every((x) => xs.some((y) => y === x || (x !== null && javaEquals(y, x, vm)))) ? 1 : 0;
    case "removeAll(Ljava/util/Collection;)Z":
    case "retainAll(Ljava/util/Collection;)Z": {
      mut();
      const other = items(a[0], vm);
      const inOther = (x: unknown) => other.some((y) => y === x || (x !== null && javaEquals(y, x, vm)));
      const keep = xs.filter((x) => (name === "removeAll" ? !inOther(x) : inOther(x)));
      const changed = keep.length !== xs.length;
      l.items = keep;
      return changed ? 1 : 0;
    }
    case "reversed()Ljava/util/List;":
      return new JList([...xs].reverse(), l.immutable);
    case "sort(Ljava/util/Comparator;)V":
      sortList(l, a[0], vm);
      return undefined;
    case "descendingIterator":
      return NOT_UTIL;
  }
  return NOT_UTIL;
}

/** Iterator.remove (list iterators share the list's array), Map.Entry.setValue, map extras. */
export function utilIteratorMethod(it: JIterator, key: string, vm: VM): unknown {
  if (key === "remove()V") {
    if (it.i === 0) vm.throwJava("java/lang/IllegalStateException", null);
    const [x] = it.items.splice(--it.i, 1);
    it.onRemove?.(x);
    return undefined;
  }
  if (key === "forEachRemaining(Ljava/util/function/Consumer;)V") return NOT_UTIL;
  return NOT_UTIL;
}

/** java.util.Properties: maps marked here (string pairs, the .properties text format for load/store). */
const PROPERTIES = new WeakSet<object>();

function propsUnescape(s: string): string {
  return s.replace(/\\(u[0-9a-fA-F]{4}|.)/g, (_, c: string) => (c.length === 5 ? String.fromCharCode(parseInt(c.slice(1), 16)) : c === "n" ? "\n" : c === "t" ? "\t" : c === "r" ? "\r" : c === "f" ? "\f" : c));
}
function propsEscape(s: string, key: boolean): string {
  return s.replace(/[\\\n\t\r\f=:#!]|^ | (?= )/g, (c) => (c === "\n" ? "\\n" : c === "\t" ? "\\t" : c === "\r" ? "\\r" : c === "\f" ? "\\f" : c === " " ? (key ? "\\ " : c) : `\\${c}`));
}
function propsParse(text: string): [string, string][] {
  const out: [string, string][] = [];
  const lines = text.split(/\r\n|\r|\n/);
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].replace(/^[ \t\f]+/, "");
    if (!line || line[0] === "#" || line[0] === "!") continue;
    // A line ending in an odd number of backslashes continues on the next one.
    while (/(^|[^\\])(\\\\)*\\$/.test(line) && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i].replace(/^[ \t\f]+/, "");
    let k = 0;
    while (k < line.length && !"=: \t\f".includes(line[k])) k += line[k] === "\\" ? 2 : 1;
    const key = line.slice(0, k);
    let rest = line.slice(k).replace(/^[ \t\f]*/, "");
    if (rest[0] === "=" || rest[0] === ":") rest = rest.slice(1).replace(/^[ \t\f]*/, "");
    out.push([propsUnescape(key), propsUnescape(rest)]);
  }
  return out;
}
const MAP_PUT = "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;";
function propertiesMethod(m: JMap, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (name + desc) {
    case "getProperty(Ljava/lang/String;)Ljava/lang/String;":
    case "getProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;": {
      const v = vm.callVirtual(m, "get", "(Ljava/lang/Object;)Ljava/lang/Object;", [a[0]]);
      return typeof v === "string" ? v : a.length > 1 ? a[1] : null;
    }
    case "setProperty(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/Object;":
      return vm.callVirtual(m, "put", MAP_PUT, [a[0], a[1]]);
    case "stringPropertyNames()Ljava/util/Set;":
      return newSet("linked", mapEntries(m, vm).map(([k]) => k).filter((k) => typeof k === "string"), vm);
    case "load(Ljava/io/Reader;)V":
    case "load(Ljava/io/InputStream;)V": {
      const src = a[0];
      let text = "";
      if (src instanceof JReader) {
        text = src.text.slice(src.pos);
        src.pos = src.text.length;
      } else if (src instanceof JInStream) {
        text = new TextDecoder("latin1").decode(src.data.subarray(src.pos));
        src.pos = src.data.length;
      } else vm.throwJava("java/io/IOException", "Properties.load: unsupported stream");
      for (const [k, v] of propsParse(text)) vm.callVirtual(m, "put", MAP_PUT, [k, v]);
      return undefined;
    }
    case "store(Ljava/io/Writer;Ljava/lang/String;)V":
    case "store(Ljava/io/OutputStream;Ljava/lang/String;)V": {
      const comments = a[1] === null || a[1] === undefined ? "" : `#${vm.str(a[1])}\n`;
      const body = comments + `#${new Date().toString()}\n` + mapEntries(m, vm).map(([k, v]) => `${propsEscape(vm.str(k), true)}=${propsEscape(vm.str(v), false)}\n`).join("");
      const dst = a[0];
      if (dst instanceof JWriter) dst.buf += body;
      else if (dst instanceof JOutStream) for (const b of new TextEncoder().encode(body)) dst.chunks.push(b);
      else vm.throwJava("java/io/IOException", "Properties.store: unsupported stream");
      return undefined;
    }
  }
  return NOT_UTIL;
}

export function utilMapMethod(m: JMap, name: string, desc: string, a: unknown[], vm: VM, mapKey: (k: unknown) => unknown): unknown {
  if (PROPERTIES.has(m)) {
    const r = propertiesMethod(m, name, desc, a, vm);
    if (r !== NOT_UTIL) return r;
  }
  const mut = () => {
    if (m.immutable) vm.throwJava("java/lang/UnsupportedOperationException", null);
  };
  switch (name + desc) {
    case "keySet()Ljava/util/Set;":
      return mapView(m, "keys", vm);
    case "merge(Ljava/lang/Object;Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;": {
      mut();
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      const v = old && old[1] !== null ? call(vm, a[2], "BiFunction", [old[1], a[1]]) : a[1];
      if (v === null) m.m.delete(k);
      else m.m.set(k, [a[0], v]);
      return v;
    }
    case "compute(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;": {
      mut();
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      const v = call(vm, a[1], "BiFunction", [a[0], old ? old[1] : null]);
      if (v === null) m.m.delete(k);
      else m.m.set(k, [a[0], v]);
      return v;
    }
    case "computeIfPresent(Ljava/lang/Object;Ljava/util/function/BiFunction;)Ljava/lang/Object;": {
      mut();
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      if (!old || old[1] === null) return null;
      const v = call(vm, a[1], "BiFunction", [a[0], old[1]]);
      if (v === null) m.m.delete(k);
      else m.m.set(k, [a[0], v]);
      return v;
    }
    case "putAll(Ljava/util/Map;)V":
      mut();
      {
        const src = a[0] instanceof JMap ? a[0] : a[0] instanceof JObject && a[0].fields.get("@delegate") instanceof JMap ? (a[0].fields.get("@delegate") as JMap) : null;
        if (!src) return NOT_UTIL;
        for (const [k, v] of src.m) m.m.set(k, v);
      }
      return undefined;
    case "replaceAll(Ljava/util/function/BiFunction;)V":
      mut();
      for (const [k, [kk, v]] of m.m) m.m.set(k, [kk, call(vm, a[0], "BiFunction", [kk, v])]);
      return undefined;
    case "remove(Ljava/lang/Object;Ljava/lang/Object;)Z": {
      mut();
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      if (old && javaEquals(old[1], a[1], vm)) return m.m.delete(k) ? 1 : 0;
      return 0;
    }
    case "replace(Ljava/lang/Object;Ljava/lang/Object;Ljava/lang/Object;)Z": {
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      if (!old || !eqN(old[1], a[1], vm)) return 0;
      mut();
      m.m.set(k, [old[0], a[2]]);
      return 1;
    }
    case "replace(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": {
      mut();
      const k = mapKey(a[0]);
      const old = m.m.get(k);
      if (!old) return null;
      m.m.set(k, [old[0], a[1]]);
      return old[1];
    }
    case "containsValue(Ljava/lang/Object;)Z":
      return [...m.m.values()].some(([, v]) => v === a[1 - 1] || (a[0] !== null && javaEquals(v, a[0], vm))) ? 1 : 0;
    case "equals(Ljava/lang/Object;)Z": {
      const o = a[0];
      if (!(o instanceof JMap) || o.m.size !== m.m.size) return 0;
      for (const [k, [, v]] of m.m) {
        const x = o.m.get(k);
        if (!x || !(x[1] === v || (v !== null && javaEquals(v, x[1], vm)))) return 0;
      }
      return 1;
    }
    case "hashCode()I": {
      let h = 0;
      for (const [, [k, v]] of m.m) h = (h + ((k === null ? 0 : javaHash(k, vm)) ^ (v === null ? 0 : javaHash(v, vm)))) | 0;
      return h;
    }
    // TreeMap / SortedMap basics (keys sorted on demand)
    case "firstKey()Ljava/lang/Object;":
    case "lastKey()Ljava/lang/Object;": {
      if (!m.m.size) vm.throwJava("java/util/NoSuchElementException", null);
      const ks = sortItems([...m.m.values()].map(([k]) => k), vm, m.tree?.cmp ?? null); // the map's own order
      return name === "firstKey" ? ks[0] : ks[ks.length - 1];
    }
  }
  // NavigableMap (TreeMap): entries in the map's own order.
  const nav = /^(floor|ceiling|lower|higher)(Entry|Key)$/.exec(name);
  if (nav && desc.startsWith("(Ljava/lang/Object;)")) {
    const c = cmpWith(vm, m.tree?.cmp ?? null);
    const es = mapEntries(m, vm);
    let hit: [unknown, unknown] | undefined;
    if (nav[1] === "floor" || nav[1] === "lower") {
      for (const e of es) if (nav[1] === "floor" ? c(e[0], a[0]) <= 0 : c(e[0], a[0]) < 0) hit = e;
    } else hit = es.find((e) => (nav[1] === "ceiling" ? c(e[0], a[0]) >= 0 : c(e[0], a[0]) > 0));
    if (!hit) return null;
    return nav[2] === "Key" ? hit[0] : new JEntry(hit[0], hit[1]);
  }
  switch (name + desc) {
    case "firstEntry()Ljava/util/Map$Entry;":
    case "lastEntry()Ljava/util/Map$Entry;":
    case "pollFirstEntry()Ljava/util/Map$Entry;":
    case "pollLastEntry()Ljava/util/Map$Entry;": {
      const es = mapEntries(m, vm);
      if (!es.length) return null;
      const e = name.includes("First") ? es[0] : es[es.length - 1];
      if (name.startsWith("poll")) {
        mut();
        m.m.delete(mapKey(e[0]));
      }
      return new JEntry(e[0], e[1]);
    }
    case "headMap(Ljava/lang/Object;)Ljava/util/SortedMap;":
    case "headMap(Ljava/lang/Object;Z)Ljava/util/NavigableMap;":
    case "tailMap(Ljava/lang/Object;)Ljava/util/SortedMap;":
    case "tailMap(Ljava/lang/Object;Z)Ljava/util/NavigableMap;":
    case "subMap(Ljava/lang/Object;Ljava/lang/Object;)Ljava/util/SortedMap;":
    case "subMap(Ljava/lang/Object;ZLjava/lang/Object;Z)Ljava/util/NavigableMap;":
    case "descendingMap()Ljava/util/NavigableMap;": {
      // A copy (writes through it don't reach this map; mods read these views).
      const c = cmpWith(vm, m.tree?.cmp ?? null);
      let lo: unknown = undefined, loIn = true, hi: unknown = undefined, hiIn = false;
      if (name === "headMap") [hi, hiIn] = [a[0], a.length > 1 ? Boolean(a[1]) : false];
      else if (name === "tailMap") [lo, loIn] = [a[0], a.length > 1 ? Boolean(a[1]) : true];
      else if (name === "subMap") [lo, loIn, hi, hiIn] = a.length === 4 ? [a[0], Boolean(a[1]), a[2], Boolean(a[3])] : [a[0], true, a[1], false];
      const out = new JMap();
      const desc_ = name === "descendingMap";
      out.tree = { cmp: desc_ ? comparator((x, y) => c(y, x)) : (m.tree?.cmp ?? null) };
      for (const e of mapEntries(m, vm)) {
        if (lo !== undefined && (loIn ? c(e[0], lo) < 0 : c(e[0], lo) <= 0)) continue;
        if (hi !== undefined && (hiIn ? c(e[0], hi) > 0 : c(e[0], hi) >= 0)) continue;
        out.m.set(mapKey(e[0]), [e[0], e[1]]);
      }
      return out;
    }
  }
  return NOT_UTIL;
}

export function utilEntryMethod(e: JEntry, key: string, a: unknown[]): unknown {
  if (key === "setValue(Ljava/lang/Object;)Ljava/lang/Object;") {
    const old = e.v;
    e.v = a[0];
    if (e.owner?.m.m.has(e.owner.key)) e.owner.m.m.set(e.owner.key, [e.k, a[0]]);
    return old;
  }
  return NOT_UTIL;
}

/** Extra String methods (getBytes, getChars, chars, case with Locale, formatted). */
export function utilStringMethod(s: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (name + desc) {
    case "getBytes()[B":
    case "getBytes(Ljava/nio/charset/Charset;)[B":
    case "getBytes(Ljava/lang/String;)[B": {
      const latin = (a[0] instanceof JCharset && /8859|latin|ascii/i.test(a[0].name)) || (typeof a[0] === "string" && /8859|latin|ascii/i.test(a[0]));
      const bytes = latin ? Uint8Array.from(s, (c) => (c.charCodeAt(0) < 256 ? c.charCodeAt(0) : 63)) : new TextEncoder().encode(s);
      vm.alloc(bytes.length);
      return new JArray("[B", Int8Array.from(bytes, (b) => (b << 24) >> 24));
    }
    case "getChars(II[CI)V": {
      const [b, e, arr, at] = a as [number, number, JArray, number];
      for (let i = b; i < e; i++) (arr.data as Uint16Array)[at + i - b] = s.charCodeAt(i);
      return undefined;
    }
    case "toLowerCase(Ljava/util/Locale;)Ljava/lang/String;":
      return s.toLowerCase();
    case "toUpperCase(Ljava/util/Locale;)Ljava/lang/String;":
      return s.toUpperCase();
    case "chars()Ljava/util/stream/IntStream;":
      return new JStream(Array.from(s, (_c, i) => s.charCodeAt(i)).slice(0, s.length), "I");
    case "codePoints()Ljava/util/stream/IntStream;":
      return new JStream([...s].map((c) => c.codePointAt(0)!), "I");
    case "formatted([Ljava/lang/Object;)Ljava/lang/String;":
      return javaFormat(s, a[0] === null ? [] : items(a[0], vm), vm);
    case "lines()Ljava/util/stream/Stream;":
      return new JStream(s.split(/\r\n|\r|\n/).filter((x, i, all) => i < all.length - 1 || x !== ""));
    case "codePointAt(I)I":
      return s.codePointAt(a[0] as number);
    case "codePointCount(II)I":
      return [...s.slice(a[0] as number, a[1] as number)].length;
    case "regionMatches(ILjava/lang/String;II)Z":
    case "regionMatches(ZILjava/lang/String;II)Z": {
      const ic = desc.startsWith("(Z");
      const [to, other, oo, len] = (ic ? a.slice(1) : a) as [number, string, number, number];
      if (to < 0 || oo < 0 || to + len > s.length || oo + len > other.length) return 0;
      let x = s.substr(to, len), y = other.substr(oo, len);
      if (ic && truthy(a[0])) (x = x.toLowerCase()), (y = y.toLowerCase());
      return x === y ? 1 : 0;
    }
    case "describeConstable()Ljava/util/Optional;":
      return new JOptional(s);
    case "contentEquals(Ljava/lang/CharSequence;)Z":
      return vm.str(a[0]) === s ? 1 : 0;
    case "indexOf(II)I":
      return s.indexOf(String.fromCodePoint(a[0] as number), a[1] as number);
    case "lastIndexOf(II)I":
      return s.lastIndexOf(String.fromCodePoint(a[0] as number), a[1] as number);
  }
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// Helpers for the methods above

function asJList(v: unknown, vm: VM): JList {
  if (v instanceof JList) return v;
  if (v === null) vm.throwJava("java/lang/NullPointerException", null);
  throw new HostError("UNSUPPORTED", "this operation on a game-owned list");
}
function sortList(l: unknown, cmp: unknown, vm: VM): void {
  const jl = asJList(l, vm);
  if (jl.immutable) vm.throwJava("java/lang/UnsupportedOperationException", null);
  jl.items = sortItems(jl.items, vm, cmp);
}
function sortArray(arr: JArray, cmp: unknown, vm: VM): void {
  const d = arr.data as unknown[];
  const sorted = sortItems([...d], vm, cmp);
  for (let i = 0; i < sorted.length; i++) d[i] = sorted[i];
}
function copyArray(arr: JArray, from: number, to: number, vm: VM): JArray {
  if (from < 0 || from > arr.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", String(from));
  if (to < from) vm.throwJava("java/lang/IllegalArgumentException", `${from} > ${to}`);
  vm.alloc((to - from) * 8);
  const d = arr.data as unknown as { slice(a: number, b: number): ArrayLike<unknown>; constructor: { new (n: number): { set(x: ArrayLike<unknown>): void } } };
  if (Array.isArray(arr.data)) {
    const out = (arr.data as unknown[]).slice(from, to);
    while (out.length < to - from) out.push(null);
    return new JArray(arr.type, out);
  }
  const out = new d.constructor(to - from);
  out.set(d.slice(from, Math.min(to, arr.length)));
  return new JArray(arr.type, out as never);
}
function extreme(xs: unknown[], cmp: unknown, sign: 1 | -1, vm: VM): unknown {
  if (!xs.length) vm.throwJava("java/util/NoSuchElementException", null);
  let best = xs[0];
  for (const x of xs.slice(1)) if (sign * cmpWith(vm, cmp)(x, best) > 0) best = x;
  return best;
}
function setOf(xs: unknown[], vm: VM): JSet {
  const s = new JSet("linked", null, true);
  for (const x of xs) {
    if (x === null) vm.throwJava("java/lang/NullPointerException", null);
    if (setHas(s, x, vm)) vm.throwJava("java/lang/IllegalArgumentException", `duplicate element: ${vm.str(x)}`);
    s.m.set(setKey(x), x);
  }
  return s;
}
function mapOf(pairs: [unknown, unknown][], vm: VM, immutable: boolean): JMap {
  const m = new JMap(false);
  for (const [k, v] of pairs) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, v]);
  return immutable ? Object.assign(new JMap(true), { m: m.m }) : m;
}
const rangeOf = (a: number, b: number): number[] => {
  if (b - a > 10_000_000) throw new HostError("ALLOC", `IntStream.range of ${b - a} elements`);
  return Array.from({ length: Math.max(0, b - a) }, (_, i) => a + i);
};
function charsetFor(name: string, vm: VM): JCharset {
  const n = name.toUpperCase();
  if (["UTF-8", "UTF8", "US-ASCII", "ASCII", "ISO-8859-1", "LATIN1", "UTF-16", "UTF-16LE", "UTF-16BE"].includes(n)) return new JCharset(n === "UTF8" ? "UTF-8" : n);
  vm.throwJava("java/nio/charset/UnsupportedCharsetException", name);
}
const uuidString = (u: JUuid): string => {
  const h = BigInt.asUintN(64, u.hi).toString(16).padStart(16, "0"), l = BigInt.asUintN(64, u.lo).toString(16).padStart(16, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12)}-${l.slice(0, 4)}-${l.slice(4)}`;
};

function nativeFnMethod(f: JNativeFn, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (f.iface === "java/text/Collator") {
    if (name === "setStrength" || name === "setDecomposition") return undefined;
    if (name === "getStrength") return 2; // TERTIARY
    if (name === "equals" && desc === "(Ljava/lang/String;Ljava/lang/String;)Z") return Number(f.f(a)) === 0 ? 1 : 0;
  }
  if (f.iface === "java/util/Comparator") {
    if (name === "reversed") return comparator((x, y) => Number(f.f([y, x])));
    if (name === "thenComparing" && desc === "(Ljava/util/Comparator;)Ljava/util/Comparator;") return comparator((x, y) => Number(f.f([x, y])) || cmpWith(vm, a[0])(x, y));
    if (name === "thenComparing" && desc === "(Ljava/util/function/Function;)Ljava/util/Comparator;") return comparator((x, y) => Number(f.f([x, y])) || naturalCompare(call(vm, a[0], "Function", [x]), call(vm, a[0], "Function", [y]), vm));
    if (name === "thenComparingInt") return comparator((x, y) => Number(f.f([x, y])) || Math.sign(Number(call(vm, a[0], "ToIntFunction", [x])) - Number(call(vm, a[0], "ToIntFunction", [y]))));
    if (name === "thenComparingDouble") return comparator((x, y) => Number(f.f([x, y])) || naturalCompare(call(vm, a[0], "ToDoubleFunction", [x]), call(vm, a[0], "ToDoubleFunction", [y]), vm));
  }
  // Consumer / BiConsumer / IntConsumer...: both get the same arguments, in order (Java's default).
  if (name === "andThen" && /^java\/util\/function\/(Bi|Int|Long|Double|Obj(Int|Long|Double))?Consumer$/.test(f.iface)) {
    const sam = f.iface.endsWith("BiConsumer") || f.iface.includes("Obj") ? "(Ljava/lang/Object;Ljava/lang/Object;)V" : "(Ljava/lang/Object;)V";
    return new JNativeFn(f.iface, (args) => {
      f.f(args);
      const g = a[0];
      if (g instanceof JNativeFn) g.f(args);
      else if (g instanceof JLambda) vm.callLambda(g, args);
      else if (g === null || g === undefined) vm.throwJava("java/lang/NullPointerException", null);
      else vm.callVirtual(g, "accept", sam, args);
      return undefined;
    });
  }
  if (name === "andThen" && f.iface.startsWith("java/util/function/")) return new JNativeFn(f.iface, (args) => call(vm, a[0], "Function", [f.f(args)]));
  if (name === "compose") return new JNativeFn(f.iface, ([x]) => f.f([call(vm, a[0], "Function", [x])]));
  if (name === "negate") return new JNativeFn(f.iface, (args) => (truthy(f.f(args)) ? 0 : 1));
  if (name === "equals") return f === a[0] ? 1 : 0;
  if (name === "hashCode") return vm.identityHash(f);
  if (name === "toString") return `${f.iface.replace(/\//g, ".")}$$Lambda`;
  return f.f(a);
}

function setMethod(s: JSet, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "add(Ljava/lang/Object;)Z":
      mutableSet(s, vm);
      return setAdd(s, a[0], vm) ? 1 : 0;
    case "remove(Ljava/lang/Object;)Z":
      mutableSet(s, vm);
      return setDelete(s, a[0], vm) ? 1 : 0;
    case "contains(Ljava/lang/Object;)Z":
      return setHas(s, a[0], vm) ? 1 : 0;
    case "size()I":
      return s.m.size;
    case "isEmpty()Z":
      return s.m.size === 0 ? 1 : 0;
    case "clear()V":
      mutableSet(s, vm);
      s.m.clear();
      return undefined;
    case "iterator()Ljava/util/Iterator;":
      return Object.assign(new JIterator(setItems(s, vm)), { onRemove: (x: unknown) => void setDelete(s, x, vm) });
    case "addAll(Ljava/util/Collection;)Z": {
      mutableSet(s, vm);
      let changed = false;
      for (const x of items(a[0], vm)) changed = setAdd(s, x, vm) || changed;
      return changed ? 1 : 0;
    }
    case "removeAll(Ljava/util/Collection;)Z": {
      mutableSet(s, vm);
      let changed = false;
      for (const x of items(a[0], vm)) changed = setDelete(s, x, vm) || changed;
      return changed ? 1 : 0;
    }
    case "retainAll(Ljava/util/Collection;)Z": {
      mutableSet(s, vm);
      const other = newSet("hash", items(a[0], vm), vm);
      let changed = false;
      for (const x of [...s.m.values()]) if (!setHas(other, x, vm)) changed = setDelete(s, x, vm) || changed;
      return changed ? 1 : 0;
    }
    case "containsAll(Ljava/util/Collection;)Z":
      return items(a[0], vm).every((x) => setHas(s, x, vm)) ? 1 : 0;
    case "removeIf(Ljava/util/function/Predicate;)Z": {
      mutableSet(s, vm);
      let changed = false;
      for (const x of [...s.m.values()]) if (truthy(call(vm, a[0], "Predicate", [x]))) changed = setDelete(s, x, vm) || changed;
      return changed ? 1 : 0;
    }
    case "forEach(Ljava/util/function/Consumer;)V":
      for (const x of setItems(s, vm)) call(vm, a[0], "Consumer", [x]);
      return undefined;
    case "stream()Ljava/util/stream/Stream;":
    case "parallelStream()Ljava/util/stream/Stream;":
      return new JStream(setItems(s, vm));
    case "toArray()[Ljava/lang/Object;":
      return new JArray("[Ljava/lang/Object;", setItems(s, vm));
    case "toArray([Ljava/lang/Object;)[Ljava/lang/Object;":
      return new JArray((a[0] as JArray).type, setItems(s, vm));
    case "toArray(Ljava/util/function/IntFunction;)[Ljava/lang/Object;": {
      const xs = setItems(s, vm);
      const arr = call(vm, a[0], "IntFunction", [xs.length]) as JArray;
      (arr.data as unknown[]).splice(0, xs.length, ...xs);
      return arr;
    }
    case "equals(Ljava/lang/Object;)Z":
      return utilEquals(s, a[0], vm) ? 1 : 0;
    case "hashCode()I":
      return [...s.m.values()].reduce<number>((h, x) => (h + (x === null ? 0 : javaHash(x, vm))) | 0, 0);
    case "toString()Ljava/lang/String;":
      return utilToString(s, vm);
    case "first()Ljava/lang/Object;":
    case "getFirst()Ljava/lang/Object;":
    case "last()Ljava/lang/Object;":
    case "getLast()Ljava/lang/Object;": {
      const xs = setItems(s, vm);
      if (!xs.length) vm.throwJava("java/util/NoSuchElementException", null);
      return key.startsWith("first") || key.startsWith("getFirst") ? xs[0] : xs[xs.length - 1];
    }
    case "pollFirst()Ljava/lang/Object;":
    case "pollLast()Ljava/lang/Object;": {
      mutableSet(s, vm);
      const xs = setItems(s, vm);
      if (!xs.length) return null;
      const x = key.startsWith("pollFirst") ? xs[0] : xs[xs.length - 1];
      setDelete(s, x, vm);
      return x;
    }
  }
  return NOT_UTIL;
}

function optPrimMethod(o: JOptionalPrim, name: string, a: unknown[], vm: VM): unknown {
  switch (name) {
    case "isPresent":
      return o.v === null ? 0 : 1;
    case "isEmpty":
      return o.v === null ? 1 : 0;
    case "getAsInt":
    case "getAsLong":
    case "getAsDouble":
    case "orElseThrow":
      if (o.v === null) vm.throwJava("java/util/NoSuchElementException", "No value present");
      return o.v;
    case "orElse":
      return o.v === null ? a[0] : o.v;
    case "ifPresent":
      if (o.v !== null) call(vm, a[0], "IntConsumer", [o.v]);
      return undefined;
    case "toString":
      return utilToString(o, vm);
  }
  return NOT_UTIL;
}

function listIterMethod(it: JListIter, key: string, a: unknown[], vm: VM): unknown {
  const xs = it.l.items;
  switch (key) {
    case "hasNext()Z":
      return it.i < xs.length ? 1 : 0;
    case "next()Ljava/lang/Object;":
      if (it.i >= xs.length) vm.throwJava("java/util/NoSuchElementException", null);
      it.last = it.i;
      return xs[it.i++];
    case "hasPrevious()Z":
      return it.i > 0 ? 1 : 0;
    case "previous()Ljava/lang/Object;":
      if (it.i <= 0) vm.throwJava("java/util/NoSuchElementException", null);
      it.last = --it.i;
      return xs[it.i];
    case "nextIndex()I":
      return it.i;
    case "previousIndex()I":
      return it.i - 1;
    case "remove()V":
      if (it.last < 0) vm.throwJava("java/lang/IllegalStateException", null);
      xs.splice(it.last, 1);
      if (it.last < it.i) it.i--;
      it.last = -1;
      return undefined;
    case "set(Ljava/lang/Object;)V":
      if (it.last < 0) vm.throwJava("java/lang/IllegalStateException", null);
      xs[it.last] = a[0];
      return undefined;
    case "add(Ljava/lang/Object;)V":
      xs.splice(it.i++, 0, a[0]);
      it.last = -1;
      return undefined;
  }
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// Streams

const primOfDesc = (d: string): "I" | "J" | "D" | null => (d.endsWith("IntStream;") ? "I" : d.endsWith("LongStream;") ? "J" : d.endsWith("DoubleStream;") ? "D" : null);
function streamMethod(st: JStream, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const p = st.prim;
  const fnKind = (k: string) => k as keyof typeof SAM;
  // Lambdas get primitive values on primitive streams; the SAM kind only matters for mod classes.
  const pred = p === "I" ? "IntPredicate" : "Predicate";
  const test = (x: unknown) => truthy(call(vm, a[0], fnKind(pred), [x]));
  const mapped = (kind: string, prim: JStream["prim"]) => st.then(() => (x, next) => next(call(vm, a[0], fnKind(kind), [x])), prim);
  switch (name) {
    // Intermediate operations: stages, run when a terminal operation pulls.
    case "filter":
      return st.then(() => (x, next) => (test(x) ? next(x) : true));
    case "map":
      return mapped(p === "I" ? "IntUnaryOperator" : "Function", p);
    case "mapToInt":
      return mapped("ToIntFunction", "I");
    case "mapToLong":
      return mapped("ToLongFunction", "J");
    case "mapToDouble":
      return mapped("ToDoubleFunction", "D");
    case "mapToObj":
      return mapped("IntFunction", null);
    case "boxed":
      return st.then(() => (x, next) => next(box(p ?? "I", x)), null);
    case "asDoubleStream":
      return st.then(() => (x, next) => next(Number(x)), "D");
    case "asLongStream":
      return st.then(() => (x, next) => next(BigInt(x as number)), "J");
    case "flatMap":
      return st.then(
        () => (x, next) => {
          for (const y of items(call(vm, a[0], "Function", [x]), vm)) if (!next(y)) return false;
          return true;
        },
        primOfDesc(desc),
      );
    case "peek":
      return st.then(() => (x, next) => (call(vm, a[0], p === "I" ? "IntConsumer" : "Consumer", [x]), next(x)));
    case "limit": {
      const n = Number(a[0]);
      return st.then(() => {
        let taken = 0;
        return (x, next) => {
          if (taken >= n) return false;
          taken++;
          return next(x) && taken < n;
        };
      });
    }
    case "skip": {
      const n = Number(a[0]);
      return st.then(() => {
        let seen = 0;
        return (x, next) => (seen++ < n ? true : next(x));
      });
    }
    case "takeWhile":
      return st.then(() => (x, next) => (test(x) ? next(x) : false));
    case "dropWhile":
      return st.then(() => {
        let dropping = true;
        return (x, next) => {
          if (dropping && test(x)) return true;
          dropping = false;
          return next(x);
        };
      });
    // Short-circuiting terminal operations: stop pulling at the answer.
    case "anyMatch":
    case "noneMatch": {
      let hit = false;
      st.each((x) => !(hit = test(x)));
      return (name === "anyMatch") === hit ? 1 : 0;
    }
    case "allMatch": {
      let all = true;
      st.each((x) => (all = test(x)));
      return all ? 1 : 0;
    }
    case "findFirst":
    case "findAny": {
      let found: unknown = null;
      let has = false;
      st.each((x) => ((found = x), (has = true), false));
      return p ? new JOptionalPrim(p, has ? (found as number) : null) : new JOptional(has ? found : null);
    }
    case "forEach":
    case "forEachOrdered":
      st.each((x) => (call(vm, a[0], p === "I" ? "IntConsumer" : "Consumer", [x]), true));
      return undefined;
  }
  const xs = st.items;
  switch (name) {
    case "distinct": {
      if (p) return new JStream([...new Set(xs)], p);
      return new JStream([...newSet("linked", xs, vm).m.values()]);
    }
    case "sorted":
      return new JStream(p ? [...xs].sort((x, y) => ((x as number) < (y as number) ? -1 : (x as number) > (y as number) ? 1 : 0)) : sortItems(xs, vm, a.length ? a[0] : null), p);
    case "collect":
      // collect(supplier, accumulator, combiner): a container from the supplier, each item added to it.
      if (a.length === 3 && !p) {
        const box = call(vm, a[0], "Supplier", []);
        for (const x of xs) call(vm, a[1], "BiConsumer", [box, x]);
        return box;
      }
      if (a.length !== 1) return NOT_UTIL;
      if (a[0] instanceof JCollector) return collect(a[0], xs, vm);
      if (a[0] === null || a[0] === undefined) vm.throwJava("java/lang/NullPointerException", null);
      // Any other Collector (a mod's own class, ShulkerBoxTooltip's config tree): its supplier,
      // accumulator and finisher, as the JDK's sequential collect does.
      {
        const c = a[0];
        const box = call(vm, vm.callVirtual(c, "supplier", "()Ljava/util/function/Supplier;", []), "Supplier", []);
        const acc = vm.callVirtual(c, "accumulator", "()Ljava/util/function/BiConsumer;", []);
        for (const x of xs) call(vm, acc, "BiConsumer", [box, x]);
        return call(vm, vm.callVirtual(c, "finisher", "()Ljava/util/function/Function;", []), "Function", [box]);
      }
    case "toList":
      return new JList([...xs], true);
    case "toArray":
      if (p) return new JArray(`[${p}`, p === "I" ? Int32Array.from(xs as number[]) : p === "D" ? Float64Array.from(xs as number[]) : BigInt64Array.from(xs as bigint[]));
      if (a.length) {
        const arr = call(vm, a[0], "IntFunction", [xs.length]) as JArray;
        (arr.data as unknown[]).splice(0, xs.length, ...xs);
        return arr;
      }
      return new JArray("[Ljava/lang/Object;", [...xs]);
    case "reduce": {
      if (a.length === 1) {
        if (!xs.length) return p ? new JOptionalPrim(p, null) : new JOptional(null);
        let acc = xs[0];
        for (const x of xs.slice(1)) acc = call(vm, a[0], p === "I" ? "IntBinaryOperator" : "BinaryOperator", [acc, x]);
        return p ? new JOptionalPrim(p, acc as number) : new JOptional(acc);
      }
      let acc = a[0];
      for (const x of xs) acc = call(vm, a[1], p === "I" ? "IntBinaryOperator" : "BiFunction", [acc, x]);
      return acc;
    }
    case "count":
      return BigInt(xs.length);
    case "sum":
      if (p === "J") return xs.reduce<bigint>((s, x) => BigInt.asIntN(64, s + (x as bigint)), 0n);
      if (p === "I") return xs.reduce<number>((s, x) => (s + (x as number)) | 0, 0);
      return xs.reduce<number>((s, x) => s + (x as number), 0);
    case "average":
      return new JOptionalPrim("D", xs.length ? xs.reduce<number>((s, x) => s + Number(x), 0) / xs.length : null);
    case "min":
    case "max": {
      if (p) {
        if (!xs.length) return new JOptionalPrim(p, null);
        const v = xs.reduce((b, x) => (name === "min" ? ((x as number) < (b as number) ? x : b) : (x as number) > (b as number) ? x : b));
        return new JOptionalPrim(p, v as number);
      }
      if (!xs.length) return new JOptional(null);
      return new JOptional(extreme(xs, a[0], name === "max" ? 1 : -1, vm));
    }
    case "iterator":
      return new JIterator([...xs]);
    case "close":
    case "parallel":
    case "sequential":
    case "unordered":
    case "onClose":
      return name === "close" ? undefined : st;
  }
  return NOT_UTIL;
}

export function collect(c: JCollector, xs: unknown[], vm: VM): unknown {
  const a = c.args;
  switch (c.kind) {
    case "of": {
      // Collector.of(supplier, accumulator, combiner, [finisher,] characteristics...)
      const box = call(vm, a[0], "Supplier", []);
      for (const x of xs) call(vm, a[1], "BiConsumer", [box, x]);
      return a.length === 5 ? call(vm, a[3], "Function", [box]) : box;
    }
    case "toList":
      return new JList([...xs]);
    case "toUnmodifiableList":
      return new JList([...xs], true);
    case "toSet":
      return newSet("hash", xs, vm);
    case "toUnmodifiableSet":
      return newSet("hash", xs, vm, true);
    case "joining": {
      const [sep, pre, suf] = a.map((x) => vm.str(x));
      return `${pre ?? ""}${xs.map((x) => vm.str(x)).join(sep ?? "")}${suf ?? ""}`;
    }
    case "toMap": {
      const m = (a[3] ? call(vm, a[3], "Supplier", []) : new JMap()) as JMap;
      for (const x of xs) {
        const k = call(vm, a[0], "Function", [x]);
        const v = call(vm, a[1], "Function", [x]);
        const has = truthy(vm.callVirtual(m, "containsKey", "(Ljava/lang/Object;)Z", [k]));
        if (has && !a[2]) vm.throwJava("java/lang/IllegalStateException", `Duplicate key ${vm.str(k)}`);
        const nv = has ? call(vm, a[2], "BinaryOperator", [vm.callVirtual(m, "get", "(Ljava/lang/Object;)Ljava/lang/Object;", [k]), v]) : v;
        vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, nv]);
      }
      return m;
    }
    case "groupingBy": {
      // groupingBy(classifier[, mapFactory], downstream)
      const down = a.length === 3 ? a[2] : a[1];
      const groups = a.length === 3 ? (call(vm, a[1], "Supplier", []) as JMap) : new JMap();
      const order: [unknown, unknown[]][] = [];
      for (const x of xs) {
        const k = call(vm, a[0], "Function", [x]);
        let g = order.find(([kk]) => kk === k || (k !== null && javaEquals(kk, k, vm)));
        if (!g) order.push((g = [k, []]));
        g[1].push(x);
      }
      for (const [k, g] of order) vm.callVirtual(groups, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, down instanceof JCollector ? collect(down, g, vm) : new JList(g)]);
      return groups;
    }
    case "partitioningBy": {
      const m = new JMap();
      const t: unknown[] = [], f: unknown[] = [];
      for (const x of xs) (truthy(call(vm, a[0], "Predicate", [x])) ? t : f).push(x);
      const fin = (g: unknown[]) => (a[1] instanceof JCollector ? collect(a[1], g, vm) : new JList(g));
      vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [box("Z", 0), fin(f)]);
      vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [box("Z", 1), fin(t)]);
      return m;
    }
    case "summarizingInt":
    case "summarizingLong":
    case "summarizingDouble": {
      const k = c.kind === "summarizingInt" ? "I" : c.kind === "summarizingLong" ? "J" : "D";
      const st = more.moreConstruct(k === "I" ? "java/util/IntSummaryStatistics" : k === "J" ? "java/util/LongSummaryStatistics" : "java/util/DoubleSummaryStatistics", "()V", [], vm);
      for (const x of xs) vm.callVirtual(st, "accept", `(${k})V`, [call(vm, a[0], k === "I" ? "ToIntFunction" : k === "J" ? "ToLongFunction" : "ToDoubleFunction", [x])]);
      return st;
    }
    case "summingLong": {
      let n = 0n;
      for (const x of xs) n += BigInt(call(vm, a[0], "ToLongFunction", [x]) as bigint);
      return box("J", n);
    }
    case "summingDouble": {
      let n = 0;
      for (const x of xs) n += Number(call(vm, a[0], "ToDoubleFunction", [x]));
      return box("D", n);
    }
    case "averagingInt":
    case "averagingDouble": {
      let n = 0;
      for (const x of xs) n += Number(call(vm, a[0], c.kind === "averagingInt" ? "ToIntFunction" : "ToDoubleFunction", [x]));
      return box("D", xs.length ? n / xs.length : 0);
    }
    case "toUnmodifiableMap": {
      const m = new JMap();
      for (const x of xs) {
        const k = call(vm, a[0], "Function", [x]);
        if (truthy(vm.callVirtual(m, "containsKey", "(Ljava/lang/Object;)Z", [k]))) vm.throwJava("java/lang/IllegalStateException", `Duplicate key ${vm.str(k)}`);
        vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, call(vm, a[1], "Function", [x])]);
      }
      return m;
    }
    case "reducing": {
      let acc = a[0];
      for (const x of xs) acc = call(vm, a[1], "BinaryOperator", [acc, x]);
      return acc;
    }
    case "minBy":
    case "maxBy": {
      let best: unknown = undefined;
      for (const x of xs) {
        if (best === undefined) best = x;
        else {
          const d = Number(call(vm, a[0], "Comparator", [x, best]));
          if (c.kind === "minBy" ? d < 0 : d > 0) best = x;
        }
      }
      return new JOptional(best === undefined ? null : best);
    }
    case "filtering":
      return collect(a[1] as JCollector, xs.filter((x) => truthy(call(vm, a[0], "Predicate", [x]))), vm);
    case "flatMapping": {
      const out: unknown[] = [];
      for (const x of xs) {
        const st = call(vm, a[0], "Function", [x]);
        if (st instanceof JStream) out.push(...st.items);
      }
      return collect(a[1] as JCollector, out, vm);
    }
    case "collectingAndThen":
      return call(vm, a[1], "Function", [collect(a[0] as JCollector, xs, vm)]);
    case "counting":
      return box("J", BigInt(xs.length));
    case "summingInt":
      return box("I", xs.reduce<number>((s, x) => (s + Number(call(vm, a[0], "ToIntFunction", [x]))) | 0, 0));
    case "toCollection": {
      const target = call(vm, a[0], "Supplier", []);
      for (const x of xs) vm.callVirtual(target, "add", "(Ljava/lang/Object;)Z", [x]);
      return target;
    }
    case "mapping":
      return collect(a[1] as JCollector, xs.map((x) => call(vm, a[0], "Function", [x])), vm);
  }
  throw new HostError("UNSUPPORTED", `Collectors.${c.kind}`);
}

// ---------------------------------------------------------------------------------------------
// Regex

function newPattern(src: string, flags: number, vm: VM): JPattern {
  let s = src;
  let f = "u";
  if (flags & 2) f += "i";
  if (flags & 8) f += "m";
  if (flags & 32) f += "s";
  if (flags & 16) s = s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const lead = /^\(\?([imsx]+)\)/.exec(s);
  if (lead) {
    s = s.slice(lead[0].length);
    for (const c of lead[1]) if (c !== "x" && !f.includes(c)) f += c;
  }
  // \Q...\E quoting, possessive quantifiers and atomic groups (approximated).
  s = s.replace(/\\Q([\s\S]*?)(\\E|$)/g, (_m, q: string) => q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  s = s.replace(/([*+?}])\+/g, "$1").replace(/\(\?>/g, "(?:");
  try {
    return new JPattern(src, new RegExp(s, `${f}g`));
  } catch {
    try {
      return new JPattern(src, new RegExp(s, `${f.replace("u", "")}g`));
    } catch (e) {
      vm.throwJava("java/util/regex/PatternSyntaxException", `${(e as Error).message} near "${src}"`);
    }
  }
}
function wholeMatch(p: JPattern, s: string): RegExpExecArray | null {
  const re = new RegExp(`^(?:${p.re.source})$`, p.re.flags.replace("g", ""));
  return re.exec(s);
}
function patternMethod(p: JPattern, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "matcher(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;":
      return new JMatcher(p, vm.str(a[0]));
    case "pattern()Ljava/lang/String;":
    case "toString()Ljava/lang/String;":
      return p.src;
    case "split(Ljava/lang/CharSequence;)[Ljava/lang/String;": {
      const s = vm.str(a[0]);
      const parts = s === "" ? [""] : s.split(new RegExp(p.re.source, p.re.flags.replace("g", "")));
      while (parts.length > 1 && parts[parts.length - 1] === "") parts.pop();
      if (parts.length > 1 && parts[0] === "" && s.length && new RegExp(`^(?:${p.re.source})`, p.re.flags.replace("g", "")).exec(s)?.[0] === "") parts.shift();
      return new JArray("[Ljava/lang/String;", parts);
    }
    case "split(Ljava/lang/CharSequence;I)[Ljava/lang/String;": {
      // limit > 0: at most limit parts, the last keeps the rest; 0: trailing empties dropped; < 0: all kept.
      const s = vm.str(a[0]);
      const limit = a[1] as number;
      if (limit === 0) return patternMethod(p, "split(Ljava/lang/CharSequence;)[Ljava/lang/String;", [s], vm);
      const re = new RegExp(p.re.source, p.re.flags.includes("g") ? p.re.flags : p.re.flags + "g");
      const parts: string[] = [];
      let last = 0;
      for (const m of s.matchAll(re)) {
        if (limit > 0 && parts.length === limit - 1) break;
        if (m[0] === "" && (m.index === 0 || m.index === last)) continue;
        parts.push(s.slice(last, m.index));
        last = m.index! + m[0].length;
      }
      parts.push(s.slice(last));
      return new JArray("[Ljava/lang/String;", parts);
    }
    case "asPredicate()Ljava/util/function/Predicate;":
      return new JNativeFn("java/util/function/Predicate", ([x]) => (new RegExp(p.re.source, p.re.flags.replace("g", "")).test(vm.str(x)) ? 1 : 0));
    case "flags()I":
      return (p.re.flags.includes("i") ? 2 : 0) | (p.re.flags.includes("m") ? 8 : 0) | (p.re.flags.includes("s") ? 32 : 0);
  }
  return NOT_UTIL;
}
function matcherMethod(m: JMatcher, key: string, a: unknown[], vm: VM): unknown {
  const need = () => {
    if (!m.m) vm.throwJava("java/lang/IllegalStateException", "No match found");
    return m.m;
  };
  switch (key) {
    case "matches()Z":
      m.m = wholeMatch(m.p, m.s);
      return m.m ? 1 : 0;
    case "lookingAt()Z": {
      const re = new RegExp(`^(?:${m.p.re.source})`, m.p.re.flags.replace("g", ""));
      m.m = re.exec(m.s);
      return m.m ? 1 : 0;
    }
    case "find()Z": {
      const re = new RegExp(m.p.re.source, m.p.re.flags);
      const end = m.re ?? m.s.length;
      re.lastIndex = Math.max(m.pos, m.rs);
      m.m = re.lastIndex <= end ? re.exec(m.re === null ? m.s : m.s.slice(0, end)) : null;
      if (m.m) m.pos = m.m[0].length === 0 ? m.m.index + 1 : m.m.index + m.m[0].length;
      return m.m ? 1 : 0;
    }
    case "find(I)Z":
      m.pos = a[0] as number;
      return matcherMethod(m, "find()Z", [], vm);
    case "group()Ljava/lang/String;":
      return need()[0];
    case "group(I)Ljava/lang/String;": {
      const g = need();
      if ((a[0] as number) >= g.length) vm.throwJava("java/lang/IndexOutOfBoundsException", `No group ${a[0]}`);
      return g[a[0] as number] ?? null;
    }
    case "group(Ljava/lang/String;)Ljava/lang/String;":
      return need().groups?.[vm.str(a[0])] ?? null;
    case "groupCount()I":
      return new RegExp(`${m.p.re.source}|`, m.p.re.flags.replace("g", "")).exec("")!.length - 1;
    case "start()I":
      return need().index;
    case "end()I":
      return need().index + need()[0].length;
    case "start(I)I":
    case "end(I)I": {
      const g = need();
      const sub = g[a[0] as number];
      if (sub === undefined) return -1;
      const at = (a[0] as number) === 0 ? g.index : m.s.indexOf(sub, g.index);
      return key.startsWith("start") ? at : at + sub.length;
    }
    case "reset()Ljava/util/regex/Matcher;":
      m.pos = 0;
      m.m = null;
      m.rs = 0;
      m.re = null;
      return m;
    case "region(II)Ljava/util/regex/Matcher;": {
      const [st, en] = a as number[];
      if (st < 0 || en < st || en > m.s.length) vm.throwJava("java/lang/IndexOutOfBoundsException", `start ${st}, end ${en}`);
      m.rs = st;
      m.re = en;
      m.pos = st;
      m.m = null;
      return m;
    }
    case "regionStart()I":
      return m.rs;
    case "regionEnd()I":
      return m.re ?? m.s.length;
    case "reset(Ljava/lang/CharSequence;)Ljava/util/regex/Matcher;":
      m.s = vm.str(a[0]);
      m.pos = 0;
      m.m = null;
      m.rs = 0;
      m.re = null;
      return m;
    case "replaceAll(Ljava/lang/String;)Ljava/lang/String;":
      return m.s.replace(new RegExp(m.p.re.source, m.p.re.flags), javaRepl(vm.str(a[0])));
    case "replaceFirst(Ljava/lang/String;)Ljava/lang/String;":
      return m.s.replace(new RegExp(m.p.re.source, m.p.re.flags.replace("g", "")), javaRepl(vm.str(a[0])));
    case "hitEnd()Z":
      return m.pos >= m.s.length ? 1 : 0;
  }
  return NOT_UTIL;
}
const javaRepl = (r: string): string => r.replace(/\\(.)|\$\{(\w+)\}/g, (_m, c: string | undefined, n: string | undefined) => (n !== undefined ? `$<${n}>` : c === "$" ? "$$" : c!));

function uuidMethod(u: JUuid, key: string, a: unknown[]): unknown {
  switch (key) {
    case "toString()Ljava/lang/String;":
      return uuidString(u);
    case "getMostSignificantBits()J":
      return u.hi;
    case "getLeastSignificantBits()J":
      return u.lo;
    case "equals(Ljava/lang/Object;)Z":
      return a[0] instanceof JUuid && a[0].hi === u.hi && a[0].lo === u.lo ? 1 : 0;
    case "hashCode()I": {
      const x = u.hi ^ u.lo;
      return Number(BigInt.asIntN(32, (x >> 32n) ^ x));
    }
    case "version()I":
      return Number((u.hi >> 12n) & 0xfn);
  }
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// String.format (java.util.Formatter subset: %s %S %d %x %X %o %f %e %g %c %b %n %% with flags,
// width, precision and argument indexes)

export function javaFormat(fmt: string, args: unknown[], vm: VM): string {
  let next = 0;
  return fmt.replace(/%(\d+\$)?([-#+ 0,(<]*)(\d+)?(\.\d+)?([a-zA-Z%])/g, (all, idx: string | undefined, flags: string, width: string | undefined, prec: string | undefined, conv: string) => {
    if (conv === "%") return pad("%", flags, width);
    if (conv === "n") return "\n";
    const argI = flags.includes("<") ? next - 1 : idx ? Number(idx.slice(0, -1)) - 1 : next++;
    if (argI >= args.length) vm.throwJava("java/util/MissingFormatArgumentException", `Format specifier '${all}'`);
    let v = args[argI];
    // %x / %o of a negative Byte or Short: unsigned within its own width (2^8, 2^16), as Formatter.
    const narrow = v instanceof JBox && (v.cls === "java/lang/Byte" || v.cls === "java/lang/Short") ? (v.cls === "java/lang/Byte" ? 0xff : 0xffff) : 0;
    if (v instanceof JBox) v = v.cls === "java/lang/Character" ? String.fromCharCode(v.v as number) : v.cls === "java/lang/Boolean" ? v.v === 1 : v.v;
    const p = prec ? Number(prec.slice(1)) : undefined;
    let out: string;
    switch (conv.toLowerCase()) {
      case "s":
        out = v === null ? "null" : typeof v === "boolean" ? String(v) : typeof v === "number" || typeof v === "bigint" ? String(v) : vm.str(v);
        if (p !== undefined) out = out.slice(0, p);
        break;
      case "b":
        out = v === null ? "false" : typeof v === "boolean" ? String(v) : "true";
        break;
      case "c":
        out = typeof v === "number" ? String.fromCodePoint(v) : String(v);
        break;
      case "d": {
        if (typeof v !== "number" && typeof v !== "bigint") vm.throwJava("java/util/IllegalFormatConversionException", `d != ${typeof v}`);
        const neg = typeof v === "bigint" ? v < 0n : v < 0;
        let digits = (typeof v === "bigint" ? (neg ? -v : v) : Math.abs(Math.trunc(v))).toString();
        if (flags.includes(",")) digits = digits.replace(/\B(?=(\d{3})+(?!\d))/g, ",");
        out = (neg ? "-" : flags.includes("+") ? "+" : flags.includes(" ") ? " " : "") + digits;
        if (flags.includes("0") && width && out.length < Number(width)) out = out.replace(/^([+\- ]?)/, (s) => s + "0".repeat(Number(width) - out.length));
        break;
      }
      case "x":
      case "o": {
        const radix = conv.toLowerCase() === "x" ? 16 : 8;
        out = typeof v === "bigint" ? BigInt.asUintN(64, v).toString(radix) : ((narrow ? (v as number) & narrow : (v as number)) >>> 0).toString(radix);
        if (flags.includes("#")) out = (radix === 16 ? "0x" : "0") + out;
        if (flags.includes("0") && width && out.length < Number(width)) out = "0".repeat(Number(width) - out.length) + out;
        break;
      }
      case "f":
      case "e":
      case "g": {
        const n = Number(v);
        const pp = p ?? 6;
        out = Number.isNaN(n) ? "NaN" : !Number.isFinite(n) ? (n > 0 ? "Infinity" : "-Infinity") : conv.toLowerCase() === "f" ? n.toFixed(pp) : conv.toLowerCase() === "e" ? n.toExponential(pp).replace(/e([+-])(\d)$/, "e$10$2") : n.toPrecision(pp === 0 ? 1 : pp);
        if (flags.includes(",") && conv.toLowerCase() === "f") out = out.replace(/^(-?\d+)/, (s) => s.replace(/\B(?=(\d{3})+(?!\d))/g, ","));
        if (flags.includes("+") && n >= 0) out = "+" + out;
        if (flags.includes("0") && width && out.length < Number(width)) out = out.replace(/^([+-]?)/, (s) => s + "0".repeat(Number(width) - out.length));
        break;
      }
      case "h":
        out = v === null ? "null" : (javaHash(v, vm) >>> 0).toString(16);
        break;
      default:
        vm.throwJava("java/util/UnknownFormatConversionException", `Conversion = '${conv}'`);
    }
    if (conv !== conv.toLowerCase()) out = out.toUpperCase();
    return pad(out, flags, width);
  });
}
function pad(s: string, flags: string, width: string | undefined): string {
  const w = width ? Number(width) : 0;
  if (s.length >= w) return s;
  return flags.includes("-") ? s + " ".repeat(w - s.length) : " ".repeat(w - s.length) + s;
}


// ---------------------------------------------------------------------------------------------
// ServiceLoader: providers listed in the mods' META-INF/services files, made on demand (in the
// calling mod's interpreter, which sees every loaded mod's classes).

const SL = "java/util/ServiceLoader";
for (const d of ["(Ljava/lang/Class;)Ljava/util/ServiceLoader;", "(Ljava/lang/Class;Ljava/lang/ClassLoader;)Ljava/util/ServiceLoader;"]) {
  def(S(SL, "load", d), ([c]) => new JServiceLoader((c as JClassRef).name));
}
def(S(SL, "loadInstalled", "(Ljava/lang/Class;)Ljava/util/ServiceLoader;"), ([c]) => new JServiceLoader((c as JClassRef).name));

function serviceProviders(sl: JServiceLoader, vm: VM): JServiceProvider[] {
  const names = vm.serviceProviders?.(sl.service) ?? [];
  const made = new Map<string, unknown>();
  return names.map(
    (n) =>
      new JServiceProvider(n, () => {
        if (made.has(n)) return made.get(n);
        if (!vm.newObject) throw new HostError("UNSUPPORTED", "ServiceLoader outside a mod runtime");
        const o = vm.newObject(n, "()V", []);
        made.set(n, o);
        return o;
      }),
  );
}

function serviceLoaderMethod(sl: JServiceLoader, name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "iterator":
      return new JIterator(serviceProviders(sl, vm).map((p) => p.get()));
    case "stream":
      return new JStream(serviceProviders(sl, vm));
    case "findFirst": {
      const p = serviceProviders(sl, vm)[0];
      return new JOptional(p ? p.get() : null);
    }
    case "forEach":
      for (const p of serviceProviders(sl, vm)) call(vm, args[0], "Consumer", [p.get()]);
      return undefined;
    case "reload":
      return undefined;
    case "toString":
      return `java.util.ServiceLoader[${sl.service.replace(/\//g, ".")}]`;
    case "hashCode":
      return vm.identityHash(sl);
  }
  return NOT_UTIL;
}

// ---------------------------------------------------------------------------------------------
// Guava caches

def(S("com/google/common/cache/CacheBuilder", "newBuilder", "()Lcom/google/common/cache/CacheBuilder;"), () => new JCacheBuilder());
def(S("com/google/common/cache/CacheBuilder", "from", "(Ljava/lang/String;)Lcom/google/common/cache/CacheBuilder;"), () => new JCacheBuilder());
def(S("com/google/common/cache/CacheLoader", "from", "(Lcom/google/common/base/Function;)Lcom/google/common/cache/CacheLoader;"), ([f], vm) => new JNativeFn("com/google/common/cache/CacheLoader", ([k]) => vm.callVirtual(f, "apply", "(Ljava/lang/Object;)Ljava/lang/Object;", [k])));
def(S("com/google/common/cache/CacheLoader", "from", "(Lcom/google/common/base/Supplier;)Lcom/google/common/cache/CacheLoader;"), ([f], vm) => new JNativeFn("com/google/common/cache/CacheLoader", () => vm.callVirtual(f, "get", "()Ljava/lang/Object;", [])));

function cacheMethod(c: JCache, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const O = "Ljava/lang/Object;";
  const get = (k: unknown) => vm.callVirtual(c.m, "get", `(${O})${O}`, [k]);
  const put = (k: unknown, v: unknown) => vm.callVirtual(c.m, "put", `(${O}${O})${O}`, [k, v]);
  /** A missing value: from the Callable given to get(k, callable), else the builder's CacheLoader. */
  const load = (k: unknown, callable: unknown): unknown => {
    const v = callable !== null ? call(vm, callable, "Callable", []) : vm.callVirtual(c.loader, "load", `(${O})${O}`, [k]);
    if (v === null || v === undefined) vm.throwJava("com/google/common/cache/CacheLoader$InvalidCacheLoadException", `CacheLoader returned null for key ${vm.str(k)}.`);
    put(k, v);
    return v;
  };
  switch (name) {
    case "getIfPresent":
      return get(a[0]);
    case "get":
    case "getUnchecked":
    case "apply": {
      const hit = get(a[0]);
      if (hit !== null && hit !== undefined) return hit;
      if (desc.includes("Callable")) return load(a[0], a[1]);
      if (c.loader === null) vm.throwJava("java/lang/UnsupportedOperationException", null);
      return load(a[0], null);
    }
    case "put":
      put(a[0], a[1]);
      return undefined;
    case "putAll":
      vm.callVirtual(c.m, "putAll", "(Ljava/util/Map;)V", [a[0]]);
      return undefined;
    case "invalidate":
      vm.callVirtual(c.m, "remove", `(${O})${O}`, [a[0]]);
      return undefined;
    case "invalidateAll":
      if (!a.length) c.m.m.clear();
      else for (const k of items(a[0], vm)) vm.callVirtual(c.m, "remove", `(${O})${O}`, [k]);
      return undefined;
    case "size":
      return BigInt(c.m.m.size);
    case "asMap":
      return c.m;
    case "cleanUp":
    case "refresh":
      return undefined;
    case "getAllPresent": {
      const out = new JMap();
      for (const k of items(a[0], vm)) {
        const v = get(k);
        if (v !== null && v !== undefined) vm.callVirtual(out, "put", `(${O}${O})${O}`, [k, v]);
      }
      return out;
    }
    case "toString":
      return "LocalCache";
    case "hashCode":
      return vm.identityHash(c);
    case "equals":
      return a[0] === c ? 1 : 0;
  }
  return NOT_UTIL;
}
