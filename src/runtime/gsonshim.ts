/**
 * Gson.toJson / Gson.fromJson for MOD objects (config classes). The game's Gson only sees game
 * classes, so a mod's config object (AutoConfig's GsonConfigSerializer, hand-written config
 * loaders) is (de)serialized here instead, with Gson's default rules:
 *   fields of the class then its mod superclasses, static/transient/synthetic skipped, nulls
 *   skipped, @SerializedName honoured, enums by name, nested mod objects, arrays, Lists, Sets and
 *   String-keyed Maps (element types from the field's generic signature). Output is pretty-printed
 *   with two spaces, as GsonBuilder.setPrettyPrinting() does (config files are for people to read).
 *
 * Only used when a mod value or a mod class is involved; everything else goes to the game's Gson.
 */
import type { Member } from "../classfile.ts";
import { ACC } from "../classfile.ts";
import { HostRef, JArray, JBox, JClassRef, JObject, defaultValue, type RClass } from "./values.ts";
import { JList, JMap, JStringBuilder, primitiveToString, box, construct, type VM } from "./classlib.ts";
import { JReader, JWriter } from "./vfs.ts";
import { JParamType, parseGenericType, type ReflectVM } from "./reflect.ts";

export const NOT_GSON = Symbol("not gson");

type Json = null | boolean | number | string | Json[] | { [k: string]: Json } | { $num: string };

const SKIP = ACC.STATIC | 0x80 /* transient */ | 0x1000 /* synthetic */;

function fieldsOf(rc: RClass, vm: ReflectVM): { rc: RClass; f: Member; key: string }[] {
  const out: { rc: RClass; f: Member; key: string }[] = [];
  for (let c: RClass | null | undefined = rc; c?.cf; c = c.superName ? vm.modClass?.(c.superName) : null) {
    for (const f of c.cf.fields) {
      if (f.access & SKIP) continue;
      const sn = f.annotations.find((a) => a.type === "Lcom/google/gson/annotations/SerializedName;")?.values.value;
      out.push({ rc: c, f, key: sn?.kind === "const" ? String(sn.value) : f.name });
    }
  }
  return out;
}

const isMod = (v: unknown, vm: ReflectVM): v is JObject => v instanceof JObject && !!v.cls.cf && !!vm.modClass?.(v.cls.name);

/** Whether a toJson/fromJson call involves a mod value or class (then this file handles it). */
export function involvesMod(args: unknown[], vm: ReflectVM): boolean {
  const seen = new Set<unknown>();
  const walk = (v: unknown, depth: number): boolean => {
    if (depth > 3 || seen.has(v)) return false;
    seen.add(v);
    if (isMod(v, vm)) return true;
    if (v instanceof JClassRef) return !!vm.modClass?.(v.name);
    if (v instanceof JParamType) return v.args.some((a) => walk(a, depth + 1));
    if (v instanceof JReader) return true;
    if (v instanceof JList) return v.items.slice(0, 8).some((x) => walk(x, depth + 1));
    if (v instanceof JMap) return [...v.m.values()].slice(0, 8).some((e) => walk(e[1], depth + 1));
    if (v instanceof JArray && Array.isArray(v.data)) return (v.data as unknown[]).slice(0, 8).some((x) => walk(x, depth + 1));
    return false;
  };
  return args.some((a) => walk(a, 0));
}

// ---------------------------------------------------------------------------------------------
// toJson

function toTree(v: unknown, vm: ReflectVM, depth: number): Json | undefined {
  if (depth > 64) vm.throwJava("java/lang/IllegalStateException", "Gson: nesting too deep (circular reference?)");
  if (v === null || v === undefined) return null;
  if (typeof v === "string") return v;
  if (v instanceof JBox) {
    if (v.cls === "java/lang/Boolean") return v.v === 1;
    if (v.cls === "java/lang/Character") return String.fromCharCode(v.v as number);
    const d = { "java/lang/Integer": "I", "java/lang/Long": "J", "java/lang/Short": "S", "java/lang/Byte": "B", "java/lang/Float": "F", "java/lang/Double": "D" }[v.cls];
    return d ? { $num: primitiveToString(d, v.v) } : vm.str(v);
  }
  if (v instanceof JObject) {
    if (v.fields.has("@name") && v.cls.superName === "java/lang/Enum") return String(v.fields.get("@name"));
    if (v.cls.superName && vm.modClass?.(v.cls.superName)?.superName === "java/lang/Enum" && v.fields.has("@name")) return String(v.fields.get("@name"));
    if (!isMod(v, vm)) return vm.str(v);
    const o: { [k: string]: Json } = {};
    for (const { rc, f, key } of fieldsOf(v.cls, vm)) {
      const raw = v.fields.has(`${rc.name}.${f.name}`) ? v.fields.get(`${rc.name}.${f.name}`) : defaultValue(f.desc);
      const val = f.desc.length === 1 ? toTree(box(f.desc, raw), vm, depth + 1) : toTree(raw, vm, depth + 1);
      if (val !== null && val !== undefined) o[key] = val;
    }
    return o;
  }
  // A game object: its text (an Identifier's "namespace:path"; a game enum's name, as Gson writes enums).
  if (v instanceof HostRef) {
    if (vm.gameEnumConstants?.(v.cls)) return vm.str(vm.callVirtual(v, "name", "()Ljava/lang/String;", []));
    return vm.str(v);
  }
  if (v instanceof JList) return v.items.map((x) => toTree(x, vm, depth + 1) ?? null);
  if (v instanceof JMap) {
    const o: { [k: string]: Json } = {};
    for (const [, [k, x]] of v.m) o[vm.str(k)] = toTree(x, vm, depth + 1) ?? null;
    return o;
  }
  if (v instanceof JArray) {
    const t = v.type.slice(1);
    return Array.from(v.data as ArrayLike<unknown>, (x) => (t.length === 1 ? toTree(box(t, x), vm, depth + 1) : toTree(x, vm, depth + 1)) ?? null);
  }
  // A set or other collection from the class library: iterate it.
  try {
    const it = vm.callVirtual(v, "iterator", "()Ljava/util/Iterator;", []);
    const out: Json[] = [];
    while (vm.callVirtual(it, "hasNext", "()Z", [])) out.push(toTree(vm.callVirtual(it, "next", "()Ljava/lang/Object;", []), vm, depth + 1) ?? null);
    return out;
  } catch {
    return vm.str(v);
  }
}

const HTML = new RegExp("[<>&='\\u2028\\u2029]", "g");
function quote(s: string): string {
  return JSON.stringify(s).replace(HTML, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function write(t: Json, indent: string): string {
  if (t === null) return "null";
  if (typeof t === "boolean") return t ? "true" : "false";
  if (typeof t === "number") return String(t);
  if (typeof t === "string") return quote(t);
  if (Array.isArray(t)) {
    if (!t.length) return "[]";
    const ni = indent + "  ";
    return `[\n${t.map((x) => ni + write(x, ni)).join(",\n")}\n${indent}]`;
  }
  if ("$num" in t && Object.keys(t).length === 1 && typeof t.$num === "string") return t.$num;
  const keys = Object.keys(t);
  if (!keys.length) return "{}";
  const ni = indent + "  ";
  return `{\n${keys.map((k) => `${ni}${quote(k)}: ${write((t as { [k: string]: Json })[k], ni)}`).join(",\n")}\n${indent}}`;
}

const JW = "com/google/gson/stream/JsonWriter";
const JWD = `L${JW};`;

/** A tree written into a Gson JsonWriter (the game's or one the mod made) through its own methods. */
function streamTo(w: unknown, t: Json, vm: VM, depth = 0): void {
  if (depth > 512) vm.throwJava("java/lang/IllegalStateException", "JSON nesting too deep");
  const call = (name: string, desc: string, args: unknown[] = []) => (vm.invokeVirtual ? vm.invokeVirtual(JW, name, desc, w, args) : vm.callVirtual(w, name, desc, args));
  if (t === null) call("nullValue", `()${JWD}`);
  else if (typeof t === "boolean") call("value", `(Z)${JWD}`, [t ? 1 : 0]);
  else if (typeof t === "number") {
    if (Number.isSafeInteger(t)) call("value", `(J)${JWD}`, [BigInt(t)]);
    else call("value", `(D)${JWD}`, [t]);
  } else if (typeof t === "string") call("value", `(Ljava/lang/String;)${JWD}`, [t]);
  else if (Array.isArray(t)) {
    call("beginArray", `()${JWD}`);
    for (const x of t) streamTo(w, x, vm, depth + 1);
    call("endArray", `()${JWD}`);
  } else if ("$num" in t && Object.keys(t).length === 1 && typeof t.$num === "string") call("jsonValue", `(Ljava/lang/String;)${JWD}`, [t.$num]);
  else {
    call("beginObject", `()${JWD}`);
    for (const [k, v] of Object.entries(t)) {
      call("name", `(Ljava/lang/String;)${JWD}`, [k]);
      streamTo(w, v as Json, vm, depth + 1);
    }
    call("endObject", `()${JWD}`);
  }
}

/** Gson's default output (no setPrettyPrinting): no spaces or newlines. */
function writeCompact(t: Json): string {
  if (t === null) return "null";
  if (typeof t === "boolean") return t ? "true" : "false";
  if (typeof t === "number") return String(t);
  if (typeof t === "string") return quote(t);
  if (Array.isArray(t)) return `[${t.map(writeCompact).join(",")}]`;
  if ("$num" in t && Object.keys(t).length === 1 && typeof t.$num === "string") return t.$num;
  return `{${Object.keys(t).map((k) => `${quote(k)}:${writeCompact((t as { [k: string]: Json })[k])}`).join(",")}}`;
}

// ---------------------------------------------------------------------------------------------
// fromJson

function readAll(src: unknown, vm: ReflectVM): string {
  if (typeof src === "string") return src;
  if (src instanceof JReader) {
    const s = src.text.slice(src.pos);
    src.pos = src.text.length;
    return s;
  }
  return vm.str(src);
}

const IDENTIFIER = "net/minecraft/resources/Identifier";
const NUM: Record<string, string> = { "java/lang/Integer": "I", "java/lang/Long": "J", "java/lang/Short": "S", "java/lang/Byte": "B", "java/lang/Float": "F", "java/lang/Double": "D", "java/lang/Boolean": "Z", "java/lang/Character": "C" };

/** A JSON value as the Java type `type` (a JClassRef, a JParamType, or a descriptor string). */
function fromTree(j: unknown, type: unknown, vm: ReflectVM, depth: number): unknown {
  if (depth > 64) vm.throwJava("com/google/gson/JsonSyntaxException", "nesting too deep");
  const desc = typeof type === "string" ? type : null;
  if (desc && desc.length === 1) return prim(j, desc, vm);
  const raw = type instanceof JParamType ? type.raw : type instanceof JClassRef ? type.name : desc ? (desc.startsWith("[") ? desc : desc.slice(1, -1)) : "java/lang/Object";
  const targs = type instanceof JParamType ? type.args : [];
  if (j === null || j === undefined) return null;
  if (Object.hasOwn(NUM, raw)) return box(NUM[raw], prim(j, NUM[raw], vm));
  if (raw === "java/lang/String" || raw === "java/lang/CharSequence") return typeof j === "string" ? j : JSON.stringify(j);
  if (raw.startsWith("[")) {
    const comp = raw.slice(1);
    const items = Array.isArray(j) ? j : [];
    const vals = items.map((x) => fromTree(x, comp, vm, depth + 1));
    if (comp.length === 1) {
      const arr = comp === "J" ? BigInt64Array.from(vals as bigint[]) : comp === "D" || comp === "F" ? Float64Array.from(vals as number[]) : comp === "C" ? Uint16Array.from(vals as number[]) : Int32Array.from(vals as number[]);
      return new JArray(raw, arr);
    }
    return new JArray(raw, vals);
  }
  const rc = vm.modClass?.(raw);
  if (rc?.superName === "java/lang/Enum") {
    try {
      return vm.enumValueOf(raw, String(j));
    } catch {
      return null; // Gson: unknown enum constant -> null
    }
  }
  if (rc && j && typeof j === "object" && !Array.isArray(j)) {
    if (!vm.newObject) return null;
    // Gson calls the no-arg constructor (field initializers keep their defaults for missing keys).
    const o = vm.newObject(raw, "()V", []) as JObject;
    for (const { rc: owner, f, key } of fieldsOf(rc, vm)) {
      if (!(key in (j as object))) continue;
      const ft = f.signature ? parseGenericType(f.signature)[0] : f.desc;
      const v = fromTree((j as Record<string, unknown>)[key], f.desc.length === 1 ? f.desc : ft, vm, depth + 1);
      if (v === null && f.desc.length === 1) continue;
      o.fields.set(`${owner.name}.${f.name}`, v);
    }
    return o;
  }
  // Game value types mods keep in configs: an Identifier from its "namespace:path" text (what the
  // adapters mods register for it do; Puzzle, MidnightLib), a game enum constant from its name.
  if (raw === IDENTIFIER && typeof j === "string") return vm.invokeStaticGame ? vm.invokeStaticGame(IDENTIFIER, "tryParse", `(Ljava/lang/String;)L${IDENTIFIER};`, [j]) : null;
  if (typeof j === "string" && !rc && vm.gameEnumConstants) {
    const consts = vm.gameEnumConstants(raw);
    if (consts) return consts.find((c) => vm.str(vm.callVirtual(c, "name", "()Ljava/lang/String;", [])) === j) ?? null;
  }
  if (/^java\/util\/(List|ArrayList|Collection|LinkedList|Set|HashSet|LinkedHashSet|TreeSet|SortedSet|Iterable)$/.test(raw) || raw === "java/lang/Iterable") {
    const items = (Array.isArray(j) ? j : []).map((x) => fromTree(x, targs[0] ?? "Ljava/lang/Object;", vm, depth + 1));
    if (/Set$/.test(raw)) {
      const set = construct(raw === "java/util/TreeSet" || raw === "java/util/SortedSet" ? "java/util/TreeSet" : "java/util/LinkedHashSet", "()V", [], vm);
      for (const x of items) vm.callVirtual(set, "add", "(Ljava/lang/Object;)Z", [x]);
      return set;
    }
    return vm.newList(items);
  }
  if (/^java\/util\/(Map|HashMap|LinkedHashMap|TreeMap|SortedMap)$/.test(raw)) {
    const m = new JMap();
    if (j && typeof j === "object" && !Array.isArray(j)) {
      for (const [k, x] of Object.entries(j)) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [fromTree(k, targs[0] ?? "Ljava/lang/String;", vm, depth + 1), fromTree(x, targs[1] ?? "Ljava/lang/Object;", vm, depth + 1)]);
    }
    return m;
  }
  // Object / unknown: Gson's natural mapping (numbers as Double, objects as maps, arrays as lists).
  if (typeof j === "string") return j;
  if (typeof j === "boolean") return box("Z", j ? 1 : 0);
  if (typeof j === "number") return box("D", j);
  if (Array.isArray(j)) return vm.newList(j.map((x) => fromTree(x, "Ljava/lang/Object;", vm, depth + 1)));
  const m = new JMap();
  for (const [k, x] of Object.entries(j as object)) vm.callVirtual(m, "put", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", [k, fromTree(x, "Ljava/lang/Object;", vm, depth + 1)]);
  return m;
}

function prim(j: unknown, d: string, vm: ReflectVM): unknown {
  if (d === "Z") return j === true || j === "true" ? 1 : 0;
  if (d === "C") return typeof j === "string" ? j.charCodeAt(0) || 0 : Number(j) | 0;
  const n = typeof j === "number" ? j : typeof j === "string" ? Number(j) : NaN;
  if (Number.isNaN(n)) vm.throwJava("com/google/gson/JsonSyntaxException", `Expected a number but was ${JSON.stringify(j)}`);
  if (d === "J") return BigInt(Math.trunc(n));
  if (d === "F") return Math.fround(n);
  if (d === "D") return n;
  return Math.trunc(n) | 0;
}

/** Lenient JSON (Gson accepts comments, single quotes, unquoted names): strip the common extras. */
function parseLenient(text: string, vm: ReflectVM): unknown {
  const t = text.trim();
  if (!t) return null;
  try {
    return JSON.parse(t);
  } catch {
    const cleaned = t
      .replace(/\/\*[\s\S]*?\*\//g, "")
      .replace(/(^|[^:"'])\/\/.*$/gm, "$1")
      .replace(/,(\s*[}\]])/g, "$1")
      .replace(/([{,]\s*)([A-Za-z_$][\w$]*)(\s*:)/g, '$1"$2"$3');
    try {
      return JSON.parse(cleaned);
    } catch (e) {
      vm.throwJava("com/google/gson/JsonSyntaxException", (e as Error).message);
    }
  }
}

// ---------------------------------------------------------------------------------------------

/** com.google.gson.Gson methods with mod values; NOT_GSON when the game's Gson should handle it. */
export function gsonInvoke(name: string, desc: string, args: unknown[], vm: VM, pretty = true): unknown {
  const rvm = vm as ReflectVM;
  if (name === "toJson" && !desc.startsWith("(Lcom/google/gson/JsonElement;")) {
    if (!involvesMod([args[0]], rvm)) return NOT_GSON;
    const tree = toTree(args[0], rvm, 0) ?? null;
    // toJson(Object, Type, JsonWriter): the game's JsonWriter takes the tree token by token, so its
    // own settings (indent, nulls) apply (Prickle's config files: AttributeFix, run 47446899180).
    if (desc.endsWith("Lcom/google/gson/stream/JsonWriter;)V")) {
      streamTo(args[args.length - 1], tree, vm);
      return undefined;
    }
    const text = pretty ? write(tree, "") : writeCompact(tree);
    const sink = desc.endsWith(")Ljava/lang/String;") ? null : args[args.length - 1];
    if (!sink) return text;
    if (sink instanceof JWriter) sink.buf += text;
    else if (sink instanceof JStringBuilder) sink.s += text;
    else if (vm.invokeVirtual) vm.invokeVirtual("java/lang/Appendable", "append", "(Ljava/lang/CharSequence;)Ljava/lang/Appendable;", sink, [text]);
    else vm.callVirtual(sink, "append", "(Ljava/lang/CharSequence;)Ljava/lang/Appendable;", [text]);
    return undefined;
  }
  if (name === "fromJson" && (desc.startsWith("(Ljava/lang/String;") || desc.startsWith("(Ljava/io/Reader;"))) {
    if (!involvesMod(args, rvm)) return NOT_GSON;
    const type = args[1];
    const tree = parseLenient(readAll(args[0], rvm), rvm);
    return fromTree(tree, type instanceof JClassRef || type instanceof JParamType ? type : "Ljava/lang/Object;", rvm, 0);
  }
  return NOT_GSON;
}
