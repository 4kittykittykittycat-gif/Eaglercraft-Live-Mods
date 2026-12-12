/**
 * More of the Java library, for the calls the fix map (tools/real/fix-map.py, run 48946330725) lists for
 * the most mods: spliterators and StreamSupport, StringJoiner, StampedLock, ReferenceQueue,
 * AccessController, ParsePosition, Data{Input,Output}Stream, System.getProperties, Object.notify,
 * Arrays.fill for every array type, and a few Math / Long / Float bit helpers.
 *
 * Clean-room: from the Java SE API documentation (names, descriptors, documented behaviour). One thread:
 * locks are always free, notify does nothing (park and wait: runtime/threads.ts).
 */
import { JArray, JClassRef } from "./values.ts";
import type { VM } from "./classlib.ts";
import { JNativeFn, JStream, utilConstruct } from "./jutil.ts";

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

const CLASS = new Map<Function, string[]>([
  [JSpliterator, ["java/util/Spliterator"]],
  [JStringJoiner, ["java/util/StringJoiner"]],
  [JStampedLock, ["java/util/concurrent/locks/StampedLock", "java/io/Serializable"]],
  [JRefQueue, ["java/lang/ref/ReferenceQueue"]],
  [JParsePosition, ["java/text/ParsePosition"]],
  [JDataOut, ["java/io/DataOutputStream", "java/io/FilterOutputStream", "java/io/OutputStream", "java/io/DataOutput", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable"]],
  [JDataIn, ["java/io/DataInputStream", "java/io/FilterInputStream", "java/io/InputStream", "java/io/DataInput", "java/io/Closeable", "java/lang/AutoCloseable"]],
]);

export const isMoreObject = (v: unknown): boolean => v !== null && typeof v === "object" && CLASS.has((v as object).constructor);
export function moreInstanceOf(v: unknown, cls: string): boolean | undefined {
  const list = v !== null && typeof v === "object" ? CLASS.get((v as object).constructor) : undefined;
  return list ? list.includes(cls) || cls === "java/lang/Object" : undefined;
}
export function moreClassName(v: unknown): string | null {
  const list = v !== null && typeof v === "object" ? CLASS.get((v as object).constructor) : undefined;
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
  const key = `${owner}.${name}${desc}`;
  switch (key) {
    case "java/util/stream/StreamSupport.stream(Ljava/util/Spliterator;Z)Ljava/util/stream/Stream;": {
      const sp = a[0];
      const rest: unknown[] = [];
      if (sp instanceof JSpliterator) while (sp.i < sp.items.length) rest.push(sp.items[sp.i++]);
      else vm.callVirtual(sp, "forEachRemaining", "(Ljava/util/function/Consumer;)V", [new JNativeFn("java/util/function/Consumer", ([x]) => void rest.push(x))]);
      return new JStream(rest, null);
    }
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
  }
  return NOT_MORE;
}

// ---------------------------------------------------------------------------------------------
// Virtual methods

/** Any object: spliterator() (Collection / Iterable default), and Object's monitor methods. */
export function moreAnyVirtual(self: unknown, name: string, desc: string, vm: VM, _args: unknown[] = []): unknown {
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
  return NOT_MORE;
}
