/**
 * Mod classes extending java.util.AbstractCollection / AbstractList / AbstractSet / AbstractMap:
 * the JDK's skeleton implementations, built on the methods the mod class provides (get/size,
 * iterator/size, entrySet), as the JDK does. Methods the mod overrides are never reached here.
 */
import { JArray, JObject, type RClass } from "./values.ts";
import { JIterator, JList, javaEquals, javaHash, type VM } from "./classlib.ts";
import { JStream } from "./jutil.ts";

export const NOT_ABSTRACT = Symbol("not abstract");

const ABSTRACTS = [
  "java/util/AbstractList", "java/util/AbstractSequentialList", "java/util/AbstractSet", "java/util/AbstractCollection", "java/util/AbstractMap", "java/util/AbstractQueue",
  // java.io's abstract streams: their other methods built on the one the mod class writes, as the JDK's
  // (CristelLib's OutputStream, Iceberg's Writer, TerraBlender's Reader, run 49134420851).
  "java/io/OutputStream", "java/io/InputStream", "java/io/Writer", "java/io/Reader",
];
const IO = new Set(["java/io/OutputStream", "java/io/InputStream", "java/io/Writer", "java/io/Reader"]);

/** java.io.OutputStream / InputStream / Writer / Reader, on the mod's write(int) / read() / write(char[],int,int) / read(char[],int,int). */
function ioMethod(o: JObject, base: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const key = name + desc;
  const arr = (x: unknown) => x as JArray;
  switch (base) {
    case "java/io/OutputStream":
      switch (key) {
        case "write([B)V":
          return void call(vm, o, "write", "([BII)V", [a[0], 0, arr(a[0]).length]);
        case "write([BII)V": {
          const d = arr(a[0]).data as Int8Array, off = a[1] as number, len = a[2] as number;
          if (off < 0 || len < 0 || off + len > d.length) vm.throwJava("java/lang/IndexOutOfBoundsException", null);
          for (let i = 0; i < len; i++) call(vm, o, "write", "(I)V", [d[off + i]]);
          return undefined;
        }
        case "flush()V":
        case "close()V":
          return undefined;
      }
      return NOT_ABSTRACT;
    case "java/io/InputStream":
      switch (key) {
        case "read([B)I":
          return call(vm, o, "read", "([BII)I", [a[0], 0, arr(a[0]).length]);
        case "read([BII)I": {
          const d = arr(a[0]).data as Int8Array, off = a[1] as number, len = a[2] as number;
          if (off < 0 || len < 0 || off + len > d.length) vm.throwJava("java/lang/IndexOutOfBoundsException", null);
          if (len === 0) return 0;
          let n = 0;
          for (; n < len; n++) {
            const c = call(vm, o, "read", "()I") as number;
            if (c < 0) return n === 0 ? -1 : n;
            d[off + n] = (c << 24) >> 24;
          }
          return n;
        }
        case "readAllBytes()[B": {
          const out: number[] = [];
          for (let c = call(vm, o, "read", "()I") as number; c >= 0; c = call(vm, o, "read", "()I") as number) out.push((c << 24) >> 24);
          return new JArray("[B", Int8Array.from(out));
        }
        case "skip(J)J": {
          let n = 0n;
          while (n < (a[0] as bigint) && (call(vm, o, "read", "()I") as number) >= 0) n++;
          return n;
        }
        case "available()I":
          return 0;
        case "close()V":
        case "mark(I)V":
          return undefined;
        case "markSupported()Z":
          return 0;
        case "transferTo(Ljava/io/OutputStream;)J": {
          let n = 0n;
          for (let c = call(vm, o, "read", "()I") as number; c >= 0; c = call(vm, o, "read", "()I") as number, n++) vm.callVirtual(a[0], "write", "(I)V", [c]);
          return n;
        }
      }
      return NOT_ABSTRACT;
    case "java/io/Writer": {
      const put = (s: string) => {
        const c = new JArray("[C", new Uint16Array(s.length));
        for (let i = 0; i < s.length; i++) (c.data as Uint16Array)[i] = s.charCodeAt(i);
        call(vm, o, "write", "([CII)V", [c, 0, s.length]);
      };
      switch (key) {
        case "write(I)V":
          return void put(String.fromCharCode((a[0] as number) & 0xffff));
        case "write([C)V":
          return void call(vm, o, "write", "([CII)V", [a[0], 0, arr(a[0]).length]);
        case "write(Ljava/lang/String;)V":
          return void put(vm.str(a[0]));
        case "write(Ljava/lang/String;II)V":
          return void put(vm.str(a[0]).substr(a[1] as number, a[2] as number));
        case "append(C)Ljava/io/Writer;":
          put(String.fromCharCode(a[0] as number));
          return o;
        case "append(Ljava/lang/CharSequence;)Ljava/io/Writer;":
          put(a[0] === null ? "null" : vm.str(a[0]));
          return o;
        case "append(Ljava/lang/CharSequence;II)Ljava/io/Writer;":
          put((a[0] === null ? "null" : vm.str(a[0])).slice(a[1] as number, a[2] as number));
          return o;
      }
      return NOT_ABSTRACT;
    }
    case "java/io/Reader":
      switch (key) {
        case "read()I": {
          const c = new JArray("[C", new Uint16Array(1));
          const n = call(vm, o, "read", "([CII)I", [c, 0, 1]) as number;
          return n <= 0 ? -1 : (c.data as Uint16Array)[0];
        }
        case "read([C)I":
          return call(vm, o, "read", "([CII)I", [a[0], 0, arr(a[0]).length]);
        case "skip(J)J": {
          let n = 0n;
          const c = new JArray("[C", new Uint16Array(1));
          while (n < (a[0] as bigint) && (call(vm, o, "read", "([CII)I", [c, 0, 1]) as number) > 0) n++;
          return n;
        }
        case "ready()Z":
        case "markSupported()Z":
          return 0;
        case "transferTo(Ljava/io/Writer;)J": {
          let n = 0n;
          const c = new JArray("[C", new Uint16Array(1024));
          for (let k = call(vm, o, "read", "([CII)I", [c, 0, 1024]) as number; k > 0; k = call(vm, o, "read", "([CII)I", [c, 0, 1024]) as number) {
            vm.callVirtual(a[0], "write", "([CII)V", [c, 0, k]);
            n += BigInt(k);
          }
          return n;
        }
      }
      return NOT_ABSTRACT;
  }
  return NOT_ABSTRACT;
}
export const isAbstractBase = (owner: string): boolean => ABSTRACTS.includes(owner);

/** Which skeleton a mod class builds on (its nearest JDK abstract superclass), or null. */
export function abstractBase(o: JObject, vm: VM): string | null {
  for (let r: RClass | null = o.cls, i = 0; r && i < 32; i++) {
    if (!r.cf) return ABSTRACTS.includes(r.name) ? r.name : null;
    r = r.superName ? vm.builtinClass(r.superName) : null;
  }
  return null;
}

const call = (vm: VM, o: unknown, name: string, desc: string, args: unknown[] = []) => vm.callVirtual(o, name, desc, args);

/** The elements, through the mod's own methods. */
function elements(o: JObject, base: string, vm: VM): unknown[] {
  const out: unknown[] = [];
  if (base === "java/util/AbstractList") {
    const n = call(vm, o, "size", "()I") as number;
    for (let i = 0; i < n; i++) out.push(call(vm, o, "get", "(I)Ljava/lang/Object;", [i]));
    return out;
  }
  const it = call(vm, o, "iterator", "()Ljava/util/Iterator;");
  while (call(vm, it, "hasNext", "()Z")) {
    out.push(call(vm, it, "next", "()Ljava/lang/Object;"));
    if (out.length > 1 << 20) break;
  }
  return out;
}

/** Any collection's elements (class-library list, array, or an object with an iterator). */
function itemsOf(v: unknown, vm: VM): unknown[] {
  if (v instanceof JList) return v.items;
  if (v instanceof JArray) return [...(v.data as unknown[])];
  if (v instanceof JObject) {
    const b = abstractBase(v, vm);
    if (b && b !== "java/util/AbstractMap") return elements(v, b, vm);
  }
  const out: unknown[] = [];
  const it = call(vm, v, "iterator", "()Ljava/util/Iterator;");
  while (call(vm, it, "hasNext", "()Z")) out.push(call(vm, it, "next", "()Ljava/lang/Object;"));
  return out;
}

const uoe = (vm: VM): never => vm.throwJava("java/lang/UnsupportedOperationException", null);

export function abstractMethod(o: JObject, base: string, name: string, desc: string, a: unknown[], vm: VM): unknown {
  if (IO.has(base)) return ioMethod(o, base, name, desc, a, vm);
  if (base === "java/util/AbstractMap") return mapMethod(o, name, desc, a, vm);
  const xs = () => elements(o, base, vm);
  switch (name) {
    case "iterator":
    case "listIterator":
      return new JIterator(xs());
    case "size":
      return xs().length;
    case "isEmpty":
      return (call(vm, o, "size", "()I") as number) === 0 ? 1 : 0;
    case "contains":
      return xs().some((x) => javaEquals(x, a[0], vm)) ? 1 : 0;
    case "containsAll": {
      const mine = xs();
      return itemsOf(a[0], vm).every((y) => mine.some((x) => javaEquals(x, y, vm))) ? 1 : 0;
    }
    case "indexOf":
      return xs().findIndex((x) => javaEquals(x, a[0], vm));
    case "lastIndexOf": {
      const l = xs();
      for (let i = l.length - 1; i >= 0; i--) if (javaEquals(l[i], a[0], vm)) return i;
      return -1;
    }
    case "toArray":
      if (desc === "()[Ljava/lang/Object;") return new JArray("[Ljava/lang/Object;", xs());
      if (a[0] instanceof JArray) return new JArray(a[0].type, xs());
      return new JArray("[Ljava/lang/Object;", xs());
    case "stream":
    case "parallelStream":
      return new JStream(xs());
    case "forEach":
      for (const x of xs()) vm.callLambda(a[0], [x]);
      return undefined;
    case "add":
      if (base === "java/util/AbstractList" && desc === "(Ljava/lang/Object;)Z") {
        call(vm, o, "add", "(ILjava/lang/Object;)V", [call(vm, o, "size", "()I"), a[0]]);
        return 1;
      }
      return uoe(vm);
    case "addAll": {
      const items = itemsOf(a[a.length - 1], vm);
      for (const x of items) call(vm, o, "add", "(Ljava/lang/Object;)Z", [x]);
      return items.length ? 1 : 0;
    }
    case "set":
      return uoe(vm);
    case "remove":
    case "clear":
    case "removeAll":
    case "retainAll":
    case "removeIf": {
      // As the JDK: built on the mod's own remove(int) (AbstractList) or its iterator's remove()
      // (AbstractCollection/AbstractSet); either throws UnsupportedOperationException if the mod has none.
      if (name === "remove" && base === "java/util/AbstractList" && desc === "(I)Ljava/lang/Object;") return uoe(vm);
      const drop = (x: unknown): boolean => {
        switch (name) {
          case "remove":
            return javaEquals(x, a[0], vm);
          case "clear":
            return true;
          case "removeAll":
            return itemsOf(a[0], vm).some((y) => javaEquals(x, y, vm));
          case "retainAll":
            return !itemsOf(a[0], vm).some((y) => javaEquals(x, y, vm));
          default:
            return vm.callLambda(a[0], [x]) === 1;
        }
      };
      let changed = false;
      if (base === "java/util/AbstractList") {
        const l = xs();
        if (name === "remove") {
          // The first match.
          const i = l.findIndex(drop);
          if (i < 0) return 0;
          call(vm, o, "remove", "(I)Ljava/lang/Object;", [i]);
          return 1;
        }
        // Back to front, so the indexes still to visit don't move.
        for (let i = l.length - 1; i >= 0; i--) {
          if (!drop(l[i])) continue;
          call(vm, o, "remove", "(I)Ljava/lang/Object;", [i]);
          changed = true;
        }
      } else {
        const it = call(vm, o, "iterator", "()Ljava/util/Iterator;");
        while (call(vm, it, "hasNext", "()Z")) {
          if (!drop(call(vm, it, "next", "()Ljava/lang/Object;"))) continue;
          call(vm, it, "remove", "()V");
          changed = true;
          if (name === "remove") break;
        }
      }
      return name === "clear" ? undefined : changed ? 1 : 0;
    }
    case "subList":
      return new JList(xs().slice(a[0] as number, a[1] as number), true);
    case "getFirst":
      return xs()[0] ?? vm.throwJava("java/util/NoSuchElementException", null);
    case "getLast": {
      const l = xs();
      return l.length ? l[l.length - 1] : vm.throwJava("java/util/NoSuchElementException", null);
    }
    case "equals": {
      if (a[0] === o) return 1;
      if (a[0] === null || a[0] === undefined) return 0;
      const other = a[0] instanceof JList ? a[0].items : a[0] instanceof JObject && abstractBase(a[0], vm) ? elements(a[0], abstractBase(a[0], vm)!, vm) : null;
      if (!other) return 0;
      const mine = xs();
      if (base === "java/util/AbstractSet") return mine.length === other.length && mine.every((x) => other.some((y) => javaEquals(x, y, vm))) ? 1 : 0;
      return mine.length === other.length && mine.every((x, i) => javaEquals(x, other[i], vm)) ? 1 : 0;
    }
    case "hashCode": {
      if (base === "java/util/AbstractSet") return xs().reduce<number>((h, x) => (h + javaHash(x, vm)) | 0, 0);
      let h = 1;
      for (const x of xs()) h = (Math.imul(31, h) + javaHash(x, vm)) | 0;
      return h;
    }
    case "toString":
      return `[${xs().map((x) => (x === o ? "(this Collection)" : vm.str(x))).join(", ")}]`;
  }
  return NOT_ABSTRACT;
}

function mapMethod(o: JObject, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const entries = (): [unknown, unknown, unknown][] => {
    const es = call(vm, o, "entrySet", "()Ljava/util/Set;");
    const out: [unknown, unknown, unknown][] = [];
    const it = call(vm, es, "iterator", "()Ljava/util/Iterator;");
    while (call(vm, it, "hasNext", "()Z")) {
      const e = call(vm, it, "next", "()Ljava/lang/Object;");
      out.push([call(vm, e, "getKey", "()Ljava/lang/Object;"), call(vm, e, "getValue", "()Ljava/lang/Object;"), e]);
    }
    return out;
  };
  switch (name) {
    case "size":
      return entries().length;
    case "isEmpty":
      return entries().length === 0 ? 1 : 0;
    case "get":
      return entries().find(([k]) => javaEquals(k, a[0], vm))?.[1] ?? null;
    case "getOrDefault": {
      const e = entries().find(([k]) => javaEquals(k, a[0], vm));
      return e ? e[1] : a[1];
    }
    case "containsKey":
      return entries().some(([k]) => javaEquals(k, a[0], vm)) ? 1 : 0;
    case "containsValue":
      return entries().some(([, v]) => javaEquals(v, a[0], vm)) ? 1 : 0;
    case "keySet":
      return new JList(entries().map(([k]) => k), true);
    case "values":
      return new JList(entries().map(([, v]) => v), true);
    case "forEach":
      for (const [k, v] of entries()) vm.callLambda(a[0], [k, v]);
      return undefined;
    case "put":
      return uoe(vm);
    case "putAll": {
      // The mod's own put (AbstractMap.putAll calls put).
      const m = a[0];
      const es = call(vm, m, "entrySet", "()Ljava/util/Set;");
      const it = call(vm, es, "iterator", "()Ljava/util/Iterator;");
      while (call(vm, it, "hasNext", "()Z")) {
        const e = call(vm, it, "next", "()Ljava/lang/Object;");
        call(vm, o, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [call(vm, e, "getKey", "()Ljava/lang/Object;"), call(vm, e, "getValue", "()Ljava/lang/Object;")]);
      }
      return undefined;
    }
    case "remove": {
      // Through the mod's entrySet iterator, as AbstractMap.remove.
      const it = call(vm, call(vm, o, "entrySet", "()Ljava/util/Set;"), "iterator", "()Ljava/util/Iterator;");
      while (call(vm, it, "hasNext", "()Z")) {
        const e = call(vm, it, "next", "()Ljava/lang/Object;");
        if (!javaEquals(call(vm, e, "getKey", "()Ljava/lang/Object;"), a[0], vm)) continue;
        const v = call(vm, e, "getValue", "()Ljava/lang/Object;");
        call(vm, it, "remove", "()V");
        return v;
      }
      return null;
    }
    case "clear":
      call(vm, call(vm, o, "entrySet", "()Ljava/util/Set;"), "clear", "()V");
      return undefined;
    case "hashCode":
      return entries().reduce<number>((h, [k, v]) => (h + (javaHash(k, vm) ^ javaHash(v, vm))) | 0, 0);
    case "toString":
      return `{${entries().map(([k, v]) => `${vm.str(k)}=${vm.str(v)}`).join(", ")}}`;
    case "equals":
      return a[0] === o ? 1 : 0;
  }
  void desc;
  return NOT_ABSTRACT;
}
