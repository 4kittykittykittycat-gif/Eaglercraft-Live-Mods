/**
 * java.lang.invoke for mod code: MethodHandles.lookup()/publicLookup(), MethodType, Lookup.find*,
 * MethodHandle.invoke/invokeExact/invokeWithArguments, bindTo, and Lookup.defineHiddenClass /
 * defineClass (the bytes become one more interpreted class of the mod).
 *
 * Safety (loosened rules, owner 2026-12-08): a handle is only a name. Invoking it goes through the
 * same calls the mod could write directly (interpreter dispatch, class library, bridge), so every
 * block (checkBlocked, the player's account classes) still applies at the call. A class defined at
 * run time is interpreted like the mod's own classes, in the same sandbox.
 *
 * Clean-room: written from the Java SE API documentation (names, descriptors, behaviour).
 */
import { ACC, parseClass } from "../classfile.ts";
import { HostError, JArray, JClassRef, JObject, defaultValue, parseMethodDesc, type RClass } from "./values.ts";
import { box, construct, getStatic, unbox, type VM } from "./classlib.ts";
import * as more from "./jmore.ts";

export const NOT_MH = Symbol("not method handles");

const MH = "java/lang/invoke/MethodHandle";
const MT = "java/lang/invoke/MethodType";
const MHS = "java/lang/invoke/MethodHandles";
const LOOKUP = "java/lang/invoke/MethodHandles$Lookup";

/** What method handles need from the interpreter (Interp has all of these). */
export interface MhVM extends VM {
  invokeStatic?(owner: string, name: string, desc: string, args: unknown[]): unknown;
  modClass?(name: string): RClass | null;
  newObject?(cls: string, desc: string, args: unknown[]): unknown;
  statics?(rc: RClass): Map<string, unknown>;
  /** Adds a class (its bytes) to the calling mod: Lookup.defineClass / defineHiddenClass. */
  defineModClass?(bytes: Uint8Array): string;
}

export class JMethodType {
  constructor(
    /** Field descriptors: "I", "Ljava/lang/String;", "[B"... */
    readonly ret: string,
    readonly params: string[],
  ) {}
  get desc(): string {
    return `(${this.params.join("")})${this.ret}`;
  }
}

export class JLookup {
  constructor(readonly cls: string) {}
}

type Kind = "static" | "virtual" | "special" | "ctor" | "getter" | "setter" | "staticGetter" | "staticSetter";

export class JMethodHandle {
  constructor(
    readonly kind: Kind,
    readonly owner: string,
    readonly name: string,
    /** Method descriptor of the target (constructors: returns V; fields: the field's descriptor in `field`). */
    readonly desc: string,
    readonly type: JMethodType,
    /** bindTo: leading arguments already given. */
    readonly bound: unknown[] = [],
  ) {}
}

export const isMhObject = (v: unknown): boolean => v instanceof JMethodType || v instanceof JLookup || v instanceof JMethodHandle;

export function mhInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JMethodType) return cls === MT || cls === "java/io/Serializable" || cls === "java/lang/invoke/TypeDescriptor$OfMethod" || cls === "java/lang/constant/Constable";
  if (v instanceof JLookup) return cls === LOOKUP;
  if (v instanceof JMethodHandle) return cls === MH || cls === "java/lang/constant/Constable";
  return undefined;
}

export function mhClassName(v: unknown): string | null {
  if (v instanceof JMethodType) return MT;
  if (v instanceof JLookup) return LOOKUP;
  if (v instanceof JMethodHandle) return MH;
  return null;
}

const PRIM_DESC: Record<string, string> = { int: "I", long: "J", boolean: "Z", byte: "B", short: "S", char: "C", float: "F", double: "D", void: "V" };
const DESC_PRIM: Record<string, string> = Object.fromEntries(Object.entries(PRIM_DESC).map(([k, v]) => [v, k]));

/** A Class object as a field descriptor. */
export function classDesc(c: unknown, vm: VM): string {
  if (!(c instanceof JClassRef)) vm.throwJava("java/lang/NullPointerException", "class is null");
  const n = (c as JClassRef).name;
  if (Object.hasOwn(PRIM_DESC, n)) return PRIM_DESC[n];
  return n.startsWith("[") ? n : `L${n};`;
}

/** A field descriptor as a Class object. */
export function descClass(d: string): JClassRef {
  if (Object.hasOwn(DESC_PRIM, d)) return new JClassRef(DESC_PRIM[d]);
  return new JClassRef(d.startsWith("L") ? d.slice(1, -1) : d);
}

function arrayItems(v: unknown, vm: VM): unknown[] {
  if (v === null || v === undefined) return [];
  if (v instanceof JArray) return Array.from(v.data as ArrayLike<unknown>);
  // A java.util.List (JList or anything iterable through the VM).
  const out: unknown[] = [];
  const it = vm.callVirtual(v, "iterator", "()Ljava/util/Iterator;", []);
  while (vm.callVirtual(it, "hasNext", "()Z", [])) out.push(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []));
  return out;
}

function methodType(desc: string, args: unknown[], vm: VM): JMethodType {
  const ret = classDesc(args[0], vm);
  const rest = args.slice(1);
  const P = desc.slice(1, desc.indexOf(")"));
  if (P === "Ljava/lang/Class;") return new JMethodType(ret, []);
  if (P === "Ljava/lang/Class;Ljava/lang/Class;") return new JMethodType(ret, [classDesc(rest[0], vm)]);
  if (P === "Ljava/lang/Class;[Ljava/lang/Class;" || P === "Ljava/lang/Class;Ljava/util/List;") return new JMethodType(ret, arrayItems(rest[0], vm).map((c) => classDesc(c, vm)));
  if (P === "Ljava/lang/Class;Ljava/lang/Class;[Ljava/lang/Class;") return new JMethodType(ret, [classDesc(rest[0], vm), ...arrayItems(rest[1], vm).map((c) => classDesc(c, vm))]);
  if (P === `Ljava/lang/Class;L${MT};`) return new JMethodType(ret, [...(rest[0] as JMethodType).params]);
  throw new HostError("UNSUPPORTED", `MethodType.methodType${desc} is not available`, `${MT}.methodType${desc}`);
}

export function mhInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: MhVM): unknown {
  if (owner === MT) {
    if (name === "methodType") return methodType(desc, args, vm);
    if (name === "genericMethodType") {
      const n = args[0] as number;
      return new JMethodType("Ljava/lang/Object;", Array.from({ length: n }, () => "Ljava/lang/Object;"));
    }
    if (name === "fromMethodDescriptorString") {
      const d = parseMethodDesc(vm.str(args[0]));
      return new JMethodType(d.ret, d.params);
    }
    return NOT_MH;
  }
  if (owner === MHS) {
    switch (name) {
      case "lookup":
      case "publicLookup":
        return new JLookup("java/lang/Object");
      case "privateLookupIn":
        return new JLookup((args[0] as JClassRef).name);
      case "constant": {
        const v = args[1];
        return new JMethodHandle("static", "@constant", "constant", "()Ljava/lang/Object;", new JMethodType(classDesc(args[0], vm), []), [v]);
      }
      case "identity":
        return new JMethodHandle("static", "@identity", "identity", "(Ljava/lang/Object;)Ljava/lang/Object;", new JMethodType(classDesc(args[0], vm), [classDesc(args[0], vm)]));
    }
    return NOT_MH;
  }
  return NOT_MH;
}

/** The class declaring a field (a mod class or one of its mod superclasses), or null. */
function fieldOwner(vm: MhVM, cls: string, field: string): RClass | null {
  for (let rc = vm.modClass?.(cls) ?? null; rc; rc = rc.superName ? (vm.modClass?.(rc.superName) ?? null) : null) {
    if (rc.cf?.fields.some((f) => f.name === field)) return rc;
  }
  return null;
}

function find(l: JLookup, name: string, desc: string, a: unknown[], vm: MhVM): unknown {
  const cls = () => (a[0] as JClassRef).name;
  const s = (i: number) => vm.str(a[i]);
  switch (name) {
    case "lookupClass":
      return new JClassRef(l.cls);
    case "lookupModes":
      return 0x7f;
    case "in":
    case "dropLookupMode":
      return name === "in" ? new JLookup(cls()) : l;
    case "findClass":
      return vm.invokeStatic?.("java/lang/Class", "forName", "(Ljava/lang/String;)Ljava/lang/Class;", [a[0]]) ?? new JClassRef(s(0).replace(/\./g, "/"));
    case "accessClass":
    case "ensureInitialized":
      return a[0];
    case "findStatic":
    case "findVirtual": {
      const t = a[2] as JMethodType;
      const virt = name === "findVirtual";
      return new JMethodHandle(virt ? "virtual" : "static", cls(), s(1), t.desc, virt ? new JMethodType(t.ret, [`L${cls()};`, ...t.params]) : t);
    }
    case "findSpecial": {
      const t = a[2] as JMethodType;
      return new JMethodHandle("special", cls(), s(1), t.desc, new JMethodType(t.ret, [classDesc(a[3], vm), ...t.params]));
    }
    case "findConstructor": {
      const t = a[1] as JMethodType;
      return new JMethodHandle("ctor", cls(), "<init>", `(${t.params.join("")})V`, new JMethodType(`L${cls()};`, t.params));
    }
    case "findGetter":
    case "findSetter":
    case "findStaticGetter":
    case "findStaticSetter": {
      const fd = classDesc(a[2], vm);
      const self = name === "findGetter" || name === "findSetter" ? [`L${cls()};`] : [];
      const isGet = name.endsWith("Getter");
      const kind: Kind = name === "findGetter" ? "getter" : name === "findSetter" ? "setter" : isGet ? "staticGetter" : "staticSetter";
      return new JMethodHandle(kind, cls(), s(1), fd, isGet ? new JMethodType(fd, self) : new JMethodType("V", [...self, fd]));
    }
    case "unreflect":
    case "unreflectSpecial":
    case "unreflectConstructor":
    case "unreflectGetter":
    case "unreflectSetter": {
      const r = a[0] as { rc: RClass; m: { name: string; desc: string; access: number } };
      if (!r || !r.rc || !r.m) throw new HostError("UNSUPPORTED", `Lookup.${name} of a non-mod member`, `${LOOKUP}.${name}`);
      const owner = r.rc.name;
      const st = (r.m.access & ACC.STATIC) !== 0;
      if (name === "unreflectGetter" || name === "unreflectSetter") {
        const get = name === "unreflectGetter";
        const self = st ? [] : [`L${owner};`];
        return new JMethodHandle(get ? (st ? "staticGetter" : "getter") : st ? "staticSetter" : "setter", owner, r.m.name, r.m.desc, get ? new JMethodType(r.m.desc, self) : new JMethodType("V", [...self, r.m.desc]));
      }
      const d = parseMethodDesc(r.m.desc);
      if (name === "unreflectConstructor") return new JMethodHandle("ctor", owner, "<init>", r.m.desc, new JMethodType(`L${owner};`, d.params));
      return new JMethodHandle(st ? "static" : "virtual", owner, r.m.name, r.m.desc, new JMethodType(d.ret, st ? d.params : [`L${owner};`, ...d.params]));
    }
    case "defineClass":
    case "defineHiddenClass": {
      if (!vm.defineModClass) throw new HostError("UNSUPPORTED", "defining classes at run time", `${LOOKUP}.${name}`);
      const arr = a[0] as JArray;
      const src = arr.data as ArrayLike<number>;
      const bytes = new Uint8Array(src.length);
      for (let i = 0; i < src.length; i++) bytes[i] = src[i] & 0xff;
      const n = vm.defineModClass(bytes);
      return name === "defineClass" ? new JClassRef(n) : new JLookup(n);
    }
    case "revealDirect":
      throw new HostError("UNSUPPORTED", "MethodHandleInfo is not available", `${LOOKUP}.revealDirect`);
    // VarHandles: over reflection's Field (its own access checks), runtime/jmore.ts JVarHandle.
    case "findVarHandle":
    case "findStaticVarHandle":
      return more.moreAnyVirtual(l, name, desc, vm as VM, a);
    case "toString":
      return l.cls.replace(/\//g, ".");
    case "hashCode":
      return vm.identityHash(l);
    case "equals":
      return a[0] === l ? 1 : 0;
  }
  return NOT_MH;
}

/** A value as `to` (a descriptor) when it was passed as `from`: box, unbox or as is. */
function adapt(v: unknown, from: string, to: string, vm: VM): unknown {
  const fp = from.length === 1;
  const tp = to.length === 1;
  if (fp === tp) return v;
  if (fp && !tp) return from === "V" ? null : box(from, v);
  if (to === "V") return undefined;
  return v === null || v === undefined ? vm.throwJava("java/lang/NullPointerException", "Cannot unbox null value") : unbox(to, v, vm);
}

/** Runs a handle with arguments as its own type (no adaptation). Returns the result as its type's return. */
function run(h: JMethodHandle, args: unknown[], vm: MhVM): unknown {
  const all = [...h.bound, ...args];
  switch (h.kind) {
    case "static":
      if (h.owner === "@constant") return all[0];
      if (h.owner === "@identity") return all[0];
      if (!vm.invokeStatic) throw new HostError("UNSUPPORTED", "static calls from method handles");
      return vm.invokeStatic(h.owner, h.name, h.desc, all);
    case "virtual":
    case "special": {
      const [self, ...rest] = all;
      if (self === null || self === undefined) vm.throwJava("java/lang/NullPointerException", `Cannot invoke "${h.owner.replace(/\//g, ".")}.${h.name}()" because value is null`);
      return vm.invokeVirtual ? vm.invokeVirtual(h.owner, h.name, h.desc, self, rest) : vm.callVirtual(self, h.name, h.desc, rest);
    }
    case "ctor": {
      if (vm.modClass?.(h.owner) && vm.newObject) return vm.newObject(h.owner, h.desc, all);
      const r = construct(h.owner, h.desc, all, vm);
      if (typeof r !== "symbol") return r;
      if (vm.newGameObject) return vm.newGameObject(h.owner, h.desc, all);
      throw new HostError("UNSUPPORTED", `new ${h.owner.replace(/\//g, ".")}${h.desc} from a method handle`, `${h.owner}.<init>${h.desc}`);
    }
    case "getter":
    case "setter": {
      const [self, v] = all;
      if (self === null || self === undefined) vm.throwJava("java/lang/NullPointerException", `Cannot access field "${h.name}" because value is null`);
      if (self instanceof JObject) {
        const rc = fieldOwner(vm, self.cls.name, h.name) ?? fieldOwner(vm, h.owner, h.name);
        if (rc) {
          const key = `${rc.name}.${h.name}`;
          if (h.kind === "setter") return void self.fields.set(key, v);
          return self.fields.has(key) ? self.fields.get(key) : defaultValue(h.desc);
        }
      }
      if (h.kind === "getter" && vm.getGameField) return vm.getGameField(h.owner, h.name, h.desc, self);
      throw new HostError("UNSUPPORTED", `field ${h.owner.replace(/\//g, ".")}.${h.name} through a method handle`, `${h.owner}.${h.name}`);
    }
    case "staticGetter":
    case "staticSetter": {
      const rc = fieldOwner(vm, h.owner, h.name);
      if (rc) {
        const st = vm.statics?.(rc) ?? rc.statics;
        if (h.kind === "staticSetter") return void st.set(h.name, all[0]);
        return st.has(h.name) ? st.get(h.name) : defaultValue(h.desc);
      }
      if (h.kind === "staticGetter") {
        const v = getStatic(h.owner, h.name, vm);
        if (typeof v !== "symbol") return v;
        if (vm.getGameField) return vm.getGameField(h.owner, h.name, h.desc, null);
      }
      throw new HostError("UNSUPPORTED", `static field ${h.owner.replace(/\//g, ".")}.${h.name} through a method handle`, `${h.owner}.${h.name}`);
    }
  }
}

function handleMethod(h: JMethodHandle, name: string, desc: string, a: unknown[], vm: MhVM): unknown {
  switch (name) {
    case "invoke":
    case "invokeExact": {
      // Signature-polymorphic: the call site's descriptor says how the arguments were passed.
      const site = parseMethodDesc(desc);
      const want = h.type.params.slice(h.bound.length);
      if (a.length !== want.length) vm.throwJava("java/lang/invoke/WrongMethodTypeException", `cannot convert ${h.type.desc} to ${desc}`);
      const args = a.map((x, i) => adapt(x, site.params[i], want[i], vm));
      return adapt(run(h, args, vm), h.type.ret, site.ret, vm);
    }
    case "invokeWithArguments": {
      const raw = desc.startsWith("([") ? arrayItems(a[0], vm) : arrayItems(a[0], vm);
      const want = h.type.params.slice(h.bound.length);
      if (raw.length !== want.length) vm.throwJava("java/lang/invoke/WrongMethodTypeException", `expected ${want.length} argument(s), got ${raw.length}`);
      const args = raw.map((x, i) => adapt(x, "Ljava/lang/Object;", want[i], vm));
      const r = run(h, args, vm);
      return h.type.ret === "V" ? null : adapt(r, h.type.ret, "Ljava/lang/Object;", vm);
    }
    case "type":
      return h.bound.length ? new JMethodType(h.type.ret, h.type.params.slice(h.bound.length)) : h.type;
    case "bindTo":
      return new JMethodHandle(h.kind, h.owner, h.name, h.desc, h.type, [...h.bound, a[0]]);
    case "asType": {
      // Conversions happen at each call (adapt), so the target stays; the type is the new one.
      const t = a[0] as JMethodType;
      return new JMethodHandle(h.kind, h.owner, h.name, h.desc, new JMethodType(t.ret, [...h.type.params.slice(0, h.bound.length), ...t.params]), h.bound);
    }
    case "asFixedArity":
    case "withVarargs":
    case "asSpreader":
    case "asCollector":
      return name === "asFixedArity" || name === "withVarargs" ? h : (() => { throw new HostError("UNSUPPORTED", `MethodHandle.${name} is not available`, `${MH}.${name}${desc}`); })();
    case "isVarargsCollector":
      return 0;
    case "toString":
      return `MethodHandle${h.type.desc}`;
    case "hashCode":
      return vm.identityHash(h);
    case "equals":
      return a[0] === h ? 1 : 0;
  }
  return NOT_MH;
}

function typeMethod(t: JMethodType, name: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (name) {
    case "returnType":
      return descClass(t.ret);
    case "parameterType":
      return descClass(t.params[a[0] as number]);
    case "parameterCount":
      return t.params.length;
    case "parameterArray":
      return new JArray("[Ljava/lang/Class;", t.params.map(descClass));
    case "parameterList":
      return vm.newList(t.params.map(descClass));
    case "toMethodDescriptorString":
    case "descriptorString":
      return t.desc;
    case "changeReturnType":
      return new JMethodType(classDesc(a[0], vm), t.params);
    case "changeParameterType": {
      const ps = [...t.params];
      ps[a[0] as number] = classDesc(a[1], vm);
      return new JMethodType(t.ret, ps);
    }
    case "appendParameterTypes":
      return new JMethodType(t.ret, [...t.params, ...(desc.startsWith("([") || desc.startsWith("(Ljava/util/List;") ? arrayItems(a[0], vm) : a).map((c) => classDesc(c, vm))]);
    case "insertParameterTypes": {
      const at = a[0] as number;
      const add = (desc.includes("[Ljava/lang/Class;") || desc.includes("Ljava/util/List;") ? arrayItems(a[1], vm) : a.slice(1)).map((c) => classDesc(c, vm));
      return new JMethodType(t.ret, [...t.params.slice(0, at), ...add, ...t.params.slice(at)]);
    }
    case "dropParameterTypes":
      return new JMethodType(t.ret, [...t.params.slice(0, a[0] as number), ...t.params.slice(a[1] as number)]);
    case "erase":
    case "generic": {
      const e = (d: string) => (d.length === 1 && name === "erase" ? d : d === "V" ? d : "Ljava/lang/Object;");
      return new JMethodType(name === "erase" ? e(t.ret) : t.ret === "V" ? "V" : "Ljava/lang/Object;", t.params.map(e));
    }
    case "wrap":
    case "unwrap":
      return t;
    case "toString":
      return `(${t.params.map((p) => descClass(p).name.replace(/^.*\//, "")).join(",")})${descClass(t.ret).name.replace(/^.*\//, "")}`;
    case "hashCode": {
      let h = 0;
      for (const ch of t.desc) h = (Math.imul(31, h) + ch.charCodeAt(0)) | 0;
      return h;
    }
    case "equals":
      return a[0] instanceof JMethodType && a[0].desc === t.desc ? 1 : 0;
  }
  return NOT_MH;
}

export function mhInvokeVirtual(self: unknown, name: string, desc: string, a: unknown[], vm: MhVM): unknown {
  if (self instanceof JLookup) return find(self, name, desc, a, vm);
  if (self instanceof JMethodHandle) return handleMethod(self, name, desc, a, vm);
  if (self instanceof JMethodType) return typeMethod(self, name, desc, a, vm);
  return NOT_MH;
}

/** The internal name a class file's bytes define (for Lookup.defineClass). */
export function classNameOf(bytes: Uint8Array): string {
  return parseClass(bytes).name;
}
