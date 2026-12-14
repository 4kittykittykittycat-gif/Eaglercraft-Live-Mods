/**
 * More of the Java library, for the calls the fix map (tools/real/fix-map.py, run 48946330725) lists for
 * the most mods: spliterators and StreamSupport, StringJoiner, StampedLock, ReferenceQueue,
 * AccessController, ParsePosition, Data{Input,Output}Stream, System.getProperties, Object.notify,
 * Arrays.fill for every array type, and a few Math / Long / Float bit helpers.
 *
 * Clean-room: from the Java SE API documentation (names, descriptors, documented behaviour). One thread:
 * locks are always free, notify does nothing (park and wait: runtime/threads.ts).
 */
import { JArray, JClassRef, JavaThrow } from "./values.ts";
import { box, unbox, type VM } from "./classlib.ts";
import { collect, JNamedConst, JBigInt, JCharsetCoder, JCollector, utilInvokeStatic, JDateTime, JFuture, JLocale, JMatcher, JNativeFn, JPattern, JStream, naturalCompare, utilConstruct } from "./jutil.ts";
import { JBigDecimal, JBitSet, JByteBuffer, JDate } from "./jextra.ts";
import { JFileTime, JPath } from "./vfs.ts";
import { NOT_ZIP, zipClasses, zipConstruct, zipVirtual } from "./jzip.ts";
import { NOT_AWT, awtClasses, awtConstruct, awtField, awtGetStatic, awtStatic, awtVirtual } from "./jawt.ts";
export { awtField };
import { JDuration, JInstant, JUrl } from "./jtext.ts";
import { runLater } from "./threads.ts";
import { NOT_LIB, libClasses, libConstruct, libGetStatic, libStatic, libVirtual } from "./jlibs.ts";
import { JIterator, JMap, JStringBuilder, mapEntries } from "./classlib.ts";

export const NOT_MORE = Symbol("not jmore");

// ---------------------------------------------------------------------------------------------
// Objects

export class JSpliterator {
  i = 0;
  constructor(
    readonly items: unknown[],
    readonly characteristics: number,
  ) {}
}
export class JStringJoiner {
  readonly parts: string[] = [];
  empty: string | null = null;
  constructor(
    readonly delim: string,
    readonly prefix: string,
    readonly suffix: string,
  ) {}
  text(): string {
    if (!this.parts.length && this.empty !== null) return this.empty;
    return this.prefix + this.parts.join(this.delim) + this.suffix;
  }
}
export class JStampedLock {
  stamp = 256n;
  writing = false;
}
export class JRefQueue {}
export class JParsePosition {
  error = -1;
  constructor(public index: number) {}
}
/** DataOutputStream / DataInputStream over another stream (big-endian, modified UTF-8 as Java writes it). */
export class JDataOut {
  written = 0;
  constructor(readonly out: unknown) {}
}
export class JDataIn {
  constructor(readonly inp: unknown) {}
}

/** java.util.jar.Manifest: main attributes and per-entry sections, parsed from the text form. */
export class JManifest {
  main = new JAttributes();
  entries = new Map<string, JAttributes>();
}
/** java.util.jar.Attributes: names compare case-insensitively (Attributes.Name). */
export class JAttributes {
  m = new Map<string, [string, string]>();
  get(k: string): string | null {
    return this.m.get(k.toLowerCase())?.[1] ?? null;
  }
  put(k: string, v: string): string | null {
    const old = this.get(k);
    this.m.set(k.toLowerCase(), [k, v]);
    return old;
  }
}

function parseManifest(text: string, mf: JManifest): void {
  // Continuation lines start with one space; sections are separated by blank lines.
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const joined: string[] = [];
  for (const l of lines) {
    if (l.startsWith(" ") && joined.length) joined[joined.length - 1] += l.slice(1);
    else joined.push(l);
  }
  let cur = mf.main;
  let fresh = false;
  for (const l of joined) {
    if (!l) {
      fresh = true;
      continue;
    }
    const i = l.indexOf(":");
    if (i < 0) continue;
    const k = l.slice(0, i), v = l.slice(i + 1).replace(/^ /, "");
    if (fresh && k === "Name") {
      cur = new JAttributes();
      mf.entries.set(v, cur);
      fresh = false;
      continue;
    }
    fresh = false;
    cur.put(k, v);
  }
}

/** Attributes.Name constants: their header names (getValue takes a Name or a String). */
const ATTR_NAMES: Record<string, string> = {
  MANIFEST_VERSION: "Manifest-Version", MAIN_CLASS: "Main-Class", CLASS_PATH: "Class-Path", SIGNATURE_VERSION: "Signature-Version",
  CONTENT_TYPE: "Content-Type", SEALED: "Sealed", IMPLEMENTATION_TITLE: "Implementation-Title", IMPLEMENTATION_VERSION: "Implementation-Version",
  IMPLEMENTATION_VENDOR: "Implementation-Vendor", SPECIFICATION_TITLE: "Specification-Title", SPECIFICATION_VERSION: "Specification-Version",
  SPECIFICATION_VENDOR: "Specification-Vendor", MULTI_RELEASE: "Multi-Release", LAUNCHER_AGENT_CLASS: "Launcher-Agent-Class", AUTOMATIC_MODULE_NAME: "Automatic-Module-Name",
};
export class JAttrName {
  constructor(readonly name: string) {}
}
const ATTR_NAME_OBJS = new Map<string, JAttrName>();
export function moreGetStatic(owner: string, name: string): unknown {
  if (!owner.startsWith("java/")) {
    const l = libGetStatic(owner, name);
    if (l !== NOT_LIB) return l;
  }
  if (owner.startsWith("java/awt/")) {
    const w = awtGetStatic(owner, name);
    if (w !== NOT_AWT) return w;
  }
  if (owner === "java/time/temporal/ChronoUnit" && CHRONO_UNITS.includes(name)) return CHRONO.get(name);
  // System.Logger.Level (LibJF's SystemLoggerPlus, run 49198757832): constants of the class library's logger.
  if (owner === "java/lang/System$Logger$Level" && SYS_LEVELS.includes(name)) return (SYS_LEVEL_OBJS[name] ??= new JNamedConst(owner, name));
  if (owner === "java/math/BigInteger" && ["ZERO", "ONE", "TWO", "TEN"].includes(name)) return new JBigInt(BigInt(["ZERO", "ONE", "TWO", "TEN"].indexOf(name) === 3 ? 10 : ["ZERO", "ONE", "TWO"].indexOf(name)));
  if (owner === "java/nio/charset/CoderResult" && (name === "UNDERFLOW" || name === "OVERFLOW")) return name === "UNDERFLOW" ? CODER_UNDERFLOW : CODER_OVERFLOW;
  if (owner === "java/text/CharacterIterator" && name === "DONE") return 0xffff;
  if (owner === "java/text/BreakIterator" && name === "DONE") return -1;
  if ((owner === "java/time/ZoneOffset" || owner === "java/time/ZoneId") && name === "UTC") return ZONE_UTC;
  if (owner === "java/time/Period" && name === "ZERO") return new JPeriod(0, 0, 0);
  // FileVisitResult constants are their names (vfs.ts walkFileTree reads a name or an enum's name()).
  if (owner === "java/nio/file/FileVisitResult" && ["CONTINUE", "TERMINATE", "SKIP_SUBTREE", "SKIP_SIBLINGS"].includes(name)) return name;
  if (owner === "java/util/jar/Attributes$Name" && ATTR_NAMES[name]) {
    const n = ATTR_NAMES[name];
    return ATTR_NAME_OBJS.get(n) ?? ATTR_NAME_OBJS.set(n, new JAttrName(n)).get(n);
  }
  return NOT_MORE;
}
const attrKey = (k: unknown, vm: VM): string => (k instanceof JAttrName ? k.name : vm.str(k));

/** String/StringBuffer/StringBuilder/Character offsetByCodePoints: index plus n code points (negative: back). */
function offsetByCodePoints(s: string, index: number, n: number, vm: VM): number {
  if (index < 0 || index > s.length) vm.throwJava("java/lang/IndexOutOfBoundsException", null);
  let i = index;
  const hi = (c: number) => c >= 0xd800 && c <= 0xdbff, lo = (c: number) => c >= 0xdc00 && c <= 0xdfff;
  if (n >= 0) {
    for (let k = 0; k < n; k++) {
      if (i >= s.length) vm.throwJava("java/lang/IndexOutOfBoundsException", null);
      i += hi(s.charCodeAt(i)) && i + 1 < s.length && lo(s.charCodeAt(i + 1)) ? 2 : 1;
    }
  } else {
    for (let k = 0; k < -n; k++) {
      if (i <= 0) vm.throwJava("java/lang/IndexOutOfBoundsException", null);
      i -= lo(s.charCodeAt(i - 1)) && i - 2 >= 0 && hi(s.charCodeAt(i - 2)) ? 2 : 1;
    }
  }
  return i;
}
export function moreStringVirtual(self: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (name === "offsetByCodePoints" && desc === "(II)I") return offsetByCodePoints(self, a[0] as number, a[1] as number, vm);
  if (name === "startsWith" && desc === "(Ljava/lang/String;I)Z") {
    const off = a[1] as number;
    return off >= 0 && off <= self.length && self.startsWith(vm.str(a[0]), off) ? 1 : 0;
  }
  if (name === "stripLeading" && desc === "()Ljava/lang/String;") return self.replace(/^[\s\u2000-\u200a\u2028\u2029\u205f\u3000\u1680\u180e]+/, "");
  if (name === "stripTrailing" && desc === "()Ljava/lang/String;") return self.replace(/[\s\u2000-\u200a\u2028\u2029\u205f\u3000\u1680\u180e]+$/, "");
  if (name === "codePointBefore" && desc === "(I)I") {
    const i = a[0] as number;
    if (i < 1 || i > self.length) vm.throwJava("java/lang/StringIndexOutOfBoundsException", `index ${i}`);
    const lo = self.charCodeAt(i - 1);
    if (lo >= 0xdc00 && lo <= 0xdfff && i >= 2) {
      const hi = self.charCodeAt(i - 2);
      if (hi >= 0xd800 && hi <= 0xdbff) return ((hi - 0xd800) << 10) + (lo - 0xdc00) + 0x10000;
    }
    return lo;
  }
  return NOT_MORE;
}

/** Character.getType for the BMP's common classes (letters, digits, spaces, punctuation...). */
function charType(c: number): number {
  const ch = String.fromCodePoint(c);
  if (/\p{Lu}/u.test(ch)) return 1;
  if (/\p{Ll}/u.test(ch)) return 2;
  if (/\p{Lt}/u.test(ch)) return 3;
  if (/\p{Lm}/u.test(ch)) return 4;
  if (/\p{Lo}/u.test(ch)) return 5;
  if (/\p{Mn}/u.test(ch)) return 6;
  if (/\p{Me}/u.test(ch)) return 7;
  if (/\p{Mc}/u.test(ch)) return 8;
  if (/\p{Nd}/u.test(ch)) return 9;
  if (/\p{Nl}/u.test(ch)) return 10;
  if (/\p{No}/u.test(ch)) return 11;
  if (/\p{Zs}/u.test(ch)) return 12;
  if (/\p{Zl}/u.test(ch)) return 13;
  if (/\p{Zp}/u.test(ch)) return 14;
  if (/\p{Cc}/u.test(ch)) return 15;
  if (/\p{Cf}/u.test(ch)) return 16;
  if (/\p{Co}/u.test(ch)) return 18;
  if (/\p{Cs}/u.test(ch) || (c >= 0xd800 && c <= 0xdfff)) return 19;
  if (/\p{Pd}/u.test(ch)) return 20;
  if (/\p{Ps}/u.test(ch)) return 21;
  if (/\p{Pe}/u.test(ch)) return 22;
  if (/\p{Pc}/u.test(ch)) return 23;
  if (/\p{Po}/u.test(ch)) return 24;
  if (/\p{Sm}/u.test(ch)) return 25;
  if (/\p{Sc}/u.test(ch)) return 26;
  if (/\p{Sk}/u.test(ch)) return 27;
  if (/\p{So}/u.test(ch)) return 28;
  if (/\p{Pi}/u.test(ch)) return 29;
  if (/\p{Pf}/u.test(ch)) return 30;
  return 0;
}

function deepEq(x: unknown, y: unknown, vm: VM): boolean {
  if (x === y) return true;
  if (x === null || y === null || x === undefined || y === undefined) return false;
  if (x instanceof JArray && y instanceof JArray) {
    const p = x.data as ArrayLike<unknown>, q = y.data as ArrayLike<unknown>;
    if (x.type !== y.type || p.length !== q.length) return false;
    for (let i = 0; i < p.length; i++) if (!deepEq(p[i], q[i], vm)) return false;
    return true;
  }
  return !!vm.callVirtual(x, "equals", "(Ljava/lang/Object;)Z", [y]);
}
function deepStr(x: unknown, vm: VM, seen: Set<unknown>): string {
  if (x === null || x === undefined) return "null";
  if (!(x instanceof JArray)) return vm.str(vm.callVirtual(x, "toString", "()Ljava/lang/String;", []));
  if (seen.has(x)) return "[...]";
  seen.add(x);
  const d = x.data as ArrayLike<unknown>;
  const parts: string[] = [];
  for (let i = 0; i < d.length; i++) {
    const v = d[i];
    if (x.type.length === 2) parts.push(x.type === "[Z" ? String(!!v) : x.type === "[C" ? String.fromCharCode(v as number) : String(v));
    else parts.push(deepStr(v, vm, seen));
  }
  seen.delete(x);
  return `[${parts.join(", ")}]`;
}

/** Int/Long/DoubleSummaryStatistics. */
export class JStats {
  count = 0n;
  sum: number | bigint;
  min: number | bigint;
  max: number | bigint;
  constructor(readonly kind: "I" | "J" | "D") {
    this.sum = kind === "J" ? 0n : 0;
    this.min = kind === "I" ? 2147483647 : kind === "J" ? 9223372036854775807n : Infinity;
    this.max = kind === "I" ? -2147483648 : kind === "J" ? -9223372036854775808n : -Infinity;
  }
}
function statsMethod(st: JStats, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "accept(I)V":
    case "accept(J)V":
    case "accept(D)V": {
      const v = st.kind === "J" ? BigInt(a[0] as bigint) : Number(a[0]);
      st.count++;
      st.sum = st.kind === "J" ? (st.sum as bigint) + (v as bigint) : (st.sum as number) + (v as number);
      if (v < st.min) st.min = v;
      if (v > st.max) st.max = v;
      return undefined;
    }
    case "combine(Ljava/util/IntSummaryStatistics;)V":
    case "combine(Ljava/util/LongSummaryStatistics;)V":
    case "combine(Ljava/util/DoubleSummaryStatistics;)V": {
      const o = a[0] as JStats;
      st.count += o.count;
      st.sum = st.kind === "J" ? (st.sum as bigint) + (o.sum as bigint) : (st.sum as number) + (o.sum as number);
      if (o.min < st.min) st.min = o.min;
      if (o.max > st.max) st.max = o.max;
      return undefined;
    }
    case "getCount()J":
      return st.count;
    case "getSum()J":
      return st.kind === "J" ? st.sum : BigInt(st.sum as number);
    case "getSum()D":
      return st.sum;
    case "getMin()I":
    case "getMax()I":
    case "getMin()J":
    case "getMax()J":
    case "getMin()D":
    case "getMax()D":
      return key.startsWith("getMin") ? st.min : st.max;
    case "getAverage()D":
      return st.count ? Number(st.sum) / Number(st.count) : 0;
    case "toString()Ljava/lang/String;":
      return `${st.kind === "I" ? "Int" : st.kind === "J" ? "Long" : "Double"}SummaryStatistics{count=${st.count}, sum=${st.sum}, min=${st.min}, average=${(st.count ? Number(st.sum) / Number(st.count) : 0).toFixed(6)}, max=${st.max}}`;
  }
  void vm;
  return NOT_MORE;
}

/** IntBuffer / ShortBuffer / ... over a ByteBuffer's bytes (big-endian unless the bytes say little). */
type TypedKind = "Int" | "Short" | "Long" | "Float" | "Double" | "Char";
const KIND_SIZE: Record<TypedKind, number> = { Int: 4, Short: 2, Long: 8, Float: 4, Double: 8, Char: 2 };
export class JTypedBuffer {
  pos = 0;
  limit: number;
  constructor(
    readonly kind: TypedKind,
    readonly bytes: JByteBuffer,
    readonly off: number,
    readonly cap: number,
  ) {
    this.limit = cap;
  }
}
function typedBufferMethod(b: JTypedBuffer, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const size = KIND_SIZE[b.kind];
  const view = b.bytes.view;
  const le = b.bytes.little;
  const read = (i: number): unknown => {
    if (i < 0 || i >= b.limit) vm.throwJava("java/lang/IndexOutOfBoundsException", `${i}`);
    const at = b.off + i * size;
    switch (b.kind) {
      case "Int": return view.getInt32(at, le);
      case "Short": return view.getInt16(at, le);
      case "Char": return view.getUint16(at, le);
      case "Long": return view.getBigInt64(at, le);
      case "Float": return view.getFloat32(at, le);
      case "Double": return view.getFloat64(at, le);
    }
  };
  const write = (i: number, v: unknown): void => {
    if (i < 0 || i >= b.limit) vm.throwJava("java/lang/IndexOutOfBoundsException", `${i}`);
    const at = b.off + i * size;
    switch (b.kind) {
      case "Int": view.setInt32(at, v as number, le); break;
      case "Short": view.setInt16(at, v as number, le); break;
      case "Char": view.setUint16(at, v as number, le); break;
      case "Long": view.setBigInt64(at, v as bigint, le); break;
      case "Float": view.setFloat32(at, v as number, le); break;
      case "Double": view.setFloat64(at, v as number, le); break;
    }
  };
  switch (name) {
    case "get":
      if (desc.startsWith("()")) return read(b.pos++);
      if (desc.startsWith("(I)")) return read(a[0] as number);
      if (desc.startsWith("([")) {
        const d = (a[0] as JArray).data as unknown as { [i: number]: unknown; length: number };
        const off = a.length > 1 ? (a[1] as number) : 0, n = a.length > 1 ? (a[2] as number) : d.length;
        for (let i = 0; i < n; i++) d[off + i] = read(b.pos++);
        return b;
      }
      break;
    case "put":
      if (desc.startsWith("(I") && a.length === 2) return (write(a[0] as number, a[1]), b);
      if (desc.startsWith("([")) {
        const d = (a[0] as JArray).data as unknown as ArrayLike<unknown>;
        const off = a.length > 1 ? (a[1] as number) : 0, n = a.length > 1 ? (a[2] as number) : d.length;
        for (let i = 0; i < n; i++) write(b.pos++, d[off + i]);
        return b;
      }
      return (write(b.pos++, a[0]), b);
    case "capacity":
      return b.cap;
    case "limit":
      if (desc === "()I") return b.limit;
      b.limit = a[0] as number;
      if (b.pos > b.limit) b.pos = b.limit;
      return b;
    case "position":
      if (desc === "()I") return b.pos;
      b.pos = a[0] as number;
      return b;
    case "remaining":
      return b.limit - b.pos;
    case "hasRemaining":
      return b.pos < b.limit ? 1 : 0;
    case "flip":
      b.limit = b.pos;
      b.pos = 0;
      return b;
    case "clear":
      b.pos = 0;
      b.limit = b.cap;
      return b;
    case "rewind":
      b.pos = 0;
      return b;
    case "duplicate":
    case "slice":
    case "asReadOnlyBuffer": {
      const d = name === "slice" ? new JTypedBuffer(b.kind, b.bytes, b.off + b.pos * size, b.limit - b.pos) : new JTypedBuffer(b.kind, b.bytes, b.off, b.cap);
      if (name !== "slice") {
        d.pos = b.pos;
        d.limit = b.limit;
      }
      return d;
    }
    case "isDirect":
    case "isReadOnly":
      return 0;
    case "hasArray":
      return 0;
  }
  return NOT_MORE;
}

/** A map's entries from any Map (the class library's, or a game/mod one through entrySet()). */
function entriesOf(m: unknown, vm: VM): [unknown, unknown][] {
  if (m instanceof JMap) return mapEntries(m, vm);
  const out: [unknown, unknown][] = [];
  for (const e of itemsOf(vm.callVirtual(m, "entrySet", "()Ljava/util/Set;", []), vm)) out.push([vm.callVirtual(e, "getKey", "()Ljava/lang/Object;", []), vm.callVirtual(e, "getValue", "()Ljava/lang/Object;", [])]);
  return out;
}

/** MD5 (RFC 1321), for UUID.nameUUIDFromBytes. */
function md5(msg: Uint8Array): Uint8Array {
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) >>> 0);
  const R = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const len = msg.length;
  const padded = new Uint8Array(((len + 8) >> 6) * 64 + 64);
  padded.set(msg);
  padded[len] = 0x80;
  const dv = new DataView(padded.buffer);
  dv.setUint32(padded.length - 8, (len * 8) >>> 0, true);
  dv.setUint32(padded.length - 4, Math.floor((len * 8) / 2 ** 32), true);
  let a0 = 0x67452301, b0 = 0xefcdab89, c0 = 0x98badcfe, d0 = 0x10325476;
  for (let off = 0; off < padded.length; off += 64) {
    let A = a0, B = b0, C = c0, D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) [F, g] = [(B & C) | (~B & D), i];
      else if (i < 32) [F, g] = [(D & B) | (~D & C), (5 * i + 1) % 16];
      else if (i < 48) [F, g] = [B ^ C ^ D, (3 * i + 5) % 16];
      else [F, g] = [C ^ (B | ~D), (7 * i) % 16];
      F = (F + A + K[i] + dv.getUint32(off + g * 4, true)) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((F << R[i]) | (F >>> (32 - R[i])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }
  const out = new Uint8Array(16);
  const ov = new DataView(out.buffer);
  [a0, b0, c0, d0].forEach((v, i) => ov.setUint32(i * 4, v, true));
  return out;
}

/** ZoneId / ZoneOffset: a name (region) or a fixed offset in seconds. */
export class JZone {
  constructor(
    readonly region: string | null,
    readonly seconds: number,
    /** The page's own zone: local fields are the Date's local fields. */
    readonly local = false,
  ) {}
  get id(): string {
    if (this.region) return this.region;
    if (!this.seconds) return "Z";
    const s = Math.abs(this.seconds), sign = this.seconds < 0 ? "-" : "+";
    const hh = String(Math.floor(s / 3600)).padStart(2, "0"), mm = String(Math.floor(s / 60) % 60).padStart(2, "0"), ss = s % 60;
    return `${sign}${hh}:${mm}${ss ? `:${String(ss).padStart(2, "0")}` : ""}`;
  }
}
const ZONE_UTC = new JZone(null, 0);
/** CoderResult.UNDERFLOW / OVERFLOW. */
export class JCoderResult {
  constructor(readonly kind: string) {}
}
const CODER_UNDERFLOW = new JCoderResult("UNDERFLOW"), CODER_OVERFLOW = new JCoderResult("OVERFLOW");
/** A JDateTime (local fields) for this instant seen in this zone. */
function inZone(ms: number, zone: unknown): Date {
  if (zone instanceof JZone && zone.local) return new Date(ms);
  const off = zone instanceof JZone && !zone.region ? zone.seconds : 0;
  const u = new Date(ms + off * 1000);
  return new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate(), u.getUTCHours(), u.getUTCMinutes(), u.getUTCSeconds(), u.getUTCMilliseconds());
}
/** java.time.Period: years, months, days. */
export class JPeriod {
  constructor(
    readonly y: number,
    readonly m: number,
    readonly d: number,
  ) {}
  toString(): string {
    if (!this.y && !this.m && !this.d) return "P0D";
    return `P${this.y ? `${this.y}Y` : ""}${this.m ? `${this.m}M` : ""}${this.d ? `${this.d}D` : ""}`;
  }
}

/** CharBuffer over text (wrap, decode): a typed buffer of chars. */
function charBuf(text: string): JTypedBuffer {
  const bytes = new JByteBuffer(new JArray("[B", new Int8Array(text.length * 2)));
  const b = new JTypedBuffer("Char", bytes, 0, text.length);
  for (let i = 0; i < text.length; i++) bytes.view.setUint16(i * 2, text.charCodeAt(i), false);
  return b;
}
const charBufText = (b: JTypedBuffer, from = b.pos, to = b.limit): string => {
  let t = "";
  for (let i = from; i < to; i++) t += String.fromCharCode(b.bytes.view.getUint16(b.off + i * 2, b.bytes.little));
  return t;
};

/** java.util.prefs: an in-memory tree (nothing outlives the page). */
export class JPrefs {
  kids = new Map<string, JPrefs>();
  vals = new Map<string, string>();
  constructor(
    readonly name: string,
    readonly parent: JPrefs | null,
    readonly user: boolean,
  ) {}
  child(path: string): JPrefs {
    let n: JPrefs = this;
    for (const part of path.split("/").filter(Boolean)) {
      let k = n.kids.get(part);
      if (!k) n.kids.set(part, (k = new JPrefs(part, n, n.user)));
      n = k;
    }
    return n;
  }
  get absolutePath(): string {
    return this.parent ? `${this.parent.parent ? this.parent.absolutePath : ""}/${this.name}` : "/";
  }
}
const PREFS_USER = new JPrefs("", null, true);
const PREFS_SYSTEM = new JPrefs("", null, false);

/** java.text.StringCharacterIterator. */
export class JCharIter {
  constructor(
    public text: string,
    public begin: number,
    public end: number,
    public pos: number,
  ) {}
}
/** java.text.BreakIterator (Intl.Segmenter when the page has it; words by a regular expression otherwise). */
export class JBreakIter {
  text = "";
  bounds: number[] = [0];
  i = 0;
  constructor(readonly kind: "word" | "sentence" | "grapheme" | "line") {}
  setText(t: string): void {
    this.text = t;
    const b = new Set<number>([0, t.length]);
    const Seg = (Intl as unknown as { Segmenter?: new (l: string, o: { granularity: string }) => { segment(t: string): Iterable<{ index: number }> } }).Segmenter;
    if (Seg && this.kind !== "line") {
      for (const s of new Seg("en", { granularity: this.kind }).segment(t)) b.add(s.index);
    } else {
      const re = this.kind === "line" ? /\S+\s*/g : this.kind === "grapheme" ? /[\s\S]/gu : /\w+|\s+|[^\w\s]/g;
      for (const m of t.matchAll(re)) b.add(m.index!);
    }
    this.bounds = [...b].sort((x, y) => x - y);
    this.i = 0;
  }
}
/** PushbackInputStream / PushbackReader: pushed-back units first, then the wrapped stream. */
export class JPushback {
  back: number[] = [];
  constructor(
    readonly inner: unknown,
    readonly reader: boolean,
  ) {}
}

const dateFromMs = (ms: number, _vm: VM): unknown => new JDate(ms);
/** FutureTask: run() computes once on the calling thread; get() answers (or throws what it threw). */
export class JFutureTask {
  done = false;
  value: unknown = null;
  error: unknown = null;
  cancelled = false;
  constructor(
    readonly task: unknown,
    readonly result: unknown,
    readonly runnable: boolean,
  ) {}
}

/** java.time.temporal.ChronoUnit constants (in order), with their durations in seconds (null: estimated / forever). */
const CHRONO_UNITS = ["NANOS", "MICROS", "MILLIS", "SECONDS", "MINUTES", "HOURS", "HALF_DAYS", "DAYS", "WEEKS", "MONTHS", "YEARS", "DECADES", "CENTURIES", "MILLENNIA", "ERAS", "FOREVER"];
let chronoMap: Map<string, JNamedConst> | null = null;
const CHRONO = { get: (n: string) => (chronoMap ??= new Map(CHRONO_UNITS.map((u) => [u, new JNamedConst("java/time/temporal/ChronoUnit", u)]))).get(n) };
const CHRONO_NANOS: Record<string, bigint> = { NANOS: 1n, MICROS: 1000n, MILLIS: 1_000_000n, SECONDS: 1_000_000_000n, MINUTES: 60_000_000_000n, HOURS: 3_600_000_000_000n, HALF_DAYS: 43_200_000_000_000n, DAYS: 86_400_000_000_000n, WEEKS: 604_800_000_000_000n, MONTHS: 2_629_746_000_000_000n, YEARS: 31_556_952_000_000_000n, DECADES: 315_569_520_000_000_000n, CENTURIES: 3_155_695_200_000_000_000n, MILLENNIA: 31_556_952_000_000_000_000n };

/** Files.newDirectoryStream: an Iterable of Paths that can be closed. */
export class JDirStream {
  closed = false;
  constructor(readonly items: unknown[]) {}
}
/** Files.readAttributes(path, BasicFileAttributes.class) / the attributes walkFileTree and find hand out. */
export class JFileAttrs {
  constructor(
    readonly dir: boolean,
    readonly size: bigint,
    readonly mtime: number,
  ) {}
}
/** java.util.Timer: tasks run on the page's clock (setTimeout), on the game thread. */
export class JTimer {
  cancelled = false;
  handles = new Set<ReturnType<typeof setTimeout>>();
}
/** ManagementFactory beans: what a browser tab can say (heap from performance.memory when it exists). */
export class JMxBean {
  constructor(readonly kind: "memory" | "os" | "runtime" | "thread" | "usage") {}
}
/** java.awt.Desktop: no desktop here (isDesktopSupported() is false; mods check it first). */
export class JDesktop {}
/** Class.getProtectionDomain(): its CodeSource names the mod's jar (mods find their own file this way). */
export class JProtectionDomain {
  constructor(readonly location: string | null) {}
}
export class JCodeSource {
  constructor(readonly location: string | null) {}
}

/** VarHandle over a field (through reflection's Field) or over array elements. One thread: every access
 * mode (plain, opaque, acquire/release, volatile) is the same read or write. */
export class JVarHandle {
  constructor(
    readonly field: unknown,
    readonly isStatic: boolean,
    readonly arrayType: string | null,
    readonly type: string,
  ) {}
}
function vhRead(vh: JVarHandle, a: unknown[], vm: VM): [unknown, unknown[]] {
  if (vh.arrayType) {
    const arr = a[0] as JArray, i = a[1] as number;
    if (i < 0 || i >= (arr.data as ArrayLike<unknown>).length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", `Index ${i} out of bounds`);
    return [(arr.data as ArrayLike<unknown>)[i], a.slice(2)];
  }
  const obj = vh.isStatic ? null : a[0];
  const v = vm.callVirtual(vh.field, "get", "(Ljava/lang/Object;)Ljava/lang/Object;", [obj]);
  return [vh.type.length === 1 ? unbox(vh.type, v, vm) : v, vh.isStatic ? a : a.slice(1)];
}
function vhWrite(vh: JVarHandle, a: unknown[], value: unknown, vm: VM): void {
  if (vh.arrayType) {
    (((a[0] as JArray).data as unknown) as { [i: number]: unknown })[a[1] as number] = value;
    return;
  }
  vm.callVirtual(vh.field, "set", "(Ljava/lang/Object;Ljava/lang/Object;)V", [vh.isStatic ? null : a[0], vh.type.length === 1 ? box(vh.type, value) : value]);
}
function varHandleMethod(vh: JVarHandle, name: string, a: unknown[], vm: VM): unknown {
  const [cur, rest] = vhRead(vh, a, vm);
  const eq = (x: unknown, y: unknown) => x === y || (typeof x === "number" && typeof y === "number" && x === y);
  if (/^get(Volatile|Acquire|Opaque|Plain)?$/.test(name)) return cur;
  if (/^set(Volatile|Release|Opaque|Plain)?$/.test(name)) return vhWrite(vh, a, rest[0], vm);
  if (/^(weakC|c)ompareAndSet(Plain|Acquire|Release|Volatile)?$/.test(name)) {
    if (!eq(cur, rest[0])) return 0;
    vhWrite(vh, a, rest[1], vm);
    return 1;
  }
  if (/^compareAndExchange(Acquire|Release)?$/.test(name)) {
    if (eq(cur, rest[0])) vhWrite(vh, a, rest[1], vm);
    return cur;
  }
  if (/^getAndSet(Acquire|Release)?$/.test(name)) {
    vhWrite(vh, a, rest[0], vm);
    return cur;
  }
  const arith = /^getAndAdd(Acquire|Release)?$/.test(name) ? "add" : /^getAndBitwise(Or|And|Xor)(Acquire|Release)?$/.exec(name)?.[1];
  if (arith) {
    const x = cur as number | bigint, y = rest[0] as number | bigint;
    let r: number | bigint;
    if (typeof x === "bigint") r = arith === "add" ? BigInt.asIntN(64, x + (y as bigint)) : arith === "Or" ? x | (y as bigint) : arith === "And" ? x & (y as bigint) : x ^ (y as bigint);
    else r = arith === "add" ? (vh.type === "F" ? Math.fround(x + (y as number)) : vh.type === "D" ? x + (y as number) : ((x + (y as number)) | 0)) : arith === "Or" ? x | (y as number) : arith === "And" ? x & (y as number) : x ^ (y as number);
    vhWrite(vh, a, r, vm);
    return cur;
  }
  return NOT_MORE;
}

/** java.beans: a class's properties from its public getX/isX/setX methods (Introspector.getBeanInfo). */
export class JBeanInfo {
  constructor(readonly props: JPropDesc[]) {}
}
export class JPropDesc {
  constructor(
    readonly name: string,
    readonly type: unknown,
    readonly read: unknown,
    readonly write: unknown,
  ) {}
}
function beanInfo(cls: unknown, vm: VM): JBeanInfo {
  const ms = (vm.callVirtual(cls, "getMethods", "()[Ljava/lang/reflect/Method;", []) as JArray).data as unknown[];
  const props = new Map<string, { type: unknown; read: unknown; write: unknown }>();
  const decap = (n: string) => (n.length > 1 && n[1] === n[1].toUpperCase() && n[0] === n[0].toUpperCase() ? n : n[0].toLowerCase() + n.slice(1));
  for (const m of ms) {
    const n = vm.str(vm.callVirtual(m, "getName", "()Ljava/lang/String;", []));
    const pc = vm.callVirtual(m, "getParameterCount", "()I", []) as number;
    const ret = vm.callVirtual(m, "getReturnType", "()Ljava/lang/Class;", []);
    const isStatic = ((vm.callVirtual(m, "getModifiers", "()I", []) as number) & 8) !== 0;
    if (isStatic) continue;
    let k: string | null = null, role: "read" | "write" | null = null, type: unknown = null;
    const retName = (ret as JClassRef)?.name;
    if (pc === 0 && /^get[A-Z]/.test(n) && retName !== "void") [k, role, type] = [decap(n.slice(3)), "read", ret];
    else if (pc === 0 && /^is[A-Z]/.test(n) && retName === "boolean") [k, role, type] = [decap(n.slice(2)), "read", ret];
    else if (pc === 1 && /^set[A-Z]/.test(n) && retName === "void") [k, role, type] = [decap(n.slice(3)), "write", ((vm.callVirtual(m, "getParameterTypes", "()[Ljava/lang/Class;", []) as JArray).data as unknown[])[0]];
    if (!k || !role) continue;
    const p = props.get(k) ?? { type, read: null, write: null };
    p[role] = m;
    p.type ??= type;
    props.set(k, p);
  }
  // Every bean has "class" (Object.getClass), as java.beans reports it.
  if (!props.has("class")) {
    let read: unknown = null;
    try {
      read = vm.callVirtual(new JClassRef("java/lang/Object"), "getMethod", "(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;", ["getClass", new JArray("[Ljava/lang/Class;", [])]);
    } catch {
      read = null;
    }
    props.set("class", { type: new JClassRef("java/lang/Class"), read: read ?? new JClassRef("java/lang/Object"), write: null });
  }
  return new JBeanInfo([...props.entries()].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)).map(([k, p]) => new JPropDesc(k, p.type, p.read, p.write)));
}
/** java.text.MessageFormat: {n}, {n,number}, {n,number,integer}, quotes ('' and 'text'). */
export class JMessageFormat {
  constructor(public pattern: string) {}
}
function messageFormat(pattern: string, args: unknown[], vm: VM): string {
  let out = "", i = 0, quoted = false;
  while (i < pattern.length) {
    const c = pattern[i];
    if (c === "'") {
      if (pattern[i + 1] === "'") {
        out += "'";
        i += 2;
        continue;
      }
      quoted = !quoted;
      i++;
      continue;
    }
    if (c === "{" && !quoted) {
      const end = pattern.indexOf("}", i);
      const [idx, type, style] = pattern.slice(i + 1, end).split(",").map((x) => x.trim());
      const n = Number(idx);
      if (n >= args.length) out += `{${idx}}`;
      else {
        const v = args[n];
        if (v === null) out += "null";
        else if (type === "number" && style === "integer") out += Math.round(Number(vm.str(v))).toLocaleString("en-US");
        else if (type === "number" && style === "percent") out += `${Math.round(Number(vm.str(v)) * 100)}%`;
        else if (type === "number" || (!type && typeof v !== "string" && /^-?\d+(\.\d+)?$/.test(vm.str(v)) && vm.isInstance?.(v, "java/lang/Number"))) {
          const x = Number(vm.str(v));
          out += x.toLocaleString("en-US", { maximumFractionDigits: 3 });
        } else out += vm.str(v);
      }
      i = end + 1;
      continue;
    }
    out += c;
    i++;
  }
  return out;
}
/** DigestInputStream: what it reads goes through the MessageDigest too. */
export class JDigestIn {
  on = true;
  constructor(
    readonly inner: unknown,
    public digest: unknown,
  ) {}
}

/** ModuleLayer.boot(): it names no modules a mod could look up. */
export class JModuleLayer {}
const BOOT_LAYER = new JModuleLayer();

/** Class.getModule(): every mod class is in the unnamed module here. */
export class JModule {}
const UNNAMED_MODULE = new JModule();

/** Runtime.version(): Java 25 (what the census and Fabric see). */
export class JRuntimeVersion {}
const RUNTIME_VERSION = new JRuntimeVersion();
/** java.lang.ref.Cleaner: nothing is collected here, so cleaning runs only when asked. */
export class JCleaner {}
export class JCleanable {
  done = false;
  constructor(readonly action: unknown) {}
}
/** System.getLogger: messages to the page console. */
const SYS_LEVELS = ["ALL", "TRACE", "DEBUG", "INFO", "WARNING", "ERROR", "OFF"];
const SYS_LEVEL_OBJS: Record<string, JNamedConst> = {};
export class JSysLogger {
  constructor(readonly name: string) {}
}

const entryPart = (e: unknown, part: "getKey" | "getValue", vm: VM) => vm.callVirtual(e, part, "()Ljava/lang/Object;", []);

const CLASS = new Map<Function, string[]>([
  [JStats, ["java/util/IntSummaryStatistics", "java/util/function/IntConsumer"]],
  [JModule, ["java/lang/Module"]],
  [JModuleLayer, ["java/lang/ModuleLayer"]],
  [JBeanInfo, ["java/beans/BeanInfo"]],
  [JPropDesc, ["java/beans/PropertyDescriptor", "java/beans/FeatureDescriptor"]],
  [JMessageFormat, ["java/text/MessageFormat", "java/text/Format"]],
  [JDigestIn, ["java/security/DigestInputStream", "java/io/FilterInputStream", "java/io/InputStream", "java/io/Closeable", "java/lang/AutoCloseable"]],
  [JVarHandle, ["java/lang/invoke/VarHandle"]],
  [JFutureTask, ["java/util/concurrent/FutureTask", "java/util/concurrent/RunnableFuture", "java/util/concurrent/Future", "java/lang/Runnable"]],
  [JCoderResult, ["java/nio/charset/CoderResult"]],
  [JPrefs, ["java/util/prefs/Preferences", "java/util/prefs/AbstractPreferences"]],
  [JCharIter, ["java/text/StringCharacterIterator", "java/text/CharacterIterator", "java/lang/Cloneable"]],
  [JBreakIter, ["java/text/BreakIterator", "java/lang/Cloneable"]],
  [JZone, ["java/time/ZoneOffset", "java/time/ZoneId", "java/time/temporal/TemporalAccessor", "java/lang/Comparable"]],
  [JPeriod, ["java/time/Period", "java/time/temporal/TemporalAmount", "java/time/chrono/ChronoPeriod"]],
  [JDirStream, ["java/nio/file/DirectoryStream", "java/lang/Iterable", "java/io/Closeable", "java/lang/AutoCloseable"]],
  [JFileAttrs, ["java/nio/file/attribute/BasicFileAttributes", "java/nio/file/attribute/DosFileAttributes", "java/nio/file/attribute/PosixFileAttributes"]],
  [JTimer, ["java/util/Timer"]],
  [JMxBean, ["java/lang/management/MemoryMXBean", "java/lang/management/OperatingSystemMXBean", "java/lang/management/RuntimeMXBean", "java/lang/management/ThreadMXBean", "java/lang/management/MemoryUsage", "java/lang/management/PlatformManagedObject"]],
  [JDesktop, ["java/awt/Desktop"]],
  [JProtectionDomain, ["java/security/ProtectionDomain"]],
  [JCodeSource, ["java/security/CodeSource"]],
  [JTypedBuffer, ["java/nio/Buffer"]],
  [JRuntimeVersion, ["java/lang/Runtime$Version", "java/lang/Comparable"]],
  [JCleaner, ["java/lang/ref/Cleaner"]],
  [JCleanable, ["java/lang/ref/Cleaner$Cleanable"]],
  [JSysLogger, ["java/lang/System$Logger"]],
  [JManifest, ["java/util/jar/Manifest", "java/lang/Cloneable"]],
  [JAttributes, ["java/util/jar/Attributes", "java/util/Map", "java/lang/Cloneable"]],
  [JAttrName, ["java/util/jar/Attributes$Name"]],
  [JSpliterator, ["java/util/Spliterator"]],
  [JStringJoiner, ["java/util/StringJoiner"]],
  [JStampedLock, ["java/util/concurrent/locks/StampedLock", "java/io/Serializable"]],
  [JRefQueue, ["java/lang/ref/ReferenceQueue"]],
  [JParsePosition, ["java/text/ParsePosition"]],
  [JDataOut, ["java/io/DataOutputStream", "java/io/FilterOutputStream", "java/io/OutputStream", "java/io/DataOutput", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable"]],
  [JDataIn, ["java/io/DataInputStream", "java/io/FilterInputStream", "java/io/InputStream", "java/io/DataInput", "java/io/Closeable", "java/lang/AutoCloseable"]],
]);

export const isMoreObject = (v: unknown): boolean => v !== null && typeof v === "object" && (CLASS.has((v as object).constructor) || !!libClasses(v as object) || v instanceof JPushback || v instanceof JTypedBuffer || v instanceof JStats || !!zipClasses(v as object) || !!awtClasses(v as object));
/** Classes whose Java name depends on the instance (summary statistics, typed buffers). */
function classesOf(v: object): string[] | undefined {
  if (v instanceof JStats) {
    const n = v.kind === "I" ? "Int" : v.kind === "J" ? "Long" : "Double";
    return [`java/util/${n}SummaryStatistics`, `java/util/function/${n}Consumer`];
  }
  if (v instanceof JTypedBuffer) return v.kind === "Char" ? ["java/nio/CharBuffer", "java/nio/Buffer", "java/lang/CharSequence", "java/lang/Appendable", "java/lang/Readable", "java/lang/Comparable"] : [`java/nio/${v.kind}Buffer`, "java/nio/Buffer"];
  if (v instanceof JPushback) return v.reader ? ["java/io/PushbackReader", "java/io/FilterReader", "java/io/Reader", "java/io/Closeable", "java/lang/Readable", "java/lang/AutoCloseable"] : ["java/io/PushbackInputStream", "java/io/FilterInputStream", "java/io/InputStream", "java/io/Closeable", "java/lang/AutoCloseable"];
  return zipClasses(v) ?? awtClasses(v) ?? libClasses(v) ?? CLASS.get(v.constructor);
}

export function moreInstanceOf(v: unknown, cls: string): boolean | undefined {
  const list = v !== null && typeof v === "object" ? classesOf(v as object) : undefined;
  return list ? list.includes(cls) || cls === "java/lang/Object" : undefined;
}
export function moreClassName(v: unknown): string | null {
  const list = v !== null && typeof v === "object" ? classesOf(v as object) : undefined;
  return list ? list[0] : null;
}

// ---------------------------------------------------------------------------------------------
// Helpers

const ORDERED = 0x10, SIZED = 0x40, SUBSIZED = 0x4000, DISTINCT = 0x1;

/** The elements of any collection/iterable (the VM's own iteration, so game and mod collections too). */
export function itemsOf(v: unknown, vm: VM): unknown[] {
  if (v instanceof JArray) return Array.from(v.data as ArrayLike<unknown>);
  const out: unknown[] = [];
  const it = vm.callVirtual(v, "iterator", "()Ljava/util/Iterator;", []);
  while (vm.callVirtual(it, "hasNext", "()Z", [])) out.push(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []));
  return out;
}

function lambda(vm: VM, f: unknown, sam: string, desc: string, args: unknown[]): unknown {
  if (f === null || f === undefined) vm.throwJava("java/lang/NullPointerException", null);
  return vm.callVirtual(f, sam, desc, args);
}

function writeByte(d: JDataOut, b: number, vm: VM): void {
  vm.callVirtual(d.out, "write", "(I)V", [b & 0xff]);
  d.written++;
}
function readByte(d: JDataIn, vm: VM): number {
  const b = vm.callVirtual(d.inp, "read", "()I", []) as number;
  if (b < 0) vm.throwJava("java/io/EOFException", null);
  return b;
}
function utf8Modified(s: string): number[] {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 1 && c <= 0x7f) out.push(c);
    else if (c <= 0x7ff) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Statics and constructors

/** System properties as a game would see them in the browser (also what System.getProperty answers). */
const PROPS: [string, string][] = [
  ["java.version", "21"],
  ["java.specification.version", "21"],
  ["java.vendor", "Eaglercraft"],
  ["os.name", "Linux"],
  ["os.arch", "wasm"],
  ["file.separator", "/"],
  ["path.separator", ":"],
  ["line.separator", "\n"],
  ["user.dir", "/"],
  ["user.home", "/"],
  ["java.io.tmpdir", "/tmp"],
  ["file.encoding", "UTF-8"],
];

export function moreInvokeStatic(owner: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (owner.startsWith("org/") || owner === "javax/crypto/Cipher") {
    const l = libStatic(owner, name, desc, a, vm);
    if (l !== NOT_LIB) return l;
  }
  const key = `${owner}.${name}${desc}`;
  if (owner.startsWith("java/awt/") || owner.startsWith("javax/imageio/")) {
    const w = awtStatic(owner, name, desc, a, vm);
    if (w !== NOT_AWT) return w;
  }
  switch (key) {
    // --- java.lang numbers (JVM-compared in test/jdk-gaps2.test.ts) ---
    case "java/lang/Math.rint(D)D":
    case "java/lang/StrictMath.rint(D)D": {
      const x = a[0] as number;
      if (!Number.isFinite(x)) return x;
      const f = Math.floor(x), d = x - f;
      const r = d > 0.5 ? f + 1 : d < 0.5 ? f : f % 2 === 0 ? f : f + 1;
      return r === 0 ? (x < 0 ? -0 : 0) : r;
    }
    case "java/lang/Math.tanh(D)D":
      return Math.tanh(a[0] as number);
    case "java/lang/Math.cosh(D)D":
      return Math.cosh(a[0] as number);
    case "java/lang/Math.sinh(D)D":
      return Math.sinh(a[0] as number);
    case "java/lang/Math.fma(FFF)F":
      return Math.fround((a[0] as number) * (a[1] as number) + (a[2] as number));
    case "java/lang/Math.fma(DDD)D":
      return (a[0] as number) * (a[1] as number) + (a[2] as number);
    case "java/lang/Math.nextUp(D)D":
    case "java/lang/Math.nextDown(D)D":
    case "java/lang/Math.ulp(D)D":
    case "java/lang/Math.getExponent(D)I": {
      const x = a[0] as number;
      const buf = new DataView(new ArrayBuffer(8));
      buf.setFloat64(0, x);
      const bits = buf.getBigInt64(0);
      if (name === "getExponent") return Number((bits >> 52n) & 0x7ffn) - 1023;
      if (name === "ulp") {
        if (!Number.isFinite(x)) return Number.isNaN(x) ? x : Infinity;
        const e = Number((bits >> 52n) & 0x7ffn);
        return e === 0 ? 2 ** -1074 : 2 ** (e - 1023 - 52);
      }
      if (Number.isNaN(x)) return x;
      const up = name === "nextUp";
      if (x === (up ? Infinity : -Infinity)) return x;
      if (x === 0) return up ? 2 ** -1074 : -(2 ** -1074);
      buf.setBigInt64(0, bits + ((x > 0) === up ? 1n : -1n));
      return buf.getFloat64(0);
    }
    case "java/lang/Byte.toUnsignedInt(B)I":
      return (a[0] as number) & 0xff;
    case "java/lang/Short.toUnsignedInt(S)I":
      return (a[0] as number) & 0xffff;
    case "java/lang/Integer.reverseBytes(I)I": {
      const x = a[0] as number;
      return ((x & 0xff) << 24) | ((x & 0xff00) << 8) | ((x >>> 8) & 0xff00) | (x >>> 24);
    }
    case "java/lang/Integer.toUnsignedString(I)Ljava/lang/String;":
      return ((a[0] as number) >>> 0).toString();
    case "java/lang/Integer.toUnsignedString(II)Ljava/lang/String;":
      return ((a[0] as number) >>> 0).toString(a[1] as number);
    case "java/lang/Long.toUnsignedString(J)Ljava/lang/String;":
      return BigInt.asUintN(64, a[0] as bigint).toString();
    case "java/lang/Long.toUnsignedString(JI)Ljava/lang/String;":
      return BigInt.asUintN(64, a[0] as bigint).toString(a[1] as number);
    case "java/lang/Long.decode(Ljava/lang/String;)Ljava/lang/Long;":
    case "java/lang/Integer.decode(Ljava/lang/String;)Ljava/lang/Integer;": {
      const t = vm.str(a[0]);
      const m = /^([+-]?)(0[xX]|#|0(?=[0-7]))?([0-9a-fA-F]+)$/.exec(t);
      if (!m) vm.throwJava("java/lang/NumberFormatException", `For input string: "${t}"`);
      const radix = m![2] === undefined ? 10 : m![2] === "0" ? 8 : 16;
      let v = 0n;
      for (const c of m![3]) {
        const d = parseInt(c, radix);
        if (Number.isNaN(d)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${t}"`);
        v = v * BigInt(radix) + BigInt(d);
      }
      if (m![1] === "-") v = -v;
      if (name === "decode" && owner === "java/lang/Long") return box("J", BigInt.asIntN(64, v));
      return box("I", Number(BigInt.asIntN(32, v)));
    }
    case "java/lang/Character.highSurrogate(I)C":
      return (((a[0] as number) >>> 10) + 0xd7c0) & 0xffff;
    case "java/lang/Character.lowSurrogate(I)C":
      return (((a[0] as number) & 0x3ff) + 0xdc00) & 0xffff;
    case "java/lang/Character.getType(I)I":
    case "java/lang/Character.getType(C)I":
      return charType(a[0] as number);
    case "java/lang/String.copyValueOf([CII)Ljava/lang/String;":
    case "java/lang/String.copyValueOf([C)Ljava/lang/String;": {
      const d = (a[0] as JArray).data as ArrayLike<number>;
      const off = a.length > 1 ? (a[1] as number) : 0, n = a.length > 1 ? (a[2] as number) : d.length;
      let out = "";
      for (let i = off; i < off + n; i++) out += String.fromCharCode(d[i]);
      return out;
    }
    case "java/lang/System.mapLibraryName(Ljava/lang/String;)Ljava/lang/String;":
      return `lib${vm.str(a[0])}.so`;
    case "java/lang/Runtime.version()Ljava/lang/Runtime$Version;":
      return RUNTIME_VERSION;
    // --- java.util ---
    case "java/util/Objects.deepEquals(Ljava/lang/Object;Ljava/lang/Object;)Z":
      return deepEq(a[0], a[1], vm) ? 1 : 0;
    case "java/util/Arrays.deepToString([Ljava/lang/Object;)Ljava/lang/String;":
      return deepStr(a[0], vm, new Set());
    case "java/util/Arrays.binarySearch([JJ)I":
    case "java/util/Arrays.binarySearch([II)I":
    case "java/util/Arrays.binarySearch([DD)I":
    case "java/util/Arrays.binarySearch([FF)I":
    case "java/util/Arrays.binarySearch([CC)I": {
      const d = (a[0] as JArray).data as ArrayLike<number | bigint>;
      const k = a[1] as number | bigint;
      let lo = 0, hi = d.length - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        if (d[mid] < k) lo = mid + 1;
        else if (d[mid] > k) hi = mid - 1;
        else return mid;
      }
      return -(lo + 1);
    }
    case "java/util/Arrays.copyOf([Ljava/lang/Object;ILjava/lang/Class;)[Ljava/lang/Object;": {
      const src = a[0] as JArray, n = a[1] as number;
      const cls = a[2] as JClassRef;
      const data = Array.from({ length: n }, (_, i) => (i < (src.data as unknown[]).length ? (src.data as unknown[])[i] : null));
      return new JArray(cls?.name ? (cls.name.startsWith("[") ? cls.name : `[L${cls.name};`) : src.type, data);
    }
    case "java/util/Arrays.compare([Ljava/lang/Object;[Ljava/lang/Object;Ljava/util/Comparator;)I": {
      const x = (a[0] as JArray).data as unknown[], y = (a[1] as JArray).data as unknown[];
      for (let i = 0; i < Math.min(x.length, y.length); i++) {
        const c = lambda(vm, a[2], "compare", "(Ljava/lang/Object;Ljava/lang/Object;)I", [x[i], y[i]]) as number;
        if (c) return c;
      }
      return x.length - y.length;
    }
    case "java/util/Collections.shuffle(Ljava/util/List;Ljava/util/Random;)V": {
      const l = a[0];
      const n = vm.callVirtual(l, "size", "()I", []) as number;
      // Java's own order for a given Random: swap i with nextInt(i + 1), from the end.
      for (let i = n; i > 1; i--) {
        const j = vm.callVirtual(a[1], "nextInt", "(I)I", [i]) as number;
        const t = vm.callVirtual(l, "get", "(I)Ljava/lang/Object;", [i - 1]);
        vm.callVirtual(l, "set", "(ILjava/lang/Object;)Ljava/lang/Object;", [i - 1, vm.callVirtual(l, "get", "(I)Ljava/lang/Object;", [j])]);
        vm.callVirtual(l, "set", "(ILjava/lang/Object;)Ljava/lang/Object;", [j, t]);
      }
      return undefined;
    }
    case "java/util/Collections.binarySearch(Ljava/util/List;Ljava/lang/Object;)I":
    case "java/util/Collections.binarySearch(Ljava/util/List;Ljava/lang/Object;Ljava/util/Comparator;)I": {
      const l = a[0];
      let lo = 0, hi = (vm.callVirtual(l, "size", "()I", []) as number) - 1;
      while (lo <= hi) {
        const mid = (lo + hi) >>> 1;
        const v = vm.callVirtual(l, "get", "(I)Ljava/lang/Object;", [mid]);
        const c = a[2] ? (lambda(vm, a[2], "compare", "(Ljava/lang/Object;Ljava/lang/Object;)I", [v, a[1]]) as number) : naturalCompare(v, a[1], vm);
        if (c < 0) lo = mid + 1;
        else if (c > 0) hi = mid - 1;
        else return mid;
      }
      return -(lo + 1);
    }
    case "java/util/concurrent/CompletableFuture.failedFuture(Ljava/lang/Throwable;)Ljava/util/concurrent/CompletableFuture;":
      return new JFuture(null, a[0]);
    case "java/util/Locale.forLanguageTag(Ljava/lang/String;)Ljava/util/Locale;": {
      const [lang, country] = vm.str(a[0]).split("-");
      return new JLocale(country ? `${lang.toLowerCase()}_${country.toUpperCase()}` : lang.toLowerCase());
    }
    case "java/nio/IntBuffer.allocate(I)Ljava/nio/IntBuffer;":
    case "java/nio/CharBuffer.allocate(I)Ljava/nio/CharBuffer;":
    case "java/nio/ShortBuffer.allocate(I)Ljava/nio/ShortBuffer;":
    case "java/nio/LongBuffer.allocate(I)Ljava/nio/LongBuffer;":
    case "java/nio/FloatBuffer.allocate(I)Ljava/nio/FloatBuffer;":
    case "java/nio/DoubleBuffer.allocate(I)Ljava/nio/DoubleBuffer;": {
      const k = owner.slice(9, owner.indexOf("Buffer")) as TypedKind;
      const n = a[0] as number;
      return new JTypedBuffer(k, new JByteBuffer(new JArray("[B", new Int8Array(n * KIND_SIZE[k]))), 0, n);
    }
    case "java/lang/management/ManagementFactory.getMemoryMXBean()Ljava/lang/management/MemoryMXBean;":
      return new JMxBean("memory");
    case "java/lang/management/ManagementFactory.getOperatingSystemMXBean()Ljava/lang/management/OperatingSystemMXBean;":
      return new JMxBean("os");
    case "java/lang/management/ManagementFactory.getRuntimeMXBean()Ljava/lang/management/RuntimeMXBean;":
      return new JMxBean("runtime");
    case "java/lang/management/ManagementFactory.getThreadMXBean()Ljava/lang/management/ThreadMXBean;":
      return new JMxBean("thread");
    case "java/awt/Desktop.isDesktopSupported()Z":
      return 0;
    case "java/awt/Desktop.getDesktop()Ljava/awt/Desktop;":
      vm.throwJava("java/lang/UnsupportedOperationException", "Desktop API is not supported on the current platform");
      return null;
    case "java/time/Instant.from(Ljava/time/temporal/TemporalAccessor;)Ljava/time/Instant;":
      if (a[0] instanceof JInstant) return a[0];
      return vm.callVirtual(a[0], "toInstant", "()Ljava/time/Instant;", []);
    case "java/util/concurrent/CompletableFuture.delayedExecutor(JLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/Executor;":
    case "java/util/concurrent/CompletableFuture.delayedExecutor(JLjava/util/concurrent/TimeUnit;Ljava/util/concurrent/Executor;)Ljava/util/concurrent/Executor;": {
      const ms = Number(vm.callVirtual(a[1], "toMillis", "(J)J", [a[0]]) as bigint);
      return new JNativeFn("java/util/concurrent/Executor", ([task]) => {
        setTimeout(() => runLater(vm, "(delayed executor)", () => void lambda(vm, task, "run", "()V", [])), ms);
        return undefined;
      });
    }
    case "java/lang/invoke/VarHandle.acquireFence()V":
    case "java/lang/invoke/VarHandle.releaseFence()V":
    case "java/lang/invoke/VarHandle.fullFence()V":
    case "java/lang/invoke/VarHandle.loadLoadFence()V":
    case "java/lang/invoke/VarHandle.storeStoreFence()V":
      return undefined; // one thread: memory fences change nothing
    case "java/lang/StrictMath.exp(D)D":
      return Math.exp(a[0] as number);
    case "java/util/concurrent/ForkJoinPool.getCommonPoolParallelism()I":
      return 1;
    case "java/util/UUID.nameUUIDFromBytes([B)Ljava/util/UUID;": {
      const d = md5(Uint8Array.from((a[0] as JArray).data as ArrayLike<number>, (x) => x & 0xff));
      d[6] = (d[6] & 0x0f) | 0x30;
      d[8] = (d[8] & 0x3f) | 0x80;
      const hex = [...d].map((x) => x.toString(16).padStart(2, "0")).join("");
      return utilInvokeStatic("java/util/UUID", "fromString", "(Ljava/lang/String;)Ljava/util/UUID;", [`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`], vm);
    }
    // --- java.time (local = the page's time zone; the JVM tests run in UTC) ---
    case "java/time/LocalDate.ofEpochDay(J)Ljava/time/LocalDate;": {
      const u = new Date(Number(a[0]) * 86400000);
      return new JDateTime("java/time/LocalDate", new Date(u.getUTCFullYear(), u.getUTCMonth(), u.getUTCDate()));
    }
    case "java/time/LocalTime.ofSecondOfDay(J)Ljava/time/LocalTime;": {
      const t = Number(a[0]);
      return new JDateTime("java/time/LocalTime", new Date(1970, 0, 1, Math.floor(t / 3600), Math.floor(t / 60) % 60, t % 60));
    }
    case "java/time/LocalTime.of(II)Ljava/time/LocalTime;":
    case "java/time/LocalTime.of(III)Ljava/time/LocalTime;":
      return new JDateTime("java/time/LocalTime", new Date(1970, 0, 1, a[0] as number, a[1] as number, (a[2] as number) ?? 0));
    case "java/time/LocalTime.now()Ljava/time/LocalTime;": {
      const n = new Date();
      return new JDateTime("java/time/LocalTime", new Date(1970, 0, 1, n.getHours(), n.getMinutes(), n.getSeconds(), n.getMilliseconds()));
    }
    case "java/time/LocalDateTime.ofInstant(Ljava/time/Instant;Ljava/time/ZoneId;)Ljava/time/LocalDateTime;":
    case "java/time/ZonedDateTime.ofInstant(Ljava/time/Instant;Ljava/time/ZoneId;)Ljava/time/ZonedDateTime;":
      return new JDateTime(owner.includes("Zoned") ? "java/time/ZonedDateTime" : "java/time/LocalDateTime", inZone(Number((a[0] as JInstant).nanos / 1_000_000n), a[1]));
    case "java/time/ZonedDateTime.now()Ljava/time/ZonedDateTime;":
      return new JDateTime("java/time/ZonedDateTime", new Date());
    case "java/time/ZoneId.systemDefault()Ljava/time/ZoneId;": {
      let region: string | null = null;
      try {
        region = Intl.DateTimeFormat().resolvedOptions().timeZone ?? null;
      } catch {
        // no Intl: the offset alone
      }
      return new JZone(region, -new Date().getTimezoneOffset() * 60, true);
    }
    case "java/time/ZoneId.of(Ljava/lang/String;)Ljava/time/ZoneId;":
      return new JZone(vm.str(a[0]), 0);
    case "java/time/ZoneOffset.ofTotalSeconds(I)Ljava/time/ZoneOffset;":
      return new JZone(null, a[0] as number);
    case "java/time/ZoneOffset.ofHours(I)Ljava/time/ZoneOffset;":
      return new JZone(null, (a[0] as number) * 3600);
    case "java/time/Period.ofDays(I)Ljava/time/Period;":
      return new JPeriod(0, 0, a[0] as number);
    case "java/time/Period.ofWeeks(I)Ljava/time/Period;":
      return new JPeriod(0, 0, (a[0] as number) * 7);
    case "java/time/Period.ofMonths(I)Ljava/time/Period;":
      return new JPeriod(0, a[0] as number, 0);
    case "java/time/Period.ofYears(I)Ljava/time/Period;":
      return new JPeriod(a[0] as number, 0, 0);
    case "java/time/Period.of(III)Ljava/time/Period;":
      return new JPeriod(a[0] as number, a[1] as number, a[2] as number);
    case "java/nio/CharBuffer.wrap(Ljava/lang/CharSequence;)Ljava/nio/CharBuffer;":
    case "java/nio/CharBuffer.wrap([C)Ljava/nio/CharBuffer;": {
      const text = typeof a[0] === "string" || !(a[0] instanceof JArray) ? vm.str(a[0]) : String.fromCharCode(...((a[0] as JArray).data as Uint16Array));
      return charBuf(text);
    }
    case "java/util/prefs/Preferences.userRoot()Ljava/util/prefs/Preferences;":
      return PREFS_USER;
    case "java/util/prefs/Preferences.systemRoot()Ljava/util/prefs/Preferences;":
      return PREFS_SYSTEM;
    case "java/util/prefs/Preferences.userNodeForPackage(Ljava/lang/Class;)Ljava/util/prefs/Preferences;":
      return PREFS_USER.child(((a[0] as JClassRef).name ?? "").replace(/\/[^/]*$/, ""));
    case "java/util/HexFormat.fromHexDigitsToLong(Ljava/lang/CharSequence;)J": {
      const t = vm.str(a[0]);
      if (!/^[0-9a-fA-F]{0,16}$/.test(t)) vm.throwJava("java/lang/IllegalArgumentException", `string length greater than 16: ${t.length}`);
      return BigInt.asIntN(64, BigInt(`0x${t || "0"}`));
    }
    case "java/util/HexFormat.fromHexDigits(Ljava/lang/CharSequence;)I": {
      const t = vm.str(a[0]);
      return Number(BigInt.asIntN(32, BigInt(`0x${t || "0"}`)));
    }
    case "java/text/BreakIterator.getWordInstance()Ljava/text/BreakIterator;":
    case "java/text/BreakIterator.getWordInstance(Ljava/util/Locale;)Ljava/text/BreakIterator;":
      return new JBreakIter("word");
    case "java/text/BreakIterator.getSentenceInstance()Ljava/text/BreakIterator;":
    case "java/text/BreakIterator.getSentenceInstance(Ljava/util/Locale;)Ljava/text/BreakIterator;":
      return new JBreakIter("sentence");
    case "java/text/BreakIterator.getCharacterInstance()Ljava/text/BreakIterator;":
    case "java/text/BreakIterator.getCharacterInstance(Ljava/util/Locale;)Ljava/text/BreakIterator;":
      return new JBreakIter("grapheme");
    case "java/text/BreakIterator.getLineInstance()Ljava/text/BreakIterator;":
    case "java/text/BreakIterator.getLineInstance(Ljava/util/Locale;)Ljava/text/BreakIterator;":
      return new JBreakIter("line");
    case "java/util/Date.from(Ljava/time/Instant;)Ljava/util/Date;":
      return dateFromMs(Number((a[0] as JInstant).nanos / 1_000_000n), vm);
    case "java/lang/invoke/MethodHandleProxies.asInterfaceInstance(Ljava/lang/Class;Ljava/lang/invoke/MethodHandle;)Ljava/lang/Object;": {
      const mh = a[1];
      return new JNativeFn((a[0] as JClassRef).name, (args) => vm.callVirtual(mh, "invokeWithArguments", "([Ljava/lang/Object;)Ljava/lang/Object;", [new JArray("[Ljava/lang/Object;", args)]));
    }
    case "java/lang/invoke/MethodHandles.arrayElementVarHandle(Ljava/lang/Class;)Ljava/lang/invoke/VarHandle;": {
      const t = (a[0] as JClassRef).name;
      return new JVarHandle(null, false, t, t.length === 2 ? t[1] : "L");
    }
    case "java/beans/Introspector.getBeanInfo(Ljava/lang/Class;)Ljava/beans/BeanInfo;":
      return beanInfo(a[0], vm);
    case "java/beans/Introspector.decapitalize(Ljava/lang/String;)Ljava/lang/String;": {
      const n = a[0] === null ? null : vm.str(a[0]);
      return !n ? n : n.length > 1 && n[1] === n[1].toUpperCase() && n[0] === n[0].toUpperCase() ? n : n[0].toLowerCase() + n.slice(1);
    }
    case "java/text/MessageFormat.format(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;":
      return messageFormat(vm.str(a[0]), [...(((a[1] as JArray | null)?.data as unknown[]) ?? [])], vm);
    case "java/text/DateFormat.getDateTimeInstance()Ljava/text/DateFormat;":
      return utilConstruct("java/text/SimpleDateFormat", "(Ljava/lang/String;)V", ["MMM d, yyyy, h:mm:ss a"], vm);
    case "java/text/DateFormat.getDateInstance()Ljava/text/DateFormat;":
      return utilConstruct("java/text/SimpleDateFormat", "(Ljava/lang/String;)V", ["MMM d, yyyy"], vm);
    case "java/text/DateFormat.getTimeInstance()Ljava/text/DateFormat;":
      return utilConstruct("java/text/SimpleDateFormat", "(Ljava/lang/String;)V", ["h:mm:ss a"], vm);
    case "java/lang/ModuleLayer.boot()Ljava/lang/ModuleLayer;":
      return BOOT_LAYER;
    case "java/lang/ref/Cleaner.create()Ljava/lang/ref/Cleaner;":
      return new JCleaner();
    case "java/lang/System.getLogger(Ljava/lang/String;)Ljava/lang/System$Logger;":
      return new JSysLogger(vm.str(a[0]));
    case "java/util/stream/StreamSupport.stream(Ljava/util/Spliterator;Z)Ljava/util/stream/Stream;": {
      const sp = a[0];
      const rest: unknown[] = [];
      if (sp instanceof JSpliterator) while (sp.i < sp.items.length) rest.push(sp.items[sp.i++]);
      else vm.callVirtual(sp, "forEachRemaining", "(Ljava/util/function/Consumer;)V", [new JNativeFn("java/util/function/Consumer", ([x]) => void rest.push(x))]);
      return new JStream(rest, null);
    }
    case "java/lang/Character.offsetByCodePoints(Ljava/lang/CharSequence;II)I":
      return offsetByCodePoints(vm.str(a[0]), a[1] as number, a[2] as number, vm);
    case "java/util/Map$Entry.comparingByKey()Ljava/util/Comparator;":
    case "java/util/Map$Entry.comparingByValue()Ljava/util/Comparator;": {
      const part = name === "comparingByKey" ? "getKey" : "getValue";
      return new JNativeFn("java/util/Comparator", ([x, y]) => naturalCompare(entryPart(x, part, vm), entryPart(y, part, vm), vm));
    }
    case "java/util/Map$Entry.comparingByKey(Ljava/util/Comparator;)Ljava/util/Comparator;":
    case "java/util/Map$Entry.comparingByValue(Ljava/util/Comparator;)Ljava/util/Comparator;": {
      const part = name === "comparingByKey" ? "getKey" : "getValue";
      const c = a[0];
      return new JNativeFn("java/util/Comparator", ([x, y]) => lambda(vm, c, "compare", "(Ljava/lang/Object;Ljava/lang/Object;)I", [entryPart(x, part, vm), entryPart(y, part, vm)]));
    }
    case "java/util/function/IntUnaryOperator.identity()Ljava/util/function/IntUnaryOperator;":
      return new JNativeFn("java/util/function/IntUnaryOperator", ([x]) => x);
    case "java/util/function/LongUnaryOperator.identity()Ljava/util/function/LongUnaryOperator;":
      return new JNativeFn("java/util/function/LongUnaryOperator", ([x]) => x);
    case "java/util/function/DoubleUnaryOperator.identity()Ljava/util/function/DoubleUnaryOperator;":
      return new JNativeFn("java/util/function/DoubleUnaryOperator", ([x]) => x);
    case "java/util/function/Predicate.not(Ljava/util/function/Predicate;)Ljava/util/function/Predicate;": {
      const t = a[0];
      if (t === null || t === undefined) vm.throwJava("java/lang/NullPointerException", null);
      return new JNativeFn("java/util/function/Predicate", ([x]) => ((lambda(vm, t, "test", "(Ljava/lang/Object;)Z", [x]) as number) ? 0 : 1));
    }
    case "java/util/Spliterators.spliteratorUnknownSize(Ljava/util/Iterator;I)Ljava/util/Spliterator;":
    case "java/util/Spliterators.spliterator(Ljava/util/Iterator;JI)Ljava/util/Spliterator;": {
      const it = a[0];
      const items: unknown[] = [];
      while (vm.callVirtual(it, "hasNext", "()Z", [])) items.push(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []));
      return new JSpliterator(items, a[a.length - 1] as number);
    }
    case "java/util/Spliterators.spliterator(Ljava/util/Collection;I)Ljava/util/Spliterator;":
      return new JSpliterator(itemsOf(a[0], vm), (a[1] as number) | SIZED | SUBSIZED);
    case "java/util/Spliterators.spliterator([Ljava/lang/Object;I)Ljava/util/Spliterator;":
      return new JSpliterator([...((a[0] as JArray).data as unknown[])], (a[1] as number) | SIZED | SUBSIZED);
    case "java/util/Spliterators.spliterator([Ljava/lang/Object;III)Ljava/util/Spliterator;":
      return new JSpliterator(((a[0] as JArray).data as unknown[]).slice(a[1] as number, a[2] as number), (a[3] as number) | SIZED | SUBSIZED);
    case "java/util/Spliterators.emptySpliterator()Ljava/util/Spliterator;":
      return new JSpliterator([], SIZED | SUBSIZED);
    case "java/lang/System.getProperties()Ljava/util/Properties;": {
      const p = utilConstruct("java/util/Properties", "()V", [], vm);
      for (const [k, v] of PROPS) vm.callVirtual(p, "setProperty", "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/Object;", [k, v]);
      return p;
    }
    case "java/security/AccessController.doPrivileged(Ljava/security/PrivilegedAction;)Ljava/lang/Object;":
      return lambda(vm, a[0], "run", "()Ljava/lang/Object;", []);
    case "java/security/AccessController.doPrivileged(Ljava/security/PrivilegedExceptionAction;)Ljava/lang/Object;":
      return lambda(vm, a[0], "run", "()Ljava/lang/Object;", []);
    // LockSupport.park*: runtime/threads.ts (a background thread ends at its second park).
    case "java/lang/Math.floorMod(JI)I":
    case "java/lang/Math.floorMod(JJ)J": {
      const x = a[0] as bigint, y = BigInt(a[1] as number | bigint);
      if (y === 0n) vm.throwJava("java/lang/ArithmeticException", "/ by zero");
      const m = ((x % y) + y) % y;
      return desc.endsWith("I") ? Number(m) : m;
    }
    case "java/lang/Math.floorDiv(JI)J":
    case "java/lang/Math.floorDiv(JJ)J": {
      const x = a[0] as bigint, y = BigInt(a[1] as number | bigint);
      if (y === 0n) vm.throwJava("java/lang/ArithmeticException", "/ by zero");
      const q = x / y;
      return BigInt.asIntN(64, (x % y !== 0n) && ((x < 0n) !== (y < 0n)) ? q - 1n : q);
    }
    case "java/lang/Math.copySign(DD)D":
    case "java/lang/Math.copySign(FF)F": {
      const mag = Math.abs(a[0] as number);
      const neg = (a[1] as number) < 0 || Object.is(a[1], -0);
      return neg ? -mag : mag;
    }
    case "java/lang/Long.numberOfTrailingZeros(J)I": {
      let v = BigInt.asUintN(64, a[0] as bigint);
      if (v === 0n) return 64;
      let n = 0;
      while ((v & 1n) === 0n) (v >>= 1n), n++;
      return n;
    }
    case "java/lang/Long.numberOfLeadingZeros(J)I": {
      const v = BigInt.asUintN(64, a[0] as bigint);
      return v === 0n ? 64 : 64 - v.toString(2).length;
    }
    case "java/lang/Long.bitCount(J)I":
      return [...BigInt.asUintN(64, a[0] as bigint).toString(2)].filter((c) => c === "1").length;
    case "java/lang/Float.floatToRawIntBits(F)I": {
      const b = new DataView(new ArrayBuffer(4));
      b.setFloat32(0, a[0] as number);
      return b.getInt32(0);
    }
    case "java/lang/Double.doubleToRawLongBits(D)J": {
      const b = new DataView(new ArrayBuffer(8));
      b.setFloat64(0, a[0] as number);
      return b.getBigInt64(0);
    }
  }
  if (owner === "java/util/Arrays" && name === "fill") {
    // fill(T[] a, v) / fill(T[] a, from, to, v), every array type.
    const arr = a[0] as JArray;
    if (arr === null || arr === undefined) vm.throwJava("java/lang/NullPointerException", null);
    const data = arr.data as unknown as { [i: number]: unknown; length: number };
    const [from, to, v] = a.length === 2 ? [0, data.length, a[1]] : [a[1] as number, a[2] as number, a[3]];
    if (from > to) vm.throwJava("java/lang/IllegalArgumentException", `fromIndex(${from}) > toIndex(${to})`);
    if (from < 0 || to > data.length) vm.throwJava("java/lang/ArrayIndexOutOfBoundsException", `Array index out of range: ${from < 0 ? from : to}`);
    for (let i = from; i < to; i++) data[i] = v as never;
    return undefined;
  }
  return NOT_MORE;
}

export function moreConstruct(owner: string, desc: string, a: unknown[], vm: VM): unknown {
  if (owner.startsWith("org/apache/commons/lang3/") || owner === "com/google/common/util/concurrent/AtomicDouble" || owner === "io/netty/util/concurrent/DefaultThreadFactory") {
    const l = libConstruct(owner, desc, a);
    if (l !== NOT_LIB) return l;
  }
  if (owner.startsWith("java/awt/")) {
    const w = awtConstruct(owner, desc, a, vm);
    if (w !== NOT_AWT) return w;
  }
  if (owner.startsWith("java/util/zip/") || owner.startsWith("java/util/jar/Jar")) {
    const z = zipConstruct(owner, desc, a, vm);
    if (z !== NOT_ZIP) return z;
  }
  switch (`${owner}${desc}`) {
    case "java/util/StringJoiner(Ljava/lang/CharSequence;)V":
      return new JStringJoiner(vm.str(a[0]), "", "");
    case "java/util/StringJoiner(Ljava/lang/CharSequence;Ljava/lang/CharSequence;Ljava/lang/CharSequence;)V":
      return new JStringJoiner(vm.str(a[0]), vm.str(a[1]), vm.str(a[2]));
    case "java/util/concurrent/locks/StampedLock()V":
      return new JStampedLock();
    case "java/lang/ref/ReferenceQueue()V":
      return new JRefQueue();
    case "java/text/ParsePosition(I)V":
      return new JParsePosition(a[0] as number);
    case "java/io/DataOutputStream(Ljava/io/OutputStream;)V":
      return new JDataOut(a[0]);
    case "java/io/DataInputStream(Ljava/io/InputStream;)V":
      return new JDataIn(a[0]);
    case "java/text/StringCharacterIterator(Ljava/lang/String;)V":
      return new JCharIter(vm.str(a[0]), 0, vm.str(a[0]).length, 0);
    case "java/text/StringCharacterIterator(Ljava/lang/String;I)V":
      return new JCharIter(vm.str(a[0]), 0, vm.str(a[0]).length, a[1] as number);
    case "java/text/StringCharacterIterator(Ljava/lang/String;III)V":
      return new JCharIter(vm.str(a[0]), a[1] as number, a[2] as number, a[3] as number);
    case "java/io/PushbackInputStream(Ljava/io/InputStream;)V":
    case "java/io/PushbackInputStream(Ljava/io/InputStream;I)V":
      return new JPushback(a[0], false);
    case "java/io/PushbackReader(Ljava/io/Reader;)V":
    case "java/io/PushbackReader(Ljava/io/Reader;I)V":
      return new JPushback(a[0], true);
    case "java/util/concurrent/FutureTask(Ljava/util/concurrent/Callable;)V":
      return new JFutureTask(a[0], null, false);
    case "java/util/concurrent/FutureTask(Ljava/lang/Runnable;Ljava/lang/Object;)V":
      return new JFutureTask(a[0], a[1], true);
    case "java/text/MessageFormat(Ljava/lang/String;)V":
    case "java/text/MessageFormat(Ljava/lang/String;Ljava/util/Locale;)V":
      return new JMessageFormat(vm.str(a[0]));
    case "java/security/DigestInputStream(Ljava/io/InputStream;Ljava/security/MessageDigest;)V":
      return new JDigestIn(a[0], a[1]);
    case "java/util/Timer()V":
    case "java/util/Timer(Z)V":
    case "java/util/Timer(Ljava/lang/String;)V":
    case "java/util/Timer(Ljava/lang/String;Z)V":
      return new JTimer();
    case "java/util/LongSummaryStatistics(JJJJ)V":
    case "java/util/IntSummaryStatistics(JIIJ)V": {
      const st = new JStats(owner.includes("Long") ? "J" : "I");
      st.count = a[0] as bigint;
      st.min = owner.includes("Long") ? (a[1] as bigint) : (a[1] as number);
      st.max = owner.includes("Long") ? (a[2] as bigint) : (a[2] as number);
      st.sum = owner.includes("Long") ? (a[3] as bigint) : Number(a[3]);
      return st;
    }
    case "java/util/IntSummaryStatistics()V":
      return new JStats("I");
    case "java/util/LongSummaryStatistics()V":
      return new JStats("J");
    case "java/util/DoubleSummaryStatistics()V":
      return new JStats("D");
    case "java/util/concurrent/ConcurrentHashMap(Ljava/util/Map;)V":
    case "java/util/IdentityHashMap(Ljava/util/Map;)V":
    case "java/util/WeakHashMap(Ljava/util/Map;)V": {
      const m = new JMap();
      for (const [k, v] of entriesOf(a[0], vm)) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, v]);
      return m;
    }
    case "java/util/jar/Manifest()V":
      return new JManifest();
    case "java/util/jar/Manifest(Ljava/io/InputStream;)V": {
      const mf = new JManifest();
      const b = vm.callVirtual(a[0], "readAllBytes", "()[B", []) as JArray;
      parseManifest(new TextDecoder().decode(Uint8Array.from(b.data as ArrayLike<number>, (x) => x & 0xff)), mf);
      return mf;
    }
    case "java/util/jar/Attributes()V":
      return new JAttributes();
    case "java/util/jar/Attributes$Name(Ljava/lang/String;)V":
      return new JAttrName(vm.str(a[0]));
  }
  return NOT_MORE;
}

// ---------------------------------------------------------------------------------------------
// Virtual methods

/** Any object: spliterator() (Collection / Iterable default), and Object's monitor methods. */
export function moreAnyVirtual(self: unknown, name: string, desc: string, vm: VM, _args: unknown[] = []): unknown {
  const a = _args;
  const key = name + desc;
  if (self !== null && typeof self === "object" && libClasses(self)) {
    const l = libVirtual(self, name, desc, a, vm);
    if (l !== NOT_LIB) return l;
  }
  if (self !== null && typeof self === "object" && awtClasses(self)) {
    const w = awtVirtual(self, name, desc, a, vm);
    if (w !== NOT_AWT) return w;
  }
  if (self !== null && typeof self === "object" && zipClasses(self)) {
    const z = zipVirtual(self, name, desc, a, vm);
    if (z !== NOT_ZIP) return z;
  }
  if (self instanceof JStats) return statsMethod(self, key, a, vm);
  if (self instanceof JBigDecimal && key === "toBigInteger()Ljava/math/BigInteger;") return new JBigInt(self.s >= 0 ? self.u / 10n ** BigInt(self.s) : self.u * 10n ** BigInt(-self.s));
  if (self instanceof JBigDecimal && key === "toBigIntegerExact()Ljava/math/BigInteger;") {
    if (self.s > 0 && self.u % 10n ** BigInt(self.s) !== 0n) vm.throwJava("java/lang/ArithmeticException", "Rounding necessary");
    return new JBigInt(self.s >= 0 ? self.u / 10n ** BigInt(self.s) : self.u * 10n ** BigInt(-self.s));
  }
  if (self instanceof JVarHandle) {
    const r = varHandleMethod(self, name, a, vm);
    if (r !== NOT_MORE) return r;
    if (name === "varType") return { name: self.type } as never;
  }
  if ((key === "findVarHandle(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/invoke/VarHandle;" || key === "findStaticVarHandle(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/Class;)Ljava/lang/invoke/VarHandle;") && vm.isInstance?.(self, "java/lang/invoke/MethodHandles$Lookup")) {
    const f = vm.callVirtual(a[0], "getDeclaredField", "(Ljava/lang/String;)Ljava/lang/reflect/Field;", [a[1]]);
    vm.callVirtual(f, "setAccessible", "(Z)V", [1]);
    const t = (a[2] as JClassRef).name;
    const prim: Record<string, string> = { int: "I", long: "J", boolean: "Z", byte: "B", short: "S", char: "C", float: "F", double: "D" };
    return new JVarHandle(f, name === "findStaticVarHandle", null, prim[t] ?? `L${t};`);
  }
  if (self instanceof JBeanInfo && key === "getPropertyDescriptors()[Ljava/beans/PropertyDescriptor;") return new JArray("[Ljava/beans/PropertyDescriptor;", [...self.props]);
  if (self instanceof JPropDesc) {
    switch (key) {
      case "getName()Ljava/lang/String;":
        return self.name;
      case "getPropertyType()Ljava/lang/Class;":
        return self.type;
      case "getReadMethod()Ljava/lang/reflect/Method;":
        return self.read;
      case "getWriteMethod()Ljava/lang/reflect/Method;":
        return self.write;
      case "getDisplayName()Ljava/lang/String;":
        return self.name;
    }
  }
  if (self instanceof JMessageFormat) {
    switch (key) {
      case "format(Ljava/lang/Object;)Ljava/lang/String;":
      case "format([Ljava/lang/Object;)Ljava/lang/String;":
        return messageFormat(self.pattern, a[0] instanceof JArray ? [...(a[0].data as unknown[])] : [a[0]], vm);
      case "toPattern()Ljava/lang/String;":
        return self.pattern;
      case "applyPattern(Ljava/lang/String;)V":
        self.pattern = vm.str(a[0]);
        return undefined;
      case "setLocale(Ljava/util/Locale;)V":
        return undefined;
    }
  }
  if (self instanceof JDigestIn) {
    const feed = (bytes: JArray, off: number, n: number) => {
      if (self.on && n > 0) vm.callVirtual(self.digest, "update", "([BII)V", [bytes, off, n]);
    };
    switch (key) {
      case "read()I": {
        const b = vm.callVirtual(self.inner, "read", "()I", []) as number;
        if (b >= 0 && self.on) vm.callVirtual(self.digest, "update", "(B)V", [(b << 24) >> 24]);
        return b;
      }
      case "read([BII)I": {
        const n = vm.callVirtual(self.inner, "read", "([BII)I", a) as number;
        feed(a[0] as JArray, a[1] as number, n);
        return n;
      }
      case "read([B)I": {
        const n = vm.callVirtual(self.inner, "read", "([B)I", a) as number;
        feed(a[0] as JArray, 0, n);
        return n;
      }
      case "readAllBytes()[B": {
        const b = vm.callVirtual(self.inner, "readAllBytes", "()[B", []) as JArray;
        feed(b, 0, (b.data as ArrayLike<number>).length);
        return b;
      }
      case "getMessageDigest()Ljava/security/MessageDigest;":
        return self.digest;
      case "setMessageDigest(Ljava/security/MessageDigest;)V":
        self.digest = a[0];
        return undefined;
      case "on(Z)V":
        self.on = !!a[0];
        return undefined;
      case "close()V":
        return vm.callVirtual(self.inner, "close", "()V", []);
      case "available()I":
        return vm.callVirtual(self.inner, "available", "()I", []);
    }
  }
  if (self instanceof JModuleLayer) {
    if (key === "findModule(Ljava/lang/String;)Ljava/util/Optional;") return utilInvokeStatic("java/util/Optional", "empty", "()Ljava/util/Optional;", [], vm);
    if (key === "modules()Ljava/util/Set;") return utilConstruct("java/util/HashSet", "()V", [], vm);
  }
  if (key === "dumpAllThreads(ZZ)[Ljava/lang/management/ThreadInfo;") return new JArray("[Ljava/lang/management/ThreadInfo;", []);
  // Mod classes extending the empty JDK bases of classlib.ts initSuper: the base's own methods.
  const jo = self as { fields?: Map<string, unknown> } | null;
  if (jo && jo.fields instanceof Map) {
    const f = jo.fields;
    if ((vm.isInstance?.(self, "java/io/FilterWriter") || vm.isInstance?.(self, "java/io/FilterReader")) && f.has("@delegate")) return vm.callVirtual(f.get("@delegate"), name, desc, a);
    if (vm.isInstance?.(self, "java/util/Observable")) {
      const obs = (f.get("@observers") as unknown[] | undefined) ?? [];
      f.set("@observers", obs);
      switch (key) {
        case "addObserver(Ljava/util/Observer;)V":
          if (a[0] === null) vm.throwJava("java/lang/NullPointerException", null);
          if (!obs.includes(a[0])) obs.push(a[0]);
          return undefined;
        case "deleteObserver(Ljava/util/Observer;)V":
          if (obs.includes(a[0])) obs.splice(obs.indexOf(a[0]), 1);
          return undefined;
        case "deleteObservers()V":
          obs.length = 0;
          return undefined;
        case "countObservers()I":
          return obs.length;
        case "setChanged()V":
          f.set("@changed", 1);
          return undefined;
        case "clearChanged()V":
          f.set("@changed", 0);
          return undefined;
        case "hasChanged()Z":
          return f.get("@changed") ? 1 : 0;
        case "notifyObservers()V":
        case "notifyObservers(Ljava/lang/Object;)V":
          if (!f.get("@changed")) return undefined;
          f.set("@changed", 0);
          for (const o of [...obs].reverse()) vm.callVirtual(o, "update", "(Ljava/util/Observable;Ljava/lang/Object;)V", [self, a[0] ?? null]);
          return undefined;
      }
    }
    if (vm.isInstance?.(self, "java/util/concurrent/locks/AbstractQueuedSynchronizer")) {
      const st = () => (f.get("@state") as number | undefined) ?? 0;
      switch (key) {
        case "getState()I":
          return st();
        case "setState(I)V":
          f.set("@state", a[0]);
          return undefined;
        case "compareAndSetState(II)Z":
          if (st() !== a[0]) return 0;
          f.set("@state", a[1]);
          return 1;
        case "acquire(I)V":
        case "acquireInterruptibly(I)V":
          // one thread: the mod's tryAcquire decides; a lock it can't take now never frees up
          if (!vm.callVirtual(self, "tryAcquire", "(I)Z", [a[0]])) vm.throwJava("java/lang/IllegalMonitorStateException", "would block forever (one thread)");
          return undefined;
        case "tryAcquireNanos(IJ)Z":
          return vm.callVirtual(self, "tryAcquire", "(I)Z", [a[0]]);
        case "release(I)Z":
          return vm.callVirtual(self, "tryRelease", "(I)Z", [a[0]]);
        case "acquireShared(I)V":
        case "acquireSharedInterruptibly(I)V":
          if ((vm.callVirtual(self, "tryAcquireShared", "(I)I", [a[0]]) as number) < 0) vm.throwJava("java/lang/IllegalMonitorStateException", "would block forever (one thread)");
          return undefined;
        case "releaseShared(I)Z":
          return vm.callVirtual(self, "tryReleaseShared", "(I)Z", [a[0]]);
        case "hasQueuedThreads()Z":
        case "hasContended()Z":
        case "hasQueuedPredecessors()Z":
          return 0;
        case "getQueueLength()I":
          return 0;
        case "setExclusiveOwnerThread(Ljava/lang/Thread;)V":
          f.set("@owner", a[0]);
          return undefined;
        case "getExclusiveOwnerThread()Ljava/lang/Thread;":
          return f.get("@owner") ?? null;
      }
    }
    if (f.has("@est") && f.has("@chars")) {
      switch (name) {
        case "estimateSize":
          return f.get("@est");
        case "characteristics":
          return f.get("@chars");
        case "trySplit":
          return null;
        case "forEachRemaining":
          while (vm.callVirtual(self, "tryAdvance", desc.replace(")V", ")Z"), a)) {
            // keep going
          }
          return undefined;
        case "getExactSizeIfKnown":
          return ((f.get("@chars") as number) & SIZED) ? f.get("@est") : -1n;
        case "hasCharacteristics":
          return ((f.get("@chars") as number) & (a[0] as number)) === (a[0] as number) ? 1 : 0;
      }
    }
    if (vm.isInstance?.(self, "java/util/concurrent/ForkJoinWorkerThread") && (name === "onStart" || name === "onTermination")) return undefined;
  }
  if (key === "getEncoding()Ljava/lang/String;" && vm.isInstance?.(self, "java/io/InputStreamReader")) return "UTF8";
  if (key === "getRootDirectories()Ljava/lang/Iterable;" && vm.isInstance?.(self, "java/nio/file/FileSystem")) return vm.newList([new JPath("/")]);
  if (key === "getLayer()Ljava/lang/ModuleLayer;" && self === UNNAMED_MODULE) return null;
  if (self instanceof JNamedConst && self.owner === "java/time/temporal/ChronoUnit") {
    const i = CHRONO_UNITS.indexOf(self.name);
    switch (key) {
      case "isTimeBased()Z":
        return i < 7 ? 1 : 0;
      case "isDateBased()Z":
        return i >= 7 && i < 15 ? 1 : 0;
      case "isDurationEstimated()Z":
        return i >= 7 ? 1 : 0;
      case "ordinal()I":
        return i;
      case "name()Ljava/lang/String;":
        return self.name;
      case "toString()Ljava/lang/String;":
        return self.name === "HALF_DAYS" ? "HalfDays" : self.name[0] + self.name.slice(1).toLowerCase();
      case "getDuration()Ljava/time/Duration;":
        return new JDuration(CHRONO_NANOS[self.name] ?? 0n);
      case "between(Ljava/time/temporal/Temporal;Ljava/time/temporal/Temporal;)J": {
        const ms = (t: unknown) => (t instanceof JInstant ? Number(t.nanos / 1_000_000n) : t instanceof JDateTime ? t.d.getTime() : 0);
        const diff = BigInt(ms(a[1]) - ms(a[0])) * 1_000_000n;
        return diff / (CHRONO_NANOS[self.name] ?? 1n);
      }
      case "compareTo(Ljava/lang/Enum;)I":
      case "compareTo(Ljava/lang/Object;)I":
        return i - CHRONO_UNITS.indexOf((a[0] as JNamedConst).name);
    }
  }
  if (self instanceof JFutureTask) {
    const run = () => {
      if (self.done || self.cancelled) return;
      try {
        self.value = self.runnable ? (lambda(vm, self.task, "run", "()V", []), self.result) : lambda(vm, self.task, "call", "()Ljava/lang/Object;", []);
      } catch (e) {
        if (!(e instanceof JavaThrow)) throw e;
        self.error = e.obj;
      }
      self.done = true;
    };
    switch (key) {
      case "run()V":
        run();
        return undefined;
      case "get()Ljava/lang/Object;":
      case "get(JLjava/util/concurrent/TimeUnit;)Ljava/lang/Object;":
        run();
        if (self.cancelled) vm.throwJava("java/util/concurrent/CancellationException", null);
        if (self.error) vm.throwJava("java/util/concurrent/ExecutionException", vm.str(self.error));
        return self.value;
      case "isDone()Z":
        return self.done || self.cancelled ? 1 : 0;
      case "cancel(Z)Z":
        if (self.done) return 0;
        self.cancelled = true;
        return 1;
      case "isCancelled()Z":
        return self.cancelled ? 1 : 0;
    }
  }
  if (self instanceof JTypedBuffer && self.kind === "Char") {
    switch (key) {
      case "toString()Ljava/lang/String;":
        return charBufText(self);
      case "length()I":
        return self.limit - self.pos;
      case "charAt(I)C":
        return self.bytes.view.getUint16(self.off + (self.pos + (a[0] as number)) * 2, self.bytes.little);
      case "subSequence(II)Ljava/nio/CharBuffer;":
      case "subSequence(II)Ljava/lang/CharSequence;":
        return charBuf(charBufText(self, self.pos + (a[0] as number), self.pos + (a[1] as number)));
      case "put(Ljava/lang/String;)Ljava/nio/CharBuffer;":
      case "append(Ljava/lang/CharSequence;)Ljava/nio/CharBuffer;": {
        const t = vm.str(a[0]);
        for (let i = 0; i < t.length; i++) typedBufferMethod(self, "put", "(C)Ljava/nio/CharBuffer;", [t.charCodeAt(i)], vm);
        return self;
      }
    }
  }
  if (self instanceof JCharsetCoder) {
    const cs = self.charset;
    const enc = (t: string): Uint8Array => {
      const u = cs.toUpperCase().replace(/_/g, "-");
      if (u === "UTF-8" || u === "UTF8") return new TextEncoder().encode(t);
      return Uint8Array.from(t, (c) => (c.charCodeAt(0) > (u.includes("ASCII") ? 0x7f : 0xff) ? 63 : c.charCodeAt(0)));
    };
    const dec = (b: Uint8Array): string => {
      try {
        return new TextDecoder(cs.toLowerCase() === "us-ascii" ? "ascii" : cs.toLowerCase()).decode(b);
      } catch {
        return String.fromCharCode(...b);
      }
    };
    const bbBytes = (bb: JByteBuffer): Uint8Array => {
      const d = bb.arr.data as Int8Array;
      return Uint8Array.from(d.subarray(bb.pos, bb.limit), (x) => x & 0xff);
    };
    switch (key) {
      case "decode(Ljava/nio/ByteBuffer;)Ljava/nio/CharBuffer;": {
        const bb = a[0] as JByteBuffer;
        const t = dec(bbBytes(bb));
        bb.pos = bb.limit;
        return charBuf(t);
      }
      case "encode(Ljava/nio/CharBuffer;)Ljava/nio/ByteBuffer;": {
        const cb = a[0] as JTypedBuffer;
        const b = enc(charBufText(cb));
        cb.pos = cb.limit;
        return new JByteBuffer(new JArray("[B", Int8Array.from(b, (x) => (x << 24) >> 24)));
      }
      case "decode(Ljava/nio/ByteBuffer;Ljava/nio/CharBuffer;Z)Ljava/nio/charset/CoderResult;": {
        const bb = a[0] as JByteBuffer, cb = a[1] as JTypedBuffer;
        const t = dec(bbBytes(bb));
        const room = cb.limit - cb.pos;
        const take = Math.min(room, t.length);
        for (let i = 0; i < take; i++) typedBufferMethod(cb, "put", "(C)Ljava/nio/CharBuffer;", [t.charCodeAt(i)], vm);
        if (take === t.length) bb.pos = bb.limit;
        else bb.pos += enc(t.slice(0, take)).length;
        return take < t.length ? CODER_OVERFLOW : CODER_UNDERFLOW;
      }
      case "encode(Ljava/nio/CharBuffer;Ljava/nio/ByteBuffer;Z)Ljava/nio/charset/CoderResult;": {
        const cb = a[0] as JTypedBuffer, bb = a[1] as JByteBuffer;
        const t = charBufText(cb);
        let used = 0;
        for (let i = 0; i < t.length; i++) {
          const b = enc(t[i]);
          if (bb.pos + b.length > bb.limit) {
            cb.pos += used;
            return CODER_OVERFLOW;
          }
          for (const x of b) (bb.arr.data as Int8Array)[bb.pos++] = (x << 24) >> 24;
          used++;
        }
        cb.pos += used;
        return CODER_UNDERFLOW;
      }
      case "flush(Ljava/nio/CharBuffer;)Ljava/nio/charset/CoderResult;":
      case "flush(Ljava/nio/ByteBuffer;)Ljava/nio/charset/CoderResult;":
        return CODER_UNDERFLOW;
      case "isLegalReplacement([B)Z":
        return 1;
    }
  }
  if (self === CODER_UNDERFLOW || self === CODER_OVERFLOW) {
    switch (name) {
      case "isUnderflow":
        return self === CODER_UNDERFLOW ? 1 : 0;
      case "isOverflow":
        return self === CODER_OVERFLOW ? 1 : 0;
      case "isError":
      case "isMalformed":
      case "isUnmappable":
        return 0;
      case "toString":
        return self === CODER_UNDERFLOW ? "UNDERFLOW" : "OVERFLOW";
      case "throwException":
        vm.throwJava(self === CODER_UNDERFLOW ? "java/nio/BufferUnderflowException" : "java/nio/BufferOverflowException", null);
    }
  }
  if (self instanceof JPrefs) {
    switch (key) {
      case "node(Ljava/lang/String;)Ljava/util/prefs/Preferences;": {
        const p = vm.str(a[0]);
        return p.startsWith("/") ? (self.user ? PREFS_USER : PREFS_SYSTEM).child(p) : self.child(p);
      }
      case "nodeExists(Ljava/lang/String;)Z":
        return 1;
      case "get(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/String;":
        return self.vals.get(vm.str(a[0])) ?? a[1];
      case "put(Ljava/lang/String;Ljava/lang/String;)V":
        self.vals.set(vm.str(a[0]), vm.str(a[1]));
        return undefined;
      case "getInt(Ljava/lang/String;I)I": {
        const v = self.vals.get(vm.str(a[0]));
        return v !== undefined && /^-?\d+$/.test(v) ? Number(v) | 0 : a[1];
      }
      case "putInt(Ljava/lang/String;I)V":
      case "putLong(Ljava/lang/String;J)V":
      case "putBoolean(Ljava/lang/String;Z)V":
      case "putDouble(Ljava/lang/String;D)V":
      case "putFloat(Ljava/lang/String;F)V":
        self.vals.set(vm.str(a[0]), name === "putBoolean" ? String(!!a[1]) : String(a[1]));
        return undefined;
      case "getLong(Ljava/lang/String;J)J": {
        const v = self.vals.get(vm.str(a[0]));
        return v !== undefined && /^-?\d+$/.test(v) ? BigInt(v) : a[1];
      }
      case "getBoolean(Ljava/lang/String;Z)Z": {
        const v = self.vals.get(vm.str(a[0]));
        return v === "true" ? 1 : v === "false" ? 0 : a[1];
      }
      case "getDouble(Ljava/lang/String;D)D":
      case "getFloat(Ljava/lang/String;F)F": {
        const v = Number(self.vals.get(vm.str(a[0])));
        return Number.isNaN(v) || self.vals.get(vm.str(a[0])) === undefined ? a[1] : v;
      }
      case "remove(Ljava/lang/String;)V":
        self.vals.delete(vm.str(a[0]));
        return undefined;
      case "keys()[Ljava/lang/String;":
        return new JArray("[Ljava/lang/String;", [...self.vals.keys()]);
      case "childrenNames()[Ljava/lang/String;":
        return new JArray("[Ljava/lang/String;", [...self.kids.keys()]);
      case "clear()V":
        self.vals.clear();
        return undefined;
      case "flush()V":
      case "sync()V":
      case "removeNode()V":
        return undefined;
      case "name()Ljava/lang/String;":
        return self.name;
      case "absolutePath()Ljava/lang/String;":
      case "toString()Ljava/lang/String;":
        return self.absolutePath;
      case "isUserNode()Z":
        return self.user ? 1 : 0;
      case "parent()Ljava/util/prefs/Preferences;":
        return self.parent;
    }
  }
  if (self instanceof JCharIter) {
    const DONE = 0xffff;
    const cur = () => (self.pos >= self.begin && self.pos < self.end ? self.text.charCodeAt(self.pos) : DONE);
    switch (name) {
      case "current":
        return cur();
      case "first":
        self.pos = self.begin;
        return cur();
      case "last":
        self.pos = self.end > self.begin ? self.end - 1 : self.end;
        return cur();
      case "next":
        if (self.pos < self.end) self.pos++;
        return cur();
      case "previous":
        if (self.pos <= self.begin) return DONE;
        self.pos--;
        return cur();
      case "setIndex":
        self.pos = a[0] as number;
        return cur();
      case "getIndex":
        return self.pos;
      case "getBeginIndex":
        return self.begin;
      case "getEndIndex":
        return self.end;
      case "setText":
        self.text = vm.str(a[0]);
        self.begin = 0;
        self.end = self.text.length;
        self.pos = 0;
        return undefined;
      case "clone":
        return new JCharIter(self.text, self.begin, self.end, self.pos);
    }
  }
  if (self instanceof JBreakIter) {
    const DONE = -1;
    switch (key) {
      case "setText(Ljava/lang/String;)V":
        self.setText(vm.str(a[0]));
        return undefined;
      case "first()I":
        self.i = 0;
        return self.bounds[0];
      case "last()I":
        self.i = self.bounds.length - 1;
        return self.bounds[self.i];
      case "next()I":
        if (self.i >= self.bounds.length - 1) return DONE;
        return self.bounds[++self.i];
      case "previous()I":
        if (self.i <= 0) return DONE;
        return self.bounds[--self.i];
      case "current()I":
        return self.bounds[self.i];
      case "following(I)I": {
        const k = self.bounds.findIndex((b) => b > (a[0] as number));
        if (k < 0) return DONE;
        self.i = k;
        return self.bounds[k];
      }
      case "preceding(I)I": {
        let k = -1;
        for (let j = 0; j < self.bounds.length; j++) if (self.bounds[j] < (a[0] as number)) k = j;
        if (k < 0) return DONE;
        self.i = k;
        return self.bounds[k];
      }
      case "isBoundary(I)Z":
        return self.bounds.includes(a[0] as number) ? 1 : 0;
    }
  }
  if (self instanceof JPushback) {
    if (key === (self.reader ? "unread(I)V" : "unread(I)V")) {
      self.back.unshift(a[0] as number);
      return undefined;
    }
    if (key === "unread([B)V" || key === "unread([C)V" || key === "unread([BII)V" || key === "unread([CII)V") {
      const d = (a[0] as JArray).data as ArrayLike<number>;
      const off = a.length > 1 ? (a[1] as number) : 0, n = a.length > 1 ? (a[2] as number) : d.length;
      const units: number[] = [];
      for (let i = off; i < off + n; i++) units.push(self.reader ? d[i] : d[i] & 0xff);
      self.back.unshift(...units);
      return undefined;
    }
    if (key === "read()I") return self.back.length ? self.back.shift()! : vm.callVirtual(self.inner, "read", "()I", []);
    if (key === "read([BII)I" || key === "read([CII)I" || key === "read([B)I" || key === "read([C)I") {
      const arr = a[0] as JArray;
      const d = arr.data as unknown as { [i: number]: number; length: number };
      const off = a.length > 1 ? (a[1] as number) : 0, n = a.length > 1 ? (a[2] as number) : d.length;
      let k = 0;
      while (k < n && self.back.length) {
        const u = self.back.shift()!;
        d[off + k++] = self.reader ? u : (u << 24) >> 24;
      }
      if (k === n) return k;
      const r = vm.callVirtual(self.inner, "read", self.reader ? "([CII)I" : "([BII)I", [arr, off + k, n - k]) as number;
      return r < 0 ? (k ? k : -1) : k + r;
    }
    if (key === "readAllBytes()[B") {
      const rest = vm.callVirtual(self.inner, "readAllBytes", "()[B", []) as JArray;
      return new JArray("[B", Int8Array.from([...self.back.splice(0).map((x) => (x << 24) >> 24), ...((rest.data as Int8Array) ?? [])]));
    }
    if (key === "available()I") return self.back.length + ((vm.callVirtual(self.inner, "available", "()I", []) as number) ?? 0);
    if (key === "ready()Z") return self.back.length ? 1 : vm.callVirtual(self.inner, "ready", "()Z", []);
    if (key === "markSupported()Z") return 0;
    if (key === "close()V") return vm.callVirtual(self.inner, "close", "()V", []);
  }
  if (self instanceof JBigInt) {
    const o = a[0] instanceof JBigInt ? a[0].v : 0n;
    switch (key) {
      case "or(Ljava/math/BigInteger;)Ljava/math/BigInteger;":
        return new JBigInt(self.v | o);
      case "and(Ljava/math/BigInteger;)Ljava/math/BigInteger;":
        return new JBigInt(self.v & o);
      case "xor(Ljava/math/BigInteger;)Ljava/math/BigInteger;":
        return new JBigInt(self.v ^ o);
      case "andNot(Ljava/math/BigInteger;)Ljava/math/BigInteger;":
        return new JBigInt(self.v & ~o);
      case "not()Ljava/math/BigInteger;":
        return new JBigInt(~self.v);
      case "setBit(I)Ljava/math/BigInteger;":
        return new JBigInt(self.v | (1n << BigInt(a[0] as number)));
      case "clearBit(I)Ljava/math/BigInteger;":
        return new JBigInt(self.v & ~(1n << BigInt(a[0] as number)));
      case "flipBit(I)Ljava/math/BigInteger;":
        return new JBigInt(self.v ^ (1n << BigInt(a[0] as number)));
      case "testBit(I)Z":
        return (self.v >> BigInt(a[0] as number)) & 1n ? 1 : 0;
      case "getLowestSetBit()I": {
        if (!self.v) return -1;
        let i = 0;
        while (!((self.v >> BigInt(i)) & 1n)) i++;
        return i;
      }
    }
  }
  if (self instanceof JCollector) {
    // A collector's parts (mods composing collectors by hand): a list box, collected at the end.
    switch (key) {
      case "supplier()Ljava/util/function/Supplier;":
        return new JNativeFn("java/util/function/Supplier", () => vm.newList([]));
      case "accumulator()Ljava/util/function/BiConsumer;":
        return new JNativeFn("java/util/function/BiConsumer", ([box, x]) => (vm.callVirtual(box, "add", "(Ljava/lang/Object;)Z", [x]), undefined));
      case "combiner()Ljava/util/function/BinaryOperator;":
        return new JNativeFn("java/util/function/BinaryOperator", ([x, y]) => (vm.callVirtual(x, "addAll", "(Ljava/util/Collection;)Z", [y]), x));
      case "finisher()Ljava/util/function/Function;":
        return new JNativeFn("java/util/function/Function", ([box]) => collect(self, itemsOf(box, vm), vm));
      case "characteristics()Ljava/util/Set;":
        return utilConstruct("java/util/HashSet", "()V", [], vm);
    }
  }
  if (self instanceof JZone) {
    switch (name) {
      case "getId":
      case "toString":
        return self.id;
      case "getTotalSeconds":
        return self.seconds;
      case "normalized":
        return self;
      case "equals":
        return a[0] instanceof JZone && a[0].id === self.id ? 1 : 0;
      case "hashCode":
        return self.seconds;
    }
  }
  if (self instanceof JPeriod) {
    switch (name) {
      case "getYears":
        return self.y;
      case "getMonths":
        return self.m;
      case "getDays":
        return self.d;
      case "toString":
        return self.toString();
      case "isZero":
        return !self.y && !self.m && !self.d ? 1 : 0;
      case "isNegative":
        return self.y < 0 || self.m < 0 || self.d < 0 ? 1 : 0;
      case "toTotalMonths":
        return BigInt(self.y * 12 + self.m);
      case "plusDays":
        return new JPeriod(self.y, self.m, self.d + Number(a[0]));
      case "equals":
        return a[0] instanceof JPeriod && a[0].toString() === self.toString() ? 1 : 0;
      case "hashCode":
        return self.y + (self.m << 8) + (self.d << 16);
    }
  }
  if (self instanceof JDateTime) {
    const d = self.d;
    const mk = (kind: JDateTime["kind"], x: Date) => new JDateTime(kind, x);
    switch (key) {
      case "toEpochDay()J":
        return BigInt(Math.floor(Date.UTC(d.getFullYear(), d.getMonth(), d.getDate()) / 86400000));
      case "toSecondOfDay()I":
        return d.getHours() * 3600 + d.getMinutes() * 60 + d.getSeconds();
      case "toLocalTime()Ljava/time/LocalTime;":
        return mk("java/time/LocalTime", new Date(1970, 0, 1, d.getHours(), d.getMinutes(), d.getSeconds(), d.getMilliseconds()));
      case "toLocalDateTime()Ljava/time/LocalDateTime;":
        return mk("java/time/LocalDateTime", new Date(d));
      case "toInstant()Ljava/time/Instant;":
        return new JInstant(BigInt(d.getTime()) * 1_000_000n);
      case "toEpochSecond()J":
        return BigInt(Math.floor(d.getTime() / 1000));
      case "getZone()Ljava/time/ZoneId;":
      case "getOffset()Ljava/time/ZoneOffset;":
        return ZONE_UTC;
      case "atStartOfDay()Ljava/time/LocalDateTime;":
        return mk("java/time/LocalDateTime", new Date(d.getFullYear(), d.getMonth(), d.getDate()));
      case "atZone(Ljava/time/ZoneId;)Ljava/time/ZonedDateTime;":
        return mk("java/time/ZonedDateTime", new Date(d));
      case "lengthOfMonth()I":
        return new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
      case "isLeapYear()Z": {
        const y = d.getFullYear();
        return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0 ? 1 : 0;
      }
    }
    const plus = /^(plus|minus)(Years|Months|Weeks|Days|Hours|Minutes|Seconds|Nanos)\(J\)/.exec(key);
    if (plus) {
      const n = Number(a[0]) * (plus[1] === "minus" ? -1 : 1);
      const x = new Date(d);
      switch (plus[2]) {
        case "Years": x.setFullYear(x.getFullYear() + n); break;
        case "Months": x.setMonth(x.getMonth() + n); break;
        case "Weeks": x.setDate(x.getDate() + 7 * n); break;
        case "Days": x.setDate(x.getDate() + n); break;
        case "Hours": x.setHours(x.getHours() + n); break;
        case "Minutes": x.setMinutes(x.getMinutes() + n); break;
        case "Seconds": x.setSeconds(x.getSeconds() + n); break;
        case "Nanos": x.setMilliseconds(x.getMilliseconds() + Math.trunc(n / 1e6)); break;
      }
      if (self.kind === "java/time/LocalTime") x.setFullYear(1970, 0, 1);
      return mk(self.kind, x);
    }
    const w = /^with(Year|Month|DayOfMonth|Hour|Minute|Second|Nano)\(I\)/.exec(key);
    if (w) {
      const x = new Date(d);
      const v = a[0] as number;
      switch (w[1]) {
        case "Year": x.setFullYear(v); break;
        case "Month": x.setMonth(v - 1); break;
        case "DayOfMonth": x.setDate(v); break;
        case "Hour": x.setHours(v); break;
        case "Minute": x.setMinutes(v); break;
        case "Second": x.setSeconds(v); break;
        case "Nano": x.setMilliseconds(Math.trunc(v / 1e6)); break;
      }
      return mk(self.kind, x);
    }
  }
  if (self instanceof JInstant) {
    if (key === "minusSeconds(J)Ljava/time/Instant;") return new JInstant(self.nanos - BigInt(a[0] as bigint) * 1_000_000_000n);
    if (key === "minusMillis(J)Ljava/time/Instant;") return new JInstant(self.nanos - BigInt(a[0] as bigint) * 1_000_000n);
    if (key === "atZone(Ljava/time/ZoneId;)Ljava/time/ZonedDateTime;") return new JDateTime("java/time/ZonedDateTime", inZone(Number(self.nanos / 1_000_000n), a[0]));
    if (key === "isSupported(Ljava/time/temporal/TemporalField;)Z" || key === "isSupported(Ljava/time/temporal/TemporalUnit;)Z") return 1;
  }
  if (self instanceof JFileTime && key === "toInstant()Ljava/time/Instant;") return new JInstant(BigInt(self.ms) * 1_000_000n);
  // Object.wait: one thread, nobody else can notify; Java allows a waiter to wake without a notify
  // ("spurious wakeup"), and callers wait in a loop on their condition. (Background threads: threads.ts.)
  if ((key === "wait()V" || key === "wait(J)V" || key === "wait(JI)V") && self !== null && self !== undefined) return undefined;
  if (key === "deleteOnExit()V") return undefined;
  if (key === "transferTo(Ljava/io/OutputStream;)J" && vm.isInstance?.(self, "java/io/InputStream")) {
    const b = vm.callVirtual(self, "readAllBytes", "()[B", []) as JArray;
    vm.callVirtual(a[0], "write", "([B)V", [b]);
    return BigInt((b.data as ArrayLike<number>).length);
  }
  if (key === "markSupported()Z" && vm.isInstance?.(self, "java/io/Reader")) return 0;
  if (vm.isInstance?.(self, "java/nio/file/SimpleFileVisitor")) {
    if (name === "visitFileFailed" && a[1] !== null && a[1] !== undefined) throw new JavaThrow(a[1] as never);
    if (["preVisitDirectory", "visitFile", "visitFileFailed", "postVisitDirectory"].includes(name)) {
      if (name === "postVisitDirectory" && a[1] !== null && a[1] !== undefined) throw new JavaThrow(a[1] as never);
      return "CONTINUE";
    }
  }
  if (vm.isInstance?.(self, "java/util/TimerTask")) {
    if (key === "cancel()Z") {
      const t = self as { cancelled?: boolean };
      const was = !t.cancelled;
      t.cancelled = true;
      return was ? 1 : 0;
    }
    if (key === "scheduledExecutionTime()J") return BigInt(Date.now());
  }
  if (self instanceof JDirStream) {
    switch (name) {
      case "iterator":
        if (self.closed) vm.throwJava("java/lang/IllegalStateException", "Directory stream is closed");
        return new JIterator([...self.items]);
      case "close":
        self.closed = true;
        return undefined;
      case "forEach":
        for (const x of self.items) lambda(vm, a[0], "accept", "(Ljava/lang/Object;)V", [x]);
        return undefined;
    }
  }
  if (self instanceof JFileAttrs) {
    switch (name) {
      case "isDirectory":
        return self.dir ? 1 : 0;
      case "isRegularFile":
        return self.dir ? 0 : 1;
      case "isSymbolicLink":
      case "isOther":
      case "isHidden":
      case "isReadOnly":
      case "isSystem":
      case "isArchive":
        return 0;
      case "size":
        return self.size;
      case "lastModifiedTime":
      case "lastAccessTime":
      case "creationTime":
        return new JFileTime(self.mtime);
      case "fileKey":
        return null;
    }
  }
  if (self instanceof JTimer) {
    const sched = (task: unknown, delay: number, period: number | null) => {
      if (self.cancelled) vm.throwJava("java/lang/IllegalStateException", "Timer already cancelled.");
      const runOnce = () => {
        if (self.cancelled || (task as { cancelled?: boolean }).cancelled) return false;
        return runLater(vm, "(java.util.Timer)", () => void lambda(vm, task, "run", "()V", []));
      };
      const h = setTimeout(function tick() {
        self.handles.delete(h);
        if (runOnce() && period !== null) {
          const n = setTimeout(tick, period);
          self.handles.add(n);
        }
      }, delay);
      self.handles.add(h);
    };
    switch (key) {
      case "schedule(Ljava/util/TimerTask;J)V":
        sched(a[0], Number(a[1]), null);
        return undefined;
      case "schedule(Ljava/util/TimerTask;JJ)V":
      case "scheduleAtFixedRate(Ljava/util/TimerTask;JJ)V":
        sched(a[0], Number(a[1]), Number(a[2]));
        return undefined;
      case "schedule(Ljava/util/TimerTask;Ljava/util/Date;)V":
        sched(a[0], 0, null);
        return undefined;
      case "cancel()V":
        self.cancelled = true;
        for (const h of self.handles) clearTimeout(h);
        self.handles.clear();
        return undefined;
      case "purge()I":
        return 0;
    }
  }
  if (self instanceof JMxBean) {
    const mem = (globalThis as { performance?: { memory?: { usedJSHeapSize: number; totalJSHeapSize: number; jsHeapSizeLimit: number } } }).performance?.memory;
    switch (key) {
      case "getHeapMemoryUsage()Ljava/lang/management/MemoryUsage;":
      case "getNonHeapMemoryUsage()Ljava/lang/management/MemoryUsage;":
        return new JMxBean("usage");
      case "getUsed()J":
        return BigInt(mem?.usedJSHeapSize ?? 0);
      case "getCommitted()J":
        return BigInt(mem?.totalJSHeapSize ?? 0);
      case "getMax()J":
        return BigInt(mem?.jsHeapSizeLimit ?? -1);
      case "getInit()J":
        return 0n;
      case "getAvailableProcessors()I":
        return (globalThis as { navigator?: { hardwareConcurrency?: number } }).navigator?.hardwareConcurrency ?? 1;
      case "getSystemLoadAverage()D":
        return -1;
      case "getName()Ljava/lang/String;":
        return self.kind === "os" ? "Browser" : "livemods";
      case "getArch()Ljava/lang/String;":
        return "wasm";
      case "getVersion()Ljava/lang/String;":
        return "25";
      case "getUptime()J":
        return BigInt(Math.floor((globalThis as { performance?: { now(): number } }).performance?.now() ?? 0));
      case "getStartTime()J":
        return BigInt(Date.now() - Math.floor((globalThis as { performance?: { now(): number } }).performance?.now() ?? 0));
      case "getInputArguments()Ljava/util/List;":
        return vm.newList([]);
      case "getVmName()Ljava/lang/String;":
        return "livemods interpreter";
      case "getVmVendor()Ljava/lang/String;":
        return "livemods";
      case "getVmVersion()Ljava/lang/String;":
        return "25";
      case "getThreadCount()I":
      case "getPeakThreadCount()I":
      case "getDaemonThreadCount()I":
        return 1;
      case "isThreadCpuTimeSupported()Z":
      case "isCurrentThreadCpuTimeSupported()Z":
        return 0;
      case "getCurrentThreadCpuTime()J":
      case "getCurrentThreadUserTime()J":
        return -1n;
      case "gc()V":
        return undefined;
    }
  }
  if (self instanceof JClassRef && key === "getProtectionDomain()Ljava/security/ProtectionDomain;") return new JProtectionDomain(null);
  if (self instanceof JProtectionDomain && key === "getCodeSource()Ljava/security/CodeSource;") return new JCodeSource(self.location);
  if (self instanceof JCodeSource && key === "getLocation()Ljava/net/URL;") return self.location === null ? null : new JUrl(self.location);
  if (self instanceof JClassRef) {
    if (key === "getDeclaredClasses()[Ljava/lang/Class;" || key === "getClasses()[Ljava/lang/Class;") return new JArray("[Ljava/lang/Class;", []);
    if (key === "getModule()Ljava/lang/Module;") return UNNAMED_MODULE;
  }
  if (self === UNNAMED_MODULE) {
    switch (key) {
      case "getName()Ljava/lang/String;":
        return null;
      case "isNamed()Z":
        return 0;
      case "isOpen(Ljava/lang/String;)Z":
      case "isExported(Ljava/lang/String;)Z":
      case "canRead(Ljava/lang/Module;)Z":
        return 1;
      case "addOpens(Ljava/lang/String;Ljava/lang/Module;)Ljava/lang/Module;":
      case "addExports(Ljava/lang/String;Ljava/lang/Module;)Ljava/lang/Module;":
      case "addReads(Ljava/lang/Module;)Ljava/lang/Module;":
        return UNNAMED_MODULE;
      case "getClassLoader()Ljava/lang/ClassLoader;":
        return null;
      case "toString()Ljava/lang/String;":
        return "unnamed module";
    }
  }
  if (self instanceof JTypedBuffer) return typedBufferMethod(self, name, desc, a, vm);
  if (self instanceof JPattern) {
    if (key === "splitAsStream(Ljava/lang/CharSequence;)Ljava/util/stream/Stream;") {
      const parts = vm.callVirtual(self, "split", "(Ljava/lang/CharSequence;)[Ljava/lang/String;", [a[0]]) as JArray;
      return new JStream([...(parts.data as unknown[])]);
    }
    if (key === "asMatchPredicate()Ljava/util/function/Predicate;") {
      const whole = new RegExp(`^(?:${self.re.source})$`, self.re.flags.replace("g", ""));
      return new JNativeFn("java/util/function/Predicate", ([x]) => (whole.test(vm.str(x)) ? 1 : 0));
    }
  }
  if (self instanceof JMatcher && (name === "appendReplacement" || name === "appendTail") && a[0] instanceof JStringBuilder) {
    const m = self as JMatcher & { appendPos?: number };
    const sb = a[0];
    const at = m.appendPos ?? 0;
    if (name === "appendTail") {
      sb.s += m.s.slice(at);
      return sb;
    }
    if (!m.m) vm.throwJava("java/lang/IllegalStateException", "No match available");
    const r = vm.str(a[1]);
    let out = "";
    for (let i = 0; i < r.length; i++) {
      const c = r[i];
      if (c === "\\" && i + 1 < r.length) out += r[++i];
      else if (c === "$" && /[0-9]/.test(r[i + 1] ?? "")) out += m.m![Number(r[++i])] ?? "";
      else if (c === "$" && r[i + 1] === "{") {
        const end = r.indexOf("}", i);
        out += m.m!.groups?.[r.slice(i + 2, end)] ?? "";
        i = end;
      } else out += c;
    }
    sb.s += m.s.slice(at, m.m!.index) + out;
    m.appendPos = m.m!.index + m.m![0].length;
    return self;
  }
  if (self instanceof JMap && (name === "keys" || name === "elements") && desc === "()Ljava/util/Enumeration;") {
    return new JIterator(mapEntries(self, vm).map((e) => (name === "keys" ? e[0] : e[1])));
  }
  if (self instanceof JLocale && key === "getDisplayLanguage(Ljava/util/Locale;)Ljava/lang/String;" || self instanceof JLocale && key === "getDisplayLanguage()Ljava/lang/String;") {
    const lang = (self as JLocale).tag.split(/[_-]/)[0];
    try {
      return new Intl.DisplayNames(["en"], { type: "language" }).of(lang) ?? lang;
    } catch {
      return lang;
    }
  }
  if (self instanceof JBitSet && (key === "previousClearBit(I)I" || key === "previousSetBit(I)I")) {
    const set = name === "previousSetBit";
    for (let i = a[0] as number; i >= 0; i--) if ((((self.w[i >>> 5] ?? 0) >>> (i & 31)) & 1) === (set ? 1 : 0)) return i;
    return -1;
  }
  if (self instanceof JMap) {
    if (/^forEach(Value|Key)\(JLjava\/util\/function\/Consumer;\)V$/.test(key)) {
      for (const [k, v] of mapEntries(self, vm)) lambda(vm, a[1], "accept", "(Ljava/lang/Object;)V", [name === "forEachKey" ? k : v]);
      return undefined;
    }
    if (key === "forEach(JLjava/util/function/BiConsumer;)V") {
      for (const [k, v] of mapEntries(self, vm)) lambda(vm, a[1], "accept", "(Ljava/lang/Object;Ljava/lang/Object;)V", [k, v]);
      return undefined;
    }
    if (key === "mappingCount()J") return BigInt(self.m.size);
  }
  if (self instanceof JStream && name === "flatMapToInt" || self instanceof JStream && name === "flatMapToLong" || self instanceof JStream && name === "flatMapToDouble") {
    const out: unknown[] = [];
    for (const x of (self as JStream).items) for (const y of itemsOf(lambda(vm, a[0], "apply", "(Ljava/lang/Object;)Ljava/lang/Object;", [x]), vm)) out.push(y);
    return new JStream(out, name === "flatMapToInt" ? "I" : name === "flatMapToLong" ? "J" : "D");
  }
  if (self instanceof JFuture) {
    switch (key) {
      case "obtrudeValue(Ljava/lang/Object;)V":
        self.value = a[0];
        self.error = null;
        return undefined;
      case "obtrudeException(Ljava/lang/Throwable;)V":
        self.error = a[0];
        return undefined;
      case "getNumberOfDependents()I":
        return 0;
      case "orTimeout(JLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/CompletableFuture;":
      case "completeOnTimeout(Ljava/lang/Object;JLjava/util/concurrent/TimeUnit;)Ljava/util/concurrent/CompletableFuture;":
        return self;
      case "exceptionallyAsync(Ljava/util/function/Function;)Ljava/util/concurrent/CompletableFuture;":
      case "exceptionallyAsync(Ljava/util/function/Function;Ljava/util/concurrent/Executor;)Ljava/util/concurrent/CompletableFuture;":
        return vm.callVirtual(self, "exceptionally", "(Ljava/util/function/Function;)Ljava/util/concurrent/CompletableFuture;", [a[0]]);
    }
  }
  if (self instanceof JPath) {
    const segs = self.p.split("/").filter(Boolean);
    if (key === "subpath(II)Ljava/nio/file/Path;") {
      const [b, e] = a as number[];
      if (b < 0 || e > segs.length || b >= e) vm.throwJava("java/lang/IllegalArgumentException", null);
      return new JPath(`/${segs.slice(b, e).join("/")}`, true);
    }
    if (key === "resolveSibling(Ljava/lang/String;)Ljava/nio/file/Path;" || key === "resolveSibling(Ljava/nio/file/Path;)Ljava/nio/file/Path;") {
      const parent = vm.callVirtual(self, "getParent", "()Ljava/nio/file/Path;", []);
      return parent === null ? (typeof a[0] === "string" ? vm.callVirtual(self, "resolve", "(Ljava/lang/String;)Ljava/nio/file/Path;", [a[0]]) : a[0]) : vm.callVirtual(parent, "resolve", desc.includes("String") ? "(Ljava/lang/String;)Ljava/nio/file/Path;" : "(Ljava/nio/file/Path;)Ljava/nio/file/Path;", [a[0]]);
    }
    if (key === "toRealPath([Ljava/nio/file/LinkOption;)Ljava/nio/file/Path;") return vm.callVirtual(self, "toAbsolutePath", "()Ljava/nio/file/Path;", []);
  }
  if (self instanceof JByteBuffer) {
    switch (key) {
      case "duplicate()Ljava/nio/ByteBuffer;":
      case "asReadOnlyBuffer()Ljava/nio/ByteBuffer;": {
        const d = Object.assign(new JByteBuffer(self.arr), { pos: self.pos, limit: self.limit, mark: self.mark, little: self.little });
        if (name === "asReadOnlyBuffer") (d as JByteBuffer & { readOnly?: boolean }).readOnly = true;
        return d;
      }
      case "isReadOnly()Z":
        return (self as JByteBuffer & { readOnly?: boolean }).readOnly ? 1 : 0;
      case "asIntBuffer()Ljava/nio/IntBuffer;":
      case "asShortBuffer()Ljava/nio/ShortBuffer;":
      case "asLongBuffer()Ljava/nio/LongBuffer;":
      case "asFloatBuffer()Ljava/nio/FloatBuffer;":
      case "asDoubleBuffer()Ljava/nio/DoubleBuffer;":
      case "asCharBuffer()Ljava/nio/CharBuffer;": {
        const k = name.slice(2, name.indexOf("Buffer")) as TypedKind;
        const n = Math.floor((self.limit - self.pos) / KIND_SIZE[k]);
        return new JTypedBuffer(k, self, self.pos, n);
      }
    }
  }
  if (typeof self === "string") {
    const r = moreStringVirtual(self, name, desc, a, vm);
    if (r !== NOT_MORE) return r;
  }
  if (name === "spliterator" && desc === "()Ljava/util/Spliterator;") {
    const items = itemsOf(self, vm);
    const set = vm.isInstance?.(self, "java/util/Set") ?? false;
    const list = vm.isInstance?.(self, "java/util/List") ?? false;
    return new JSpliterator(items, (list ? ORDERED : 0) | (set ? DISTINCT : 0) | SIZED | SUBSIZED);
  }
  if ((name === "notify" || name === "notifyAll" || name === "finalize") && desc === "()V") return undefined;
  // Consumer/BiConsumer.andThen on any implementation (a mod class or a game object): both, in order.
  const cons = /^\(Ljava\/util\/function\/(Bi)?Consumer;\)Ljava\/util\/function\/(Bi)?Consumer;$/.exec(desc);
  if (name === "andThen" && cons) {
    const iface = `java/util/function/${cons[1] ?? ""}Consumer`;
    const sam = cons[1] ? "(Ljava/lang/Object;Ljava/lang/Object;)V" : "(Ljava/lang/Object;)V";
    return new JNativeFn(iface, (xs) => {
      vm.callVirtual(self, "accept", sam, xs);
      vm.callVirtual(_args[0], "accept", sam, xs);
      return undefined;
    });
  }
  // wait() is left to the thread emulation (runtime/threads.ts stops a background thread's wait loop there).
  return NOT_MORE;
}

export function moreInvokeVirtual(self: unknown, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (self instanceof JSpliterator) {
    switch (name) {
      case "tryAdvance":
        if (self.i >= self.items.length) return 0;
        lambda(vm, a[0], "accept", "(Ljava/lang/Object;)V", [self.items[self.i++]]);
        return 1;
      case "forEachRemaining":
        while (self.i < self.items.length) lambda(vm, a[0], "accept", "(Ljava/lang/Object;)V", [self.items[self.i++]]);
        return undefined;
      case "estimateSize":
      case "getExactSizeIfKnown":
        return BigInt(self.items.length - self.i);
      case "characteristics":
        return self.characteristics;
      case "hasCharacteristics":
        return (self.characteristics & (a[0] as number)) === (a[0] as number) ? 1 : 0;
      case "trySplit":
        return null;
      case "getComparator":
        vm.throwJava("java/lang/IllegalStateException", null);
    }
  }
  if (self instanceof JStringJoiner) {
    switch (name) {
      case "add":
        self.parts.push(a[0] === null || a[0] === undefined ? "null" : vm.str(a[0]));
        return self;
      case "setEmptyValue":
        self.empty = vm.str(a[0]);
        return self;
      case "merge":
        if (a[0] instanceof JStringJoiner && a[0].parts.length) self.parts.push(a[0].parts.join(a[0].delim));
        return self;
      case "length":
        return self.text().length;
      case "toString":
        return self.text();
    }
  }
  if (self instanceof JRuntimeVersion) {
    switch (name) {
      case "feature":
      case "major":
        return 25;
      case "interim":
      case "minor":
      case "update":
      case "security":
      case "patch":
        return 0;
      case "toString":
        return "25";
      case "version":
        return vm.newList([box("I", 25)]);
    }
  }
  if (self instanceof JCleaner && name === "register") return new JCleanable(a[1]);
  if (self instanceof JCleanable && name === "clean") {
    if (!self.done) {
      self.done = true;
      lambda(vm, self.action, "run", "()V", []);
    }
    return undefined;
  }
  if (self instanceof JSysLogger) {
    if (name === "getName") return self.name;
    if (name === "isLoggable") return 1;
    if (name === "log") {
      console.log(`[${self.name}] ${a.slice(1).map((x) => (typeof x === "string" ? x : "")).join(" ")}`);
      return undefined;
    }
  }
  if (self instanceof JManifest) {
    switch (name) {
      case "getMainAttributes":
        return self.main;
      case "getAttributes":
        return self.entries.get(vm.str(a[0])) ?? null;
      case "getEntries": {
        const m = utilConstruct("java/util/HashMap", "()V", [], vm);
        for (const [k, v] of self.entries) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, v]);
        return m;
      }
      case "read": {
        const b = vm.callVirtual(a[0], "readAllBytes", "()[B", []) as JArray;
        parseManifest(new TextDecoder().decode(Uint8Array.from(b.data as ArrayLike<number>, (x) => x & 0xff)), self);
        return undefined;
      }
      case "clear":
        self.main = new JAttributes();
        self.entries.clear();
        return undefined;
    }
  }
  if (self instanceof JAttributes) {
    switch (name) {
      case "getValue":
        return self.get(attrKey(a[0], vm));
      case "get":
        return self.get(attrKey(a[0], vm));
      case "putValue":
      case "put":
        return self.put(attrKey(a[0], vm), vm.str(a[1]));
      case "containsKey":
        return self.m.has(attrKey(a[0], vm).toLowerCase()) ? 1 : 0;
      case "size":
        return self.m.size;
      case "isEmpty":
        return self.m.size ? 0 : 1;
      case "keySet":
        return utilConstruct("java/util/LinkedHashSet", "(Ljava/util/Collection;)V", [vm.newList([...self.m.values()].map(([k]) => ATTR_NAME_OBJS.get(k) ?? new JAttrName(k)))], vm);
    }
  }
  if (self instanceof JAttrName) {
    if (name === "toString") return self.name;
    if (name === "hashCode") return [...self.name.toLowerCase()].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 0);
    if (name === "equals") return a[0] instanceof JAttrName && a[0].name.toLowerCase() === self.name.toLowerCase() ? 1 : 0;
  }
  if (self instanceof JStampedLock) {
    const next = () => (self.stamp += 128n);
    switch (name) {
      case "writeLock":
      case "tryWriteLock":
      case "writeLockInterruptibly":
        self.writing = true;
        return next();
      case "readLock":
      case "tryReadLock":
      case "readLockInterruptibly":
        return next();
      case "tryOptimisticRead":
        return self.writing ? 0n : self.stamp;
      case "validate":
        return (a[0] as bigint) !== 0n && (a[0] as bigint) === self.stamp ? 1 : 0;
      case "unlockWrite":
      case "unlock":
        self.writing = false;
        if (name === "unlockWrite") next();
        return undefined;
      case "unlockRead":
      case "tryUnlockRead":
      case "tryUnlockWrite":
        if (name === "tryUnlockWrite") self.writing = false;
        return name.startsWith("try") ? 1 : undefined;
      case "tryConvertToWriteLock":
        self.writing = true;
        return next();
      case "tryConvertToReadLock":
      case "tryConvertToOptimisticRead":
        self.writing = false;
        return self.stamp;
      case "isWriteLocked":
        return self.writing ? 1 : 0;
      case "isReadLocked":
        return 0;
    }
  }
  if (self instanceof JRefQueue) {
    // Nothing is collected while the game watches: the queue stays empty.
    if (name === "poll" || name === "remove") return null;
  }
  if (self instanceof JParsePosition) {
    switch (name) {
      case "getIndex":
        return self.index;
      case "setIndex":
        self.index = a[0] as number;
        return undefined;
      case "getErrorIndex":
        return self.error;
      case "setErrorIndex":
        self.error = a[0] as number;
        return undefined;
      case "toString":
        return `java.text.ParsePosition[index=${self.index},errorIndex=${self.error}]`;
    }
  }
  if (self instanceof JDataOut) {
    const w = (b: number) => writeByte(self, b, vm);
    const be = (v: bigint, n: number) => {
      for (let i = n - 1; i >= 0; i--) w(Number((v >> BigInt(i * 8)) & 0xffn));
    };
    switch (`${name}${desc}`) {
      case "write(I)V":
      case "writeByte(I)V":
        return void w(a[0] as number);
      case "writeBoolean(Z)V":
        return void w(a[0] ? 1 : 0);
      case "writeShort(I)V":
      case "writeChar(I)V":
        return void be(BigInt(a[0] as number), 2);
      case "writeInt(I)V":
        return void be(BigInt(a[0] as number), 4);
      case "writeLong(J)V":
        return void be(a[0] as bigint, 8);
      case "writeFloat(F)V": {
        const d = new DataView(new ArrayBuffer(4));
        d.setFloat32(0, a[0] as number);
        return void be(BigInt(d.getInt32(0)), 4);
      }
      case "writeDouble(D)V": {
        const d = new DataView(new ArrayBuffer(8));
        d.setFloat64(0, a[0] as number);
        return void be(d.getBigInt64(0), 8);
      }
      case "write([B)V":
      case "write([BII)V": {
        const data = (a[0] as JArray).data as ArrayLike<number>;
        const off = desc === "([B)V" ? 0 : (a[1] as number), len = desc === "([B)V" ? data.length : (a[2] as number);
        for (let i = 0; i < len; i++) w(data[off + i]);
        return undefined;
      }
      case "writeBytes(Ljava/lang/String;)V":
        for (const ch of vm.str(a[0])) w(ch.charCodeAt(0));
        return undefined;
      case "writeChars(Ljava/lang/String;)V":
        for (const ch of vm.str(a[0])) be(BigInt(ch.charCodeAt(0)), 2);
        return undefined;
      case "writeUTF(Ljava/lang/String;)V": {
        const bytes = utf8Modified(vm.str(a[0]));
        if (bytes.length > 65535) vm.throwJava("java/io/UTFDataFormatException", "encoded string too long");
        be(BigInt(bytes.length), 2);
        for (const b of bytes) w(b);
        return undefined;
      }
      case "size()I":
        return self.written;
      case "flush()V":
        return void vm.callVirtual(self.out, "flush", "()V", []);
      case "close()V":
        return void vm.callVirtual(self.out, "close", "()V", []);
    }
  }
  if (self instanceof JDataIn) {
    const r = () => readByte(self, vm);
    const be = (n: number) => {
      let v = 0n;
      for (let i = 0; i < n; i++) v = (v << 8n) | BigInt(r());
      return v;
    };
    switch (`${name}${desc}`) {
      case "read()I":
        return vm.callVirtual(self.inp, "read", "()I", []);
      case "readByte()B":
        return (r() << 24) >> 24;
      case "readUnsignedByte()I":
        return r();
      case "readBoolean()Z":
        return r() !== 0 ? 1 : 0;
      case "readShort()S":
        return Number(BigInt.asIntN(16, be(2)));
      case "readUnsignedShort()I":
      case "readChar()C":
        return Number(be(2));
      case "readInt()I":
        return Number(BigInt.asIntN(32, be(4)));
      case "readLong()J":
        return BigInt.asIntN(64, be(8));
      case "readFloat()F": {
        const d = new DataView(new ArrayBuffer(4));
        d.setInt32(0, Number(BigInt.asIntN(32, be(4))));
        return d.getFloat32(0);
      }
      case "readDouble()D": {
        const d = new DataView(new ArrayBuffer(8));
        d.setBigInt64(0, BigInt.asIntN(64, be(8)));
        return d.getFloat64(0);
      }
      case "readNBytes(I)[B": {
        const n = a[0] as number;
        const out: number[] = [];
        while (out.length < n) {
          const b = vm.callVirtual(self.inp, "read", "()I", []) as number;
          if (b < 0) break;
          out.push(b);
        }
        return new JArray("[B", Int8Array.from(out, (x) => (x << 24) >> 24));
      }
      case "readFully([B)V":
      case "readFully([BII)V": {
        const data = (a[0] as JArray).data as { [i: number]: number; length: number };
        const off = desc === "([B)V" ? 0 : (a[1] as number), len = desc === "([B)V" ? data.length : (a[2] as number);
        for (let i = 0; i < len; i++) data[off + i] = (r() << 24) >> 24;
        return undefined;
      }
      case "readUTF()Ljava/lang/String;": {
        const n = Number(be(2));
        let s = "";
        for (let i = 0; i < n; ) {
          const b = r();
          i++;
          if (b < 0x80) s += String.fromCharCode(b);
          else if ((b & 0xe0) === 0xc0) {
            s += String.fromCharCode(((b & 0x1f) << 6) | (r() & 0x3f));
            i++;
          } else {
            const b2 = r(), b3 = r();
            i += 2;
            s += String.fromCharCode(((b & 0x0f) << 12) | ((b2 & 0x3f) << 6) | (b3 & 0x3f));
          }
        }
        return s;
      }
      case "skipBytes(I)I": {
        let n = 0;
        while (n < (a[0] as number) && (vm.callVirtual(self.inp, "read", "()I", []) as number) >= 0) n++;
        return n;
      }
      case "available()I":
        return vm.callVirtual(self.inp, "available", "()I", []);
      case "close()V":
        return void vm.callVirtual(self.inp, "close", "()V", []);
    }
  }
  if (isMoreObject(self)) {
    if (name === "hashCode" && desc === "()I") return vm.identityHash(self as object);
    if (name === "equals" && desc === "(Ljava/lang/Object;)Z") return a[0] === self ? 1 : 0;
    if (name === "toString" && desc === "()Ljava/lang/String;") return `${moreClassName(self)!.replace(/\//g, ".")}@${vm.identityHash(self as object).toString(16)}`;
    if (name === "getClass") return new JClassRef(moreClassName(self)!);
  }
  // Classes answered in moreAnyVirtual (zones, periods, statistics...).
  return moreAnyVirtual(self, name, desc, vm, a);
}
