/**
 * Reflection over a mod's OWN classes (and other loaded mods' shared classes): annotations, fields,
 * methods, constructors. This is what config libraries do (Cloth Config's AutoConfig reads @Config
 * and field annotations, sets field values; Gson-style loaders fill a config object).
 *
 * Safety: only classes defined by mod jars are reachable here. Game, library and Java classes stay
 * blocked (classlib.checkBlocked), so reflection can't reach anything a mod couldn't call directly.
 * Only RUNTIME-retention annotations are visible, as in Java.
 */
import type { Annotation, ElementValue, Member } from "../classfile.ts";
import { ACC } from "../classfile.ts";
import { HostError, JArray, JClassRef, JObject, defaultValue, parseMethodDesc, type RClass } from "./values.ts";
import { box, unbox, type VM } from "./classlib.ts";
import { primTypeRef } from "./jutil.ts";

export const NOT_REFLECT = Symbol("not reflect");

/** What reflection needs from the interpreter. */
export interface ReflectVM extends VM {
  modClass?(name: string): RClass | null;
  newObject?(cls: string, desc: string, args: unknown[]): unknown;
  statics?(rc: RClass): Map<string, unknown>;
  invokeStatic?(owner: string, name: string, desc: string, args: unknown[]): unknown;
}

export class JField {
  constructor(
    readonly rc: RClass,
    readonly m: Member,
  ) {}
}
export class JMethod {
  constructor(
    readonly rc: RClass,
    readonly m: Member,
  ) {}
}
export class JCtor {
  constructor(
    readonly rc: RClass,
    readonly m: Member,
  ) {}
}
export class JAnnotation {
  constructor(
    readonly a: Annotation,
    readonly vm: ReflectVM,
  ) {}
}

/** java.lang.reflect.ParameterizedType (List<String>): from a field's generic signature. */
export class JParamType {
  constructor(
    readonly raw: string,
    readonly args: unknown[],
  ) {}
}

export const isReflectObject = (v: unknown): boolean => v instanceof JField || v instanceof JMethod || v instanceof JCtor || v instanceof JAnnotation || v instanceof JParamType;

/** A class's generic superclass from its signature (TypeToken<List<Foo>> for `new TypeToken<List<Foo>>() {}`), else its raw superclass. */
export function genericSuperclass(rc: RClass): unknown {
  const sig = rc.cf?.signature;
  if (!rc.superName) return null;
  if (!sig) return new JClassRef(rc.superName);
  let i = 0;
  if (sig[0] === "<") {
    // Skip the formal type parameters (<T:Ljava/lang/Object;>), nested brackets included.
    let depth = 0;
    do {
      if (sig[i] === "<") depth++;
      else if (sig[i] === ">") depth--;
      i++;
    } while (depth > 0 && i < sig.length);
  }
  try {
    return parseGenericType(sig, i)[0];
  } catch {
    return new JClassRef(rc.superName);
  }
}

/** One type from a generic signature at s[i]: a JClassRef, a JParamType, or Object for type variables/wildcards. */
export function parseGenericType(s: string, i = 0): [unknown, number] {
  const c = s[i];
  if ("BCDFIJSZV".includes(c)) return [classOf(c, null as unknown as ReflectVM), i + 1];
  if (c === "[") {
    const [inner, j] = parseGenericType(s, i + 1);
    const n = inner instanceof JClassRef ? inner.name : inner instanceof JParamType ? inner.raw : "java/lang/Object";
    return [new JClassRef(n.length > 1 && !n.startsWith("[") && !(Object.hasOwn(PRIM_DESC, n)) ? `[L${n};` : `[${PRIM_DESC[n] ?? n}`), j];
  }
  if (c === "T") return [new JClassRef("java/lang/Object"), s.indexOf(";", i) + 1];
  if (c === "*") return [new JClassRef("java/lang/Object"), i + 1];
  if (c === "+" || c === "-") return parseGenericType(s, i + 1);
  // L pkg/Name <args> (.Inner <args>)* ;
  let j = i + 1;
  let name = "";
  let args: unknown[] = [];
  while (j < s.length && s[j] !== ";") {
    if (s[j] === "<") {
      args = [];
      j++;
      while (s[j] !== ">") {
        const [t, k] = parseGenericType(s, j);
        args.push(t);
        j = k;
      }
      j++;
    } else if (s[j] === ".") {
      name += "$";
      args = [];
      j++;
    } else name += s[j++];
  }
  return [args.length ? new JParamType(name, args) : new JClassRef(name), j + 1];
}
const PRIM_DESC: Record<string, string> = { int: "I", long: "J", boolean: "Z", byte: "B", short: "S", char: "C", float: "F", double: "D" };

export function reflectInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JParamType) return cls === "java/lang/reflect/ParameterizedType" || cls === "java/lang/reflect/Type";
  if (v instanceof JField) return cls === "java/lang/reflect/Field" || cls === "java/lang/reflect/AccessibleObject" || cls === "java/lang/reflect/Member";
  if (v instanceof JMethod) return cls === "java/lang/reflect/Method" || cls === "java/lang/reflect/Executable" || cls === "java/lang/reflect/AccessibleObject" || cls === "java/lang/reflect/Member";
  if (v instanceof JCtor) return cls === "java/lang/reflect/Constructor" || cls === "java/lang/reflect/Executable" || cls === "java/lang/reflect/AccessibleObject";
  if (v instanceof JAnnotation) return cls === "java/lang/annotation/Annotation" || cls === v.a.type.slice(1, -1);
  return undefined;
}

const dotted = (s: string) => s.replace(/\//g, ".");
const PRIM_NAMES: Record<string, string> = { I: "int", J: "long", Z: "boolean", B: "byte", S: "short", C: "char", F: "float", D: "double", V: "void" };
const PRIM_BOX: Record<string, string> = { I: "java/lang/Integer", J: "java/lang/Long", Z: "java/lang/Boolean", B: "java/lang/Byte", S: "java/lang/Short", C: "java/lang/Character", F: "java/lang/Float", D: "java/lang/Double", V: "java/lang/Void" };

/** java.lang.Class for a field/method descriptor type (int.class is Integer.TYPE, one object). */
function classOf(desc: string, _vm: ReflectVM): JClassRef {
  if (desc.length === 1) return primTypeRef(PRIM_BOX[desc]) ?? new JClassRef(PRIM_NAMES[desc]);
  return new JClassRef(desc.startsWith("[") ? desc : desc.slice(1, -1));
}

const visible = (list: Annotation[] | undefined) => (list ?? []).filter((a) => a.visible);
const annType = (c: unknown) => (c instanceof JClassRef ? `L${c.name};` : "");

function annotationArray(list: Annotation[] | undefined, vm: ReflectVM): JArray {
  return new JArray("[Ljava/lang/annotation/Annotation;", visible(list).map((a) => new JAnnotation(a, vm)));
}

/** getAnnotationsByType: direct ones, and those inside a @Repeatable container. */
function annotationsByType(list: Annotation[] | undefined, c: unknown, vm: ReflectVM): JArray {
  const t = annType(c);
  const out: JAnnotation[] = [];
  for (const a of visible(list)) {
    if (a.type === t) out.push(new JAnnotation(a, vm));
    else {
      const v = a.values.value;
      if (v?.kind === "array") for (const x of v.values) if (x.kind === "annotation" && x.value.type === t) out.push(new JAnnotation(x.value, vm));
    }
  }
  return new JArray(`[${t || "Ljava/lang/annotation/Annotation;"}`, out);
}

function findAnnotation(list: Annotation[] | undefined, c: unknown, vm: ReflectVM): JAnnotation | null {
  const t = annType(c);
  const a = visible(list).find((x) => x.type === t);
  return a ? new JAnnotation(a, vm) : null;
}

/** Fields/methods of a class and its mod superclasses (Class.getFields/getMethods: public ones). */
function chain(rc: RClass, vm: ReflectVM): RClass[] {
  const out: RClass[] = [];
  for (let c: RClass | null | undefined = rc; c?.cf; c = c.superName ? vm.modClass?.(c.superName) : null) out.push(c);
  return out;
}

function noSuch(vm: ReflectVM, cls: string, what: string): never {
  vm.throwJava(cls, what);
}

function paramClasses(a: unknown): string[] | null {
  if (!(a instanceof JArray)) return a === null || a === undefined ? [] : null;
  return (a.data as unknown[]).map((c) => (c instanceof JClassRef ? c.name : "?"));
}
const descParamNames = (desc: string) => parseMethodDesc(desc).params.map((p) => (p.length === 1 ? PRIM_NAMES[p] : p.startsWith("[") ? p : p.slice(1, -1)));
const sameParams = (desc: string, want: string[] | null) => want === null || JSON.stringify(descParamNames(desc)) === JSON.stringify(want);

/** Class methods on a mod class (before the class library's block list). */
export function reflectClassMethod(c: JClassRef, rc: RClass, name: string, desc: string, a: unknown[], vm: ReflectVM): unknown {
  const cf = rc.cf!;
  switch (name + desc) {
    case "getAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;":
    case "getDeclaredAnnotation(Ljava/lang/Class;)Ljava/lang/annotation/Annotation;":
      return findAnnotation(cf.annotations, a[0], vm);
    case "isAnnotationPresent(Ljava/lang/Class;)Z":
      return findAnnotation(cf.annotations, a[0], vm) ? 1 : 0;
    case "getAnnotationsByType(Ljava/lang/Class;)[Ljava/lang/annotation/Annotation;":
    case "getDeclaredAnnotationsByType(Ljava/lang/Class;)[Ljava/lang/annotation/Annotation;":
      return annotationsByType(cf.annotations, a[0], vm);
    case "getAnnotations()[Ljava/lang/annotation/Annotation;":
    case "getDeclaredAnnotations()[Ljava/lang/annotation/Annotation;":
      return annotationArray(cf.annotations, vm);
    case "getModifiers()I":
      return cf.access & 0xffff;
    case "isAnnotation()Z":
      return cf.access & 0x2000 ? 1 : 0;
    case "getInterfaces()[Ljava/lang/Class;":
    case "getGenericInterfaces()[Ljava/lang/reflect/Type;":
      return new JArray("[Ljava/lang/Class;", rc.interfaces.map((i) => new JClassRef(i)));
    case "getGenericSuperclass()Ljava/lang/reflect/Type;":
      return genericSuperclass(rc);
    case "getDeclaredFields()[Ljava/lang/reflect/Field;":
      return new JArray("[Ljava/lang/reflect/Field;", cf.fields.map((f) => new JField(rc, f)));
    case "getFields()[Ljava/lang/reflect/Field;":
      return new JArray("[Ljava/lang/reflect/Field;", chain(rc, vm).flatMap((k) => k.cf!.fields.filter((f) => f.access & ACC.PUBLIC).map((f) => new JField(k, f))));
    case "getDeclaredField(Ljava/lang/String;)Ljava/lang/reflect/Field;":
    case "getField(Ljava/lang/String;)Ljava/lang/reflect/Field;": {
      const n = vm.str(a[0]);
      for (const k of name === "getField" ? chain(rc, vm) : [rc]) {
        const f = k.cf!.fields.find((x) => x.name === n && (name === "getDeclaredField" || x.access & ACC.PUBLIC));
        if (f) return new JField(k, f);
      }
      return noSuch(vm, "java/lang/NoSuchFieldException", n);
    }
    case "getDeclaredMethods()[Ljava/lang/reflect/Method;":
      return new JArray("[Ljava/lang/reflect/Method;", cf.methods.filter((m) => !m.name.startsWith("<")).map((m) => new JMethod(rc, m)));
    case "getMethods()[Ljava/lang/reflect/Method;":
      return new JArray("[Ljava/lang/reflect/Method;", chain(rc, vm).flatMap((k) => k.cf!.methods.filter((m) => m.access & ACC.PUBLIC && !m.name.startsWith("<")).map((m) => new JMethod(k, m))));
    case "getDeclaredMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;":
    case "getMethod(Ljava/lang/String;[Ljava/lang/Class;)Ljava/lang/reflect/Method;": {
      const n = vm.str(a[0]);
      const want = paramClasses(a[1]);
      for (const k of name === "getMethod" ? chain(rc, vm) : [rc]) {
        const m = k.cf!.methods.find((x) => x.name === n && sameParams(x.desc, want) && (name === "getDeclaredMethod" || x.access & ACC.PUBLIC));
        if (m) return new JMethod(k, m);
      }
      return noSuch(vm, "java/lang/NoSuchMethodException", n);
    }
    case "getDeclaredConstructors()[Ljava/lang/reflect/Constructor;":
    case "getConstructors()[Ljava/lang/reflect/Constructor;":
      return new JArray("[Ljava/lang/reflect/Constructor;", cf.methods.filter((m) => m.name === "<init>" && (name === "getDeclaredConstructors" || m.access & ACC.PUBLIC)).map((m) => new JCtor(rc, m)));
    case "getDeclaredConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;":
    case "getConstructor([Ljava/lang/Class;)Ljava/lang/reflect/Constructor;": {
      const want = paramClasses(a[0]);
      const m = cf.methods.find((x) => x.name === "<init>" && sameParams(x.desc, want));
      return m ? new JCtor(rc, m) : noSuch(vm, "java/lang/NoSuchMethodException", `${dotted(rc.name)}.<init>`);
    }
    case "newInstance()Ljava/lang/Object;":
      return vm.newObject?.(rc.name, "()V", []) ?? NOT_REFLECT;
  }
  return NOT_REFLECT;
}

const MODIFIER_NAMES: [number, string][] = [[0x1, "public"], [0x4, "protected"], [0x2, "private"], [0x400, "abstract"], [0x8, "static"], [0x10, "final"], [0x80, "transient"], [0x40, "volatile"], [0x20, "synchronized"], [0x100, "native"]];

/** A type descriptor as Java prints it: int, java.lang.String, int[]. */
function typeString(d: string): string {
  let dims = 0;
  while (d[dims] === "[") dims++;
  const base = d.slice(dims);
  const n = base.length === 1 ? ({ I: "int", J: "long", Z: "boolean", B: "byte", C: "char", S: "short", F: "float", D: "double", V: "void" } as Record<string, string>)[base] : dotted(base.slice(1, -1));
  return n + "[]".repeat(dims);
}

/** Field/Method/Constructor.toString as Java prints them ("public int com.x.Config.size"). */
function memberString(m: Member, rc: RClass): string {
  const isField = !m.desc.startsWith("(");
  const mask = isField ? 0xdf : m.name === "<init>" ? 0x7 : 0xd3f;
  const mods = MODIFIER_NAMES.filter(([b]) => m.access & mask & b).map(([, n]) => n);
  const pre = mods.length ? `${mods.join(" ")} ` : "";
  if (isField) return `${pre}${typeString(m.desc)} ${dotted(rc.name)}.${m.name}`;
  const sig = parseMethodDesc(m.desc);
  const params = sig.params.map(typeString).join(",");
  return m.name === "<init>" ? `${pre}${dotted(rc.name)}(${params})` : `${pre}${typeString(sig.ret)} ${dotted(rc.name)}.${m.name}(${params})`;
}

/** The runtime class of a value, as Java names it (for error messages). */
function valueTypeName(v: unknown): string {
  if (v instanceof JObject) return dotted(v.cls.name);
  if (typeof v === "string") return "java.lang.String";
  if (v instanceof JArray) return typeString(v.type);
  const c = (v as { cls?: unknown })?.cls;
  if (typeof c === "string") return dotted(c);
  return (v as object)?.constructor?.name ?? typeof v;
}

function wrongObject(f: JField, obj: unknown, vm: ReflectVM): never {
  if (obj === null) return vm.throwJava("java/lang/NullPointerException", `Cannot invoke "Object.getClass()" because "obj" is null`) as never;
  return vm.throwJava("java/lang/IllegalArgumentException", `Can not set ${typeString(f.m.desc)} field ${dotted(f.rc.name)}.${f.m.name} to ${valueTypeName(obj)}`) as never;
}

function fieldKey(f: JField): string {
  return `${f.rc.name}.${f.m.name}`;
}

function readField(f: JField, obj: unknown, vm: ReflectVM): unknown {
  if (f.m.access & ACC.STATIC) {
    const st = vm.statics?.(f.rc) ?? f.rc.statics;
    return st.has(f.m.name) ? st.get(f.m.name) : defaultValue(f.m.desc);
  }
  if (!(obj instanceof JObject)) wrongObject(f, obj, vm);
  return obj.fields.has(fieldKey(f)) ? obj.fields.get(fieldKey(f)) : defaultValue(f.m.desc);
}

function writeField(f: JField, obj: unknown, v: unknown, vm: ReflectVM): void {
  if (f.m.access & ACC.STATIC) {
    (vm.statics?.(f.rc) ?? f.rc.statics).set(f.m.name, v);
    return;
  }
  if (!(obj instanceof JObject)) wrongObject(f, obj, vm);
  obj.fields.set(fieldKey(f), v);
}

const PRIM_GETTERS: Record<string, string> = { getInt: "I", getLong: "J", getBoolean: "Z", getFloat: "F", getDouble: "D", getShort: "S", getByte: "B", getChar: "C" };

/** Methods of Field / Method / Constructor / annotation objects. */
export function reflectInvoke(self: unknown, name: string, desc: string, a: unknown[], vm: ReflectVM): unknown {
  if (self instanceof JAnnotation) return annotationMethod(self, name, desc, vm);
  if (self instanceof JParamType) {
    switch (name) {
      case "getRawType":
        return new JClassRef(self.raw);
      case "getActualTypeArguments":
        return new JArray("[Ljava/lang/reflect/Type;", [...self.args]);
      case "getOwnerType":
        return null;
      case "getTypeName":
      case "toString":
        return `${dotted(self.raw)}<${self.args.map((t) => (t instanceof JClassRef ? dotted(t.name) : t instanceof JParamType ? (reflectInvoke(t, "getTypeName", desc, [], vm) as string) : "?")).join(", ")}>`;
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return a[0] === self ? 1 : 0;
    }
    return NOT_REFLECT;
  }
  const common = (m: Member, rc: RClass): unknown => {
    switch (name) {
      case "getName":
        return m.name === "<init>" ? dotted(rc.name) : m.name;
      case "getModifiers":
        return m.access & 0xffff;
      case "getDeclaringClass":
        return new JClassRef(rc.name);
      case "setAccessible":
        return undefined;
      case "trySetAccessible":
      case "canAccess":
      case "isAccessible":
        return 1;
      case "isSynthetic":
        return m.access & 0x1000 ? 1 : 0;
      case "getAnnotation":
      case "getDeclaredAnnotation":
        return findAnnotation(m.annotations, a[0], vm);
      case "isAnnotationPresent":
        return findAnnotation(m.annotations, a[0], vm) ? 1 : 0;
      case "getAnnotationsByType":
      case "getDeclaredAnnotationsByType":
        return annotationsByType(m.annotations, a[0], vm);
      case "getAnnotations":
      case "getDeclaredAnnotations":
        return annotationArray(m.annotations, vm);
      case "hashCode":
        return vm.identityHash(self as object);
      case "equals":
        return a[0] instanceof Object && (a[0] as { m?: Member }).m === m ? 1 : 0;
      case "toString":
        return memberString(m, rc);
    }
    return NOT_REFLECT;
  };
  if (self instanceof JField) {
    const f = self;
    if (name === "getType") return classOf(f.m.desc, vm);
    if (name === "getGenericType") return f.m.signature ? parseGenericType(f.m.signature)[0] : classOf(f.m.desc, vm);
    if (name === "isEnumConstant") return f.m.access & 0x4000 ? 1 : 0;
    if (name === "get") return box(f.m.desc, readField(f, a[0], vm));
    if (Object.hasOwn(PRIM_GETTERS, name)) return readField(f, a[0], vm);
    if (name === "set") return writeField(f, a[0], f.m.desc.length === 1 ? unbox(f.m.desc, a[1], vm) : a[1], vm);
    if (/^set(Int|Long|Boolean|Float|Double|Short|Byte|Char)$/.test(name)) return writeField(f, a[0], a[1], vm);
    return common(f.m, f.rc);
  }
  if (self instanceof JMethod || self instanceof JCtor) {
    const m = self.m;
    const sig = parseMethodDesc(m.desc);
    if (name === "getParameterCount") return sig.params.length;
    if (name === "getParameterTypes" || name === "getGenericParameterTypes") return new JArray("[Ljava/lang/Class;", sig.params.map((p) => classOf(p, vm)));
    if (name === "getReturnType" || name === "getGenericReturnType") return classOf(sig.ret, vm);
    if (name === "getParameterAnnotations") return new JArray("[[Ljava/lang/annotation/Annotation;", sig.params.map((_, i) => annotationArray(m.paramAnnotations?.[i], vm)));
    const args = () => {
      const raw = a[a.length - 1] instanceof JArray ? ((a[a.length - 1] as JArray).data as unknown[]) : [];
      return sig.params.map((p, i) => (p.length === 1 ? unbox(p, raw[i], vm) : (raw[i] ?? null)));
    };
    if (self instanceof JCtor && name === "newInstance") {
      if (!vm.newObject) throw new HostError("UNSUPPORTED", "reflective construction");
      return vm.newObject(self.rc.name, m.desc, args());
    }
    if (self instanceof JMethod && name === "invoke") {
      const r = m.access & ACC.STATIC ? vm.invokeStatic?.(self.rc.name, m.name, m.desc, args()) : vm.invokeVirtual?.(self.rc.name, m.name, m.desc, a[0], args());
      return sig.ret === "V" ? null : box(sig.ret, r);
    }
    return common(m, self.rc);
  }
  return NOT_REFLECT;
}

/** An annotation's element (or its default from the annotation type), as the method's type. */
function annotationMethod(an: JAnnotation, name: string, desc: string, vm: ReflectVM): unknown {
  const type = an.a.type.slice(1, -1);
  if (name === "annotationType") return new JClassRef(type);
  if (name === "toString") return `@${dotted(type)}`;
  if (name === "hashCode") return vm.identityHash(an);
  if (name === "equals") return 0;
  const ret = desc.slice(desc.indexOf(")") + 1);
  let ev: ElementValue | undefined = an.a.values[name];
  if (!ev) ev = an.vm.modClass?.(type)?.cf?.methods.find((m) => m.name === name)?.annotationDefault;
  if (!ev) return ret.length === 1 ? defaultValue(ret) : null;
  return elementValue(ev, ret, vm);
}

function elementValue(ev: ElementValue, want: string, vm: ReflectVM): unknown {
  switch (ev.kind) {
    case "const":
      if (ev.tag === "Z") return ev.value === true || ev.value === 1 ? 1 : 0;
      if (ev.tag === "J") return BigInt(ev.value as bigint | number);
      if (ev.tag === "F") return Math.fround(Number(ev.value));
      if (ev.tag === "s") return String(ev.value);
      return Number(ev.value);
    case "enum":
      return vm.enumValueOf(ev.type.slice(1, -1), ev.name);
    case "class":
      return ev.desc === "V" ? new JClassRef("void") : classOf(ev.desc, vm);
    case "annotation":
      return new JAnnotation(ev.value, vm);
    case "array": {
      const comp = want.startsWith("[") ? want.slice(1) : "Ljava/lang/Object;";
      const vals = ev.values.map((x) => elementValue(x, comp, vm));
      return new JArray(want.startsWith("[") ? want : "[Ljava/lang/Object;", comp.length === 1 && comp !== "Z" ? (comp === "J" ? BigInt64Array.from(vals as bigint[]) : comp === "D" || comp === "F" ? Float64Array.from(vals as number[]) : Int32Array.from(vals as number[])) : vals);
    }
  }
}

const MODIFIER_BITS: Record<string, number> = { isPublic: 0x1, isPrivate: 0x2, isProtected: 0x4, isStatic: 0x8, isFinal: 0x10, isSynchronized: 0x20, isVolatile: 0x40, isTransient: 0x80, isNative: 0x100, isInterface: 0x200, isAbstract: 0x400, isStrict: 0x800 };

/** java.lang.reflect.Modifier (pure bit tests on getModifiers()). */
export function modifierStatic(name: string, a: unknown[]): unknown {
  if (Object.hasOwn(MODIFIER_BITS, name)) return (a[0] as number) & MODIFIER_BITS[name] ? 1 : 0;
  if (name === "toString") {
    const m = a[0] as number;
    return Object.entries(MODIFIER_BITS).filter(([, b]) => m & b).map(([k]) => k.slice(2).toLowerCase()).join(" ");
  }
  return NOT_REFLECT;
}
