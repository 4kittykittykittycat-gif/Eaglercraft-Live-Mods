/**
 * Libraries the game ships that the build doesn't bridge (only Gson, Guava collect/base, JOML and fastutil
 * are: src/owners.ts LIB_PREFIXES), for the calls near-working mods made in run 49045084209:
 *
 *   commons-lang3   MutableInt / MutableLong / MutableFloat / MutableDouble / MutableBoolean, MutablePair
 *   commons-io      IOUtils.closeQuietly, FileUtils.write / writeStringToFile / readFileToString
 *   Mixin           the service/environment calls mods make from their plugins and entrypoints
 *                   (TargetSelector.register, MixinService.getService, getGlobalPropertyService,
 *                   MixinEnvironment.getCurrentEnvironment, Mixins.addConfiguration): mixins here are
 *                   applied by the live mods runtime, so these answer as a loaded environment would
 *   LWJGL           Platform.get() and ALC10.alcGetCurrentContext() (what a mod checks before native code)
 *
 * Clean-room: from the libraries' public API documentation (names, descriptors, documented behaviour).
 */
import { JArray, JBox, JavaThrow } from "./values.ts";
import { box, type VM } from "./classlib.ts";
import { readFile, writeFile } from "./vfs.ts";

export const NOT_LIB = Symbol("not lib");

const ML = "org/apache/commons/lang3/mutable/";
type NumKind = "I" | "J" | "F" | "D" | "Z" | "B" | "S";
const MUTABLE_KIND: Record<string, NumKind> = { MutableInt: "I", MutableLong: "J", MutableFloat: "F", MutableDouble: "D", MutableBoolean: "Z", MutableByte: "B", MutableShort: "S" };
const KIND_NAME = Object.fromEntries(Object.entries(MUTABLE_KIND).map(([k, v]) => [v, k])) as Record<NumKind, string>;

/** commons-lang3 Mutable{Int,Long,Float,Double,Boolean,Byte,Short}: a number (a bigint for longs). */
export class JMutableNum {
  constructor(
    readonly kind: NumKind,
    public v: number | bigint,
  ) {}
}
/** commons-lang3 MutablePair (Pair, Map.Entry). */
export class JMutablePair {
  constructor(
    public l: unknown,
    public r: unknown,
  ) {}
}
/** Mixin's service, property service and environment: answers a loaded environment would give. */
export class JMixinStub {
  readonly props = new Map<string, unknown>();
  constructor(readonly kind: "service" | "properties" | "environment") {}
}
/** LWJGL's Platform constant. */
export class JLwjglPlatform {
  constructor(readonly name: string) {}
}

const PLATFORMS = new Map(["WINDOWS", "MACOSX", "LINUX", "FREEBSD"].map((n) => [n, new JLwjglPlatform(n)]));
const SERVICE = new JMixinStub("service");
const PROPERTIES = new JMixinStub("properties");
const ENVIRONMENT = new JMixinStub("environment");

/** A number of kind k, from any numeric Java value. */
function asKind(k: NumKind, x: unknown): number | bigint {
  const n = typeof x === "bigint" ? Number(x) : Number(x ?? 0);
  switch (k) {
    case "J":
      return typeof x === "bigint" ? BigInt.asIntN(64, x) : BigInt(Math.trunc(n));
    case "I":
      return n | 0;
    case "S":
      return (n << 16) >> 16;
    case "B":
      return (n << 24) >> 24;
    case "F":
      return Math.fround(n);
    case "Z":
      return n ? 1 : 0;
    default:
      return n;
  }
}
const numOf = (v: number | bigint) => (typeof v === "bigint" ? Number(v) : v);
/** Java's Number value of x (a JMutableNum or a boxed/primitive value). */
const numArg = (x: unknown): number | bigint => (x instanceof JMutableNum ? x.v : typeof x === "bigint" ? x : x instanceof JBox ? x.v : Number(x));

export function libClasses(v: object): string[] | undefined {
  if (v instanceof JMutableNum) return [`${ML}${KIND_NAME[v.kind]}`, `${ML}Mutable`, ...(v.kind === "Z" ? ["java/io/Serializable", "java/lang/Comparable"] : ["java/lang/Number", "java/io/Serializable", "java/lang/Comparable"])];
  if (v instanceof JMutablePair) return ["org/apache/commons/lang3/tuple/MutablePair", "org/apache/commons/lang3/tuple/Pair", "java/util/Map$Entry", "java/io/Serializable", "java/lang/Comparable"];
  if (v instanceof JMixinStub)
    return v.kind === "service"
      ? ["org/spongepowered/asm/service/IMixinService"]
      : v.kind === "properties"
        ? ["org/spongepowered/asm/service/IGlobalPropertyService"]
        : ["org/spongepowered/asm/mixin/MixinEnvironment"];
  if (v instanceof JLwjglPlatform) return ["org/lwjgl/system/Platform", "java/lang/Enum", "java/lang/Comparable"];
  return undefined;
}

export function libGetStatic(owner: string, name: string): unknown {
  if (owner === "org/lwjgl/system/Platform" && PLATFORMS.has(name)) return PLATFORMS.get(name);
  return NOT_LIB;
}

export function libConstruct(owner: string, desc: string, a: unknown[]): unknown {
  if (owner.startsWith(ML)) {
    const k = MUTABLE_KIND[owner.slice(ML.length)];
    if (!k) return NOT_LIB;
    if (desc === "()V") return new JMutableNum(k, k === "J" ? 0n : 0);
    // (number), (Number), (String)
    const x = a[0];
    if (typeof x === "string") return new JMutableNum(k, k === "Z" ? (x.toLowerCase() === "true" ? 1 : 0) : asKind(k, k === "J" ? BigInt(x) : Number(x)));
    return new JMutableNum(k, asKind(k, numArg(x)));
  }
  if (owner === "org/apache/commons/lang3/tuple/MutablePair") {
    if (desc === "()V") return new JMutablePair(null, null);
    if (desc === "(Ljava/lang/Object;Ljava/lang/Object;)V") return new JMutablePair(a[0], a[1]);
  }
  return NOT_LIB;
}

function closeQuietly(x: unknown, vm: VM): void {
  const all = x instanceof JArray ? Array.from(x.data as ArrayLike<unknown>) : [x];
  for (const c of all) {
    if (c === null || c === undefined) continue;
    try {
      vm.callVirtual(c, "close", "()V", []);
    } catch (e) {
      // Quietly: Java exceptions only (IOException and the like); our own errors still surface.
      if (!(e instanceof JavaThrow)) throw e;
    }
  }
}
const filePath = (f: unknown, vm: VM): string => vm.str(vm.callVirtual(f, "getAbsolutePath", "()Ljava/lang/String;", []));
const decoderFor = (cs: unknown, vm: VM) => new TextDecoder(cs !== null && cs !== undefined && /8859|latin/i.test(vm.str(cs)) ? "latin1" : "utf-8");

export function libStatic(owner: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (owner) {
    case "org/apache/commons/io/IOUtils":
      if (name === "closeQuietly" && desc.endsWith(")V") && a.length === 1) return void closeQuietly(a[0], vm);
      return NOT_LIB;
    case "org/apache/commons/io/FileUtils": {
      if ((name === "write" || name === "writeStringToFile") && a.length >= 2 && desc.startsWith("(Ljava/io/File;")) {
        const p = filePath(a[0], vm);
        // Commons IO makes the parent folders; the last boolean (when given) is "append".
        const append = desc.endsWith("Z)V") && !!a[a.length - 1];
        for (let d = p.slice(0, p.lastIndexOf("/")); d && !vm.vfs!.isDir(d); d = d.slice(0, d.lastIndexOf("/"))) vm.vfs!.dirs.add(d);
        writeFile(p, new TextEncoder().encode(a[1] === null ? "" : vm.str(a[1])), vm, append ? ["APPEND"] : []);
        return undefined;
      }
      if (name === "readFileToString" && desc.startsWith("(Ljava/io/File;")) return decoderFor(a[1], vm).decode(readFile(filePath(a[0], vm), vm));
      return NOT_LIB;
    }
    case "org/spongepowered/asm/mixin/injection/selectors/TargetSelector":
      // Custom target selectors (MixinExtras-style "@Desc"): selectors here are matched by the runtime.
      if (name === "register") return undefined;
      return NOT_LIB;
    case "org/spongepowered/asm/service/MixinService":
      if (name === "getService") return SERVICE;
      if (name === "getGlobalPropertyService") return PROPERTIES;
      return NOT_LIB;
    case "org/spongepowered/asm/mixin/MixinEnvironment":
      if (name === "getCurrentEnvironment" || name === "getDefaultEnvironment") return ENVIRONMENT;
      return NOT_LIB;
    case "org/spongepowered/asm/mixin/Mixins":
      // Extra mixin configs a mod adds at run time: the live runtime reads every config the mod declares.
      if (name === "addConfiguration" || name === "addConfigurations") {
        vm.log(`limit: Mixins.${name}(${a.map((x) => (x === null ? "null" : vm.str(x))).join(", ")}): configs added at run time aren't applied here`);
        return undefined;
      }
      return NOT_LIB;
    case "org/lwjgl/system/Platform":
      if (name === "get") return PLATFORMS.get("LINUX");
      return NOT_LIB;
    case "org/lwjgl/openal/ALC10":
      // No OpenAL context of the mod's own: the game's sound engine is WebAudio.
      if (name === "alcGetCurrentContext") return 0n;
      return NOT_LIB;
  }
  return NOT_LIB;
}

export function libVirtual(self: unknown, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (self instanceof JMutableNum) {
    const k = self.kind;
    const set = (x: unknown) => void (self.v = asKind(k, numArg(x)));
    const plus = (x: unknown) => (k === "J" ? BigInt.asIntN(64, (self.v as bigint) + BigInt(numArg(x))) : asKind(k, numOf(self.v) + Number(numArg(x))));
    const out = (v: number | bigint) => v;
    switch (name) {
      case "getValue":
        // The boxed value (Integer, Long, Float... Boolean).
        return box(k, self.v);
      case "setValue":
        return set(a[0]);
      case "intValue":
        return numOf(self.v) | 0;
      case "longValue":
        return typeof self.v === "bigint" ? self.v : BigInt(Math.trunc(numOf(self.v)));
      case "floatValue":
        return Math.fround(numOf(self.v));
      case "doubleValue":
        return numOf(self.v);
      case "byteValue":
        return ((numOf(self.v) | 0) << 24) >> 24;
      case "shortValue":
        return ((numOf(self.v) | 0) << 16) >> 16;
      case "booleanValue":
      case "isTrue":
        return self.v ? 1 : 0;
      case "isFalse":
        return self.v ? 0 : 1;
      case "setTrue":
        return void (self.v = 1);
      case "setFalse":
        return void (self.v = 0);
      case "increment":
        return void (self.v = plus(1));
      case "decrement":
        return void (self.v = plus(-1));
      case "add":
        return void (self.v = plus(a[0]));
      case "subtract":
        return void (self.v = k === "J" ? BigInt.asIntN(64, (self.v as bigint) - BigInt(numArg(a[0]))) : asKind(k, numOf(self.v) - Number(numArg(a[0]))));
      case "incrementAndGet":
        return out((self.v = plus(1)));
      case "decrementAndGet":
        return out((self.v = plus(-1)));
      case "addAndGet":
        return out((self.v = plus(a[0])));
      case "getAndIncrement": {
        const old = self.v;
        self.v = plus(1);
        return old;
      }
      case "getAndDecrement": {
        const old = self.v;
        self.v = plus(-1);
        return old;
      }
      case "getAndAdd": {
        const old = self.v;
        self.v = plus(a[0]);
        return old;
      }
      case "compareTo": {
        const o = a[0] instanceof JMutableNum ? a[0].v : 0;
        const x = numOf(self.v), y = numOf(o);
        return x < y ? -1 : x > y ? 1 : 0;
      }
      case "equals":
        return a[0] instanceof JMutableNum && a[0].kind === k && a[0].v === self.v ? 1 : 0;
      case "hashCode":
        return k === "J" ? Number(BigInt.asIntN(32, (self.v as bigint) ^ ((self.v as bigint) >> 32n))) : k === "Z" ? (self.v ? 1231 : 1237) : numOf(self.v) | 0;
      case "toString":
        return k === "Z" ? (self.v ? "true" : "false") : k === "F" || k === "D" ? vm.str(k === "F" ? Math.fround(numOf(self.v)) : numOf(self.v)) : String(self.v);
      case "toInteger":
      case "toLong":
      case "toFloat":
      case "toDouble":
      case "toBoolean":
        return box(k, self.v);
    }
    return NOT_LIB;
  }
  if (self instanceof JMutablePair) {
    switch (name) {
      case "getLeft":
      case "getKey":
        return self.l;
      case "getRight":
      case "getValue":
        return self.r;
      case "setLeft":
        return void (self.l = a[0]);
      case "setRight":
        return void (self.r = a[0]);
      case "setValue": {
        const old = self.r;
        self.r = a[0];
        return old;
      }
      case "toString":
        return `(${vm.str(self.l)},${vm.str(self.r)})`;
      case "hashCode":
        return 0;
      case "equals":
        return a[0] === self ? 1 : 0;
    }
    return NOT_LIB;
  }
  if (self instanceof JMixinStub) {
    switch (name) {
      case "getName":
        return self.kind === "service" ? "LiveMods" : NOT_LIB;
      case "isValid":
        return 1;
      case "resolveKey":
        return a[0];
      case "getProperty":
        return self.props.has(vm.str(a[0])) ? self.props.get(vm.str(a[0])) : a.length > 1 ? a[1] : null;
      case "getPropertyString": {
        const v = self.props.get(vm.str(a[0]));
        return v === undefined || v === null ? (a.length > 1 ? a[1] : null) : vm.str(v);
      }
      case "setProperty":
        self.props.set(vm.str(a[0]), a[1]);
        return undefined;
      case "getOption":
        // MixinEnvironment.Option: every debug/verbose option off.
        return 0;
      case "getSide":
      case "getPhase":
      case "getCompatibilityLevel":
        return null;
      case "getActiveTransformer":
      case "getBytecodeProvider":
      case "getClassProvider":
      case "getClassTracker":
      case "getAuditTrail":
        return null;
      case "getMixinConfigs":
        return vm.newList([]);
    }
    return NOT_LIB;
  }
  if (self instanceof JLwjglPlatform) {
    switch (name) {
      case "name":
      case "toString":
        return self.name;
      case "getName":
        return { WINDOWS: "Windows", MACOSX: "macOS", LINUX: "Linux", FREEBSD: "FreeBSD" }[self.name] ?? self.name;
      case "ordinal":
        return [...PLATFORMS.keys()].indexOf(self.name);
      case "equals":
        return a[0] === self ? 1 : 0;
      case "hashCode":
        return vm.identityHash(self);
    }
    return NOT_LIB;
  }
  return NOT_LIB;
}
