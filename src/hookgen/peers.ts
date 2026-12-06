/**
 * Peers: real Java subclasses compiled into the client that stand in for mod classes extending game
 * classes (custom screens, widgets, list entries) or implementing game/Java interfaces (button
 * callbacks, Consumer, Runnable... including mod lambdas).
 *
 * A peer for "Screen" is `modlab.gen.P<n> extends Screen`: every overridable method asks the page
 * whether the mod's class overrides it (a mask fetched once per object) and, if so, calls the mod's
 * code through one JS native per method; otherwise it runs the game's own code. `s$<gid>` helpers
 * give mod code `super.m(...)`, `g$/f$` helpers its protected fields, and constructors take the
 * page's object id first. The game only ever sees an ordinary subclass instance.
 *
 * A peer key is the supertype list joined by "&": "net/minecraft/client/gui/screens/Screen",
 * "java/lang/Object&net/minecraft/client/gui/components/Button$OnPress". The first class in it is
 * the superclass (java/lang/Object when there is none); the rest are interfaces.
 */
import type { RawClass, RawMember } from "./rawclass.ts";
import { parseMethodDesc } from "../runtime/values.ts";

const ACC_PUBLIC = 0x0001, ACC_PRIVATE = 0x0002, ACC_PROTECTED = 0x0004, ACC_STATIC = 0x0008, ACC_FINAL = 0x0010;
const ACC_INTERFACE = 0x0200, ACC_ABSTRACT = 0x0400, ACC_ENUM = 0x4000;
const ACC_BRIDGE_SYNTH = 0x0040 | 0x1000;

/** Java's functional interfaces mods hand to the game (no class files for the JDK at build time). */
export const JDK_PEER_SAMS: Readonly<Record<string, { name: string; desc: string; tps?: string[]; params?: string[]; ret?: string; supers?: { name: string; args: string[] }[] }>> = {
  "java/lang/Runnable": { name: "run", desc: "()V" },
  "java/util/concurrent/Callable": { name: "call", desc: "()Ljava/lang/Object;", tps: ["V"], params: [], ret: "V" },
  "java/util/function/Consumer": { name: "accept", desc: "(Ljava/lang/Object;)V", tps: ["T"], params: ["T"], ret: "V" },
  "java/util/function/BiConsumer": { name: "accept", desc: "(Ljava/lang/Object;Ljava/lang/Object;)V", tps: ["T", "U"], params: ["T", "U"], ret: "V" },
  "java/util/function/Supplier": { name: "get", desc: "()Ljava/lang/Object;", tps: ["T"], params: [], ret: "T" },
  "java/util/function/Function": { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;", tps: ["T", "R"], params: ["T"], ret: "R" },
  "java/util/function/BiFunction": { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", tps: ["T", "U", "R"], params: ["T", "U"], ret: "R" },
  "java/util/function/UnaryOperator": { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;", tps: ["T"], params: ["T"], ret: "T", supers: [{ name: "java/util/function/Function", args: ["T", "T"] }] },
  "java/util/function/BinaryOperator": { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", tps: ["T"], params: ["T", "T"], ret: "T", supers: [{ name: "java/util/function/BiFunction", args: ["T", "T", "T"] }] },
  "java/util/function/Predicate": { name: "test", desc: "(Ljava/lang/Object;)Z", tps: ["T"], params: ["T"], ret: "Z" },
  "java/util/function/BiPredicate": { name: "test", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Z", tps: ["T", "U"], params: ["T", "U"], ret: "Z" },
  "java/util/function/BooleanSupplier": { name: "getAsBoolean", desc: "()Z" },
  "java/util/function/IntSupplier": { name: "getAsInt", desc: "()I" },
  "java/util/function/DoubleSupplier": { name: "getAsDouble", desc: "()D" },
  "java/util/function/IntConsumer": { name: "accept", desc: "(I)V" },
  "java/util/function/IntFunction": { name: "apply", desc: "(I)Ljava/lang/Object;", tps: ["R"], params: ["I"], ret: "R" },
  "java/util/function/IntPredicate": { name: "test", desc: "(I)Z" },
  "java/util/function/IntUnaryOperator": { name: "applyAsInt", desc: "(I)I" },
  "java/util/function/ToIntFunction": { name: "applyAsInt", desc: "(Ljava/lang/Object;)I", tps: ["T"], params: ["T"], ret: "I" },
  "java/util/function/ToDoubleFunction": { name: "applyAsDouble", desc: "(Ljava/lang/Object;)D", tps: ["T"], params: ["T"], ret: "D" },
  "java/util/function/DoubleConsumer": { name: "accept", desc: "(D)V" },
  "java/util/function/ObjIntConsumer": { name: "accept", desc: "(Ljava/lang/Object;I)V", tps: ["T"], params: ["T", "I"], ret: "V" },
  "java/util/Comparator": { name: "compare", desc: "(Ljava/lang/Object;Ljava/lang/Object;)I", tps: ["T"], params: ["T", "T"], ret: "I" },
};

/** A Java functional interface's method as seen with these type arguments (Consumer<Boolean>: accept(Boolean)). */
function jdkSamDesc(sam: (typeof JDK_PEER_SAMS)[string], own: Map<string, string>): string {
  if (!sam.tps) return sam.desc;
  const t = (x: string) => (sam.tps!.includes(x) ? (own.get(x) ?? "Ljava/lang/Object;") : x);
  return `(${sam.params!.map(t).join("")})${t(sam.ret!)}`;
}

/** Peers every client gets (mods' own menus), on top of what the hook list asks for. */
export const BASE_PEERS: readonly string[] = [
  // Any mod value the game only stores and hands back (a CycleButton value, a map entry, a command source).
  "java/lang/Object",
  ...Object.keys(JDK_PEER_SAMS).map((i) => `java/lang/Object&${i}`),
];

export interface PeerMethod {
  /** Index in the object's override mask (and in the page's method list). */
  k: number;
  gid: number;
  name: string;
  desc: string;
  abstract: boolean;
  final: boolean;
  /** Generic method (own type parameters): arguments that are bare type variables go through an unchecked cast. */
  generic: boolean;
  /** Per parameter: a bare type variable (`<T extends A & B> m(T)`), passed through H.u. */
  tv?: boolean[];
  /** Interface named in `I.super.m()` for a default method reached through a direct interface; null: `super.m()`. */
  via: string | null;
  /** long values don't cross the JS boundary: such methods are never routed to mod code. */
  noJs: boolean;
  /** The declared (erased) descriptor when type arguments changed it: mod bytecode may use either. */
  orig?: string;
  /** Checked exceptions the method declares (an override calling super must declare them too). */
  throws?: string[];
}

/** A method's Exceptions attribute (internal class names). */
function throwsOf(c: RawClass, m: { attrs: { name: string; data: Uint8Array }[] }): string[] | undefined {
  const a = m.attrs.find((x) => x.name === "Exceptions");
  if (!a || a.data.length < 2) return undefined;
  const n = (a.data[0] << 8) | a.data[1];
  const out: string[] = [];
  for (let i = 0; i < n; i++) out.push(c.cp.className((a.data[2 + 2 * i] << 8) | a.data[3 + 2 * i]));
  return out.length ? out : undefined;
}

export interface PeerField {
  gid: number;
  name: string;
  desc: string;
  final: boolean;
}

export interface PeerCtor {
  gid: number;
  desc: string;
  generic: boolean;
  tv?: boolean[];
}

export interface GenPeer {
  key: string;
  /** Java class name in modlab/gen, e.g. "P3". */
  cls: string;
  superName: string;
  interfaces: string[];
  /** Every supertype (classes and interfaces, transitively), for instanceof on mod objects. */
  ancestors: string[];
  methods: PeerMethod[];
  fields: PeerField[];
  ctors: PeerCtor[];
}

export interface PeerCtx {
  known(n: string): boolean;
  cls(n: string): RawClass;
  isLib(n: string): boolean;
  /** Makes a game class public (and marks it rewritten). */
  widenClass(n: string): void;
  /** Marks a game class rewritten (member access changed). */
  touch(n: string): void;
  widenTypesIn(desc: string): void;
  excluded: ReadonlySet<string>;
  report: string[];
  /** Whether a game method's code reaches classes the browser build lacks (its super helper is left out). */
  reachesMissing?: (owner: string, name: string, desc: string) => boolean;
}

const OBJECT_METHODS = new Set(["equals(Ljava/lang/Object;)Z", "hashCode()I", "toString()Ljava/lang/String;", "finalize()V", "clone()Ljava/lang/Object;"]);
const toProtected = (a: number) => (a & ~ACC_PRIVATE) | (a & ACC_PUBLIC ? 0 : ACC_PROTECTED);

// ---- Generic signatures (JVMS 4.7.9.1), just enough to substitute class type arguments.

/** Reads one type signature at s[i]; returns [erased descriptor (type variables as "T<name>;"), args of the last class segment, next index]. */
function readTypeSig(s: string, i: number): [string, string[], number] {
  const c = s[i];
  if (c === "[") {
    const [d, , j] = readTypeSig(s, i + 1);
    return [`[${d}`, [], j];
  }
  if (c === "T") {
    const j = s.indexOf(";", i);
    return [s.slice(i, j + 1), [], j + 1];
  }
  if (c !== "L") return [c, [], i + 1];
  let name = "";
  let args: string[] = [];
  i++;
  for (;;) {
    const ch = s[i];
    if (ch === "<") {
      args = [];
      i++;
      while (s[i] !== ">") {
        if (s[i] === "*") {
          args.push("Ljava/lang/Object;");
          i++;
          continue;
        }
        if (s[i] === "-") {
          const [, , j] = readTypeSig(s, i + 1);
          args.push("Ljava/lang/Object;");
          i = j;
          continue;
        }
        const [d, , j] = readTypeSig(s, s[i] === "+" ? i + 1 : i);
        args.push(d);
        i = j;
      }
      i++;
    } else if (ch === ".") {
      name += "$";
      args = [];
      i++;
    } else if (ch === ";") return [`L${name};`, args, i + 1];
    else {
      name += ch;
      i++;
    }
  }
}

/** A class Signature: its type parameter names, and its superclass and interfaces with their type arguments. */
function classSig(sig: string): { params: string[]; supers: { desc: string; args: string[] }[] } {
  let i = 0;
  const params: string[] = [];
  if (sig[0] === "<") {
    i = 1;
    while (sig[i] !== ">") {
      const colon = sig.indexOf(":", i);
      params.push(sig.slice(i, colon));
      i = colon;
      while (sig[i] === ":") {
        i++;
        if (sig[i] === ":") continue;
        if (sig[i] === ">" ) break;
        const [, , j] = readTypeSig(sig, i);
        i = j;
      }
    }
    i++;
  }
  const supers: { desc: string; args: string[] }[] = [];
  while (i < sig.length) {
    const [d, a, j] = readTypeSig(sig, i);
    supers.push({ desc: d, args: a });
    i = j;
  }
  return { params, supers };
}

/** Method Signature parameter and return types (type variables kept as "T<name>;"), and its own type parameter names. */
function methodSig(sig: string): { own: Set<string>; params: string[]; ret: string } | null {
  let i = 0;
  const own = new Set<string>();
  if (sig[0] === "<") {
    const cs = classSig(sig.slice(0, sig.indexOf(">(") + 1));
    cs.params.forEach((p) => own.add(p));
    i = sig.indexOf(">(") + 1;
  }
  if (sig[i] !== "(") return null;
  i++;
  const params: string[] = [];
  while (sig[i] !== ")") {
    const [d, , j] = readTypeSig(sig, i);
    params.push(d);
    i = j;
  }
  const [ret] = readTypeSig(sig, i + 1);
  return { own, params, ret };
}

/** For each parameter of a generic method signature: whether it is a bare type variable (`T`). */
export function typeVarParams(sig: string | null): boolean[] | null {
  if (!sig) return null;
  let i = 0;
  if (sig[0] === "<") {
    let depth = 0;
    for (; i < sig.length; i++) {
      if (sig[i] === "<") depth++;
      else if (sig[i] === ">" && --depth === 0) {
        i++;
        break;
      }
    }
  }
  if (sig[i] !== "(") return null;
  i++;
  const out: boolean[] = [];
  const skipType = (): void => {
    const c = sig[i];
    if (c === "[") {
      i++;
      skipType();
    } else if (c === "L") {
      let depth = 0;
      for (; i < sig.length; i++) {
        if (sig[i] === "<") depth++;
        else if (sig[i] === ">") depth--;
        else if (sig[i] === ";" && depth === 0) {
          i++;
          return;
        }
      }
    } else if (c === "T") i = sig.indexOf(";", i) + 1;
    else i++;
  };
  while (i < sig.length && sig[i] !== ")") {
    out.push(sig[i] === "T");
    skipType();
  }
  return out;
}

/**
 * How many type parameters a generic method declares, when none has a bound other than Object (so
 * `<Object, ...>` is a valid explicit type argument list), else null. "<T:Ljava/lang/Object;>(...)".
 */
export function unboundedTypeParams(sig: string | null): number | null {
  if (!sig || sig[0] !== "<") return null;
  let depth = 0;
  let end = 0;
  for (let i = 0; i < sig.length; i++) {
    if (sig[i] === "<") depth++;
    else if (sig[i] === ">" && --depth === 0) {
      end = i;
      break;
    }
  }
  const body = sig.slice(1, end);
  const params = body.match(/[A-Za-z_$][\w$]*:[^:]*?(?=[A-Za-z_$][\w$]*:|$)/g);
  if (!params) return null;
  // Each: "T:Ljava/lang/Object;" (class bound) or "T::Lpkg/Iface;" (interface bound: not Object)
  if (params.some((p) => p.slice(p.indexOf(":")) !== ":Ljava/lang/Object;")) return null;
  return params.length;
}

/**
 * A generic method's parameter types as Java source with type variables as Object
 * ("java.util.function.Supplier<Object>"), or null where one can't be written that way (inner
 * classes of generic classes). Primitive and array parameters come back as null entries.
 */
export function genericParamCasts(sig: string | null): (string | null)[] | null {
  if (!sig) return null;
  let i = 0;
  // The method's own type variables (they become Object, like the <Object> witness). A parameter that
  // uses any other type variable (the class's: Products.P1<F extends K1>.apply(Applicative<F, ?>, ...))
  // keeps the usual raw cast: Object may break that variable's bound (run 47593024832).
  const own = new Set([...(sig[0] === "<" ? sig.slice(1, sig.indexOf(">(") >= 0 ? sig.indexOf(">(") : sig.length) : "").matchAll(/(?:^|;|>)([A-Za-z_$][\w$]*):/g)].map((m) => m[1]));
  let foreign = false;
  if (sig[0] === "<") {
    let depth = 0;
    for (; i < sig.length; i++) {
      if (sig[i] === "<") depth++;
      else if (sig[i] === ">" && --depth === 0) {
        i++;
        break;
      }
    }
  }
  if (sig[i] !== "(") return null;
  i++;
  let ok = true;
  const ref = (): string => {
    const c = sig[i];
    if (c === "T") {
      const e = sig.indexOf(";", i);
      if (!own.has(sig.slice(i + 1, e))) foreign = true;
      i = e + 1;
      return "Object";
    }
    if (c === "[") {
      i++;
      const inner = sig[i] === "L" || sig[i] === "T" || sig[i] === "[" ? ref() : prim();
      return `${inner}[]`;
    }
    if (c !== "L") {
      ok = false;
      i++;
      return "Object";
    }
    i++;
    let name = "";
    while (sig[i] !== "<" && sig[i] !== ";") name += sig[i++];
    let args = "";
    if (sig[i] === "<") {
      i++;
      const parts: string[] = [];
      while (sig[i] !== ">") {
        if (sig[i] === "*") {
          i++;
          parts.push("?");
        } else if (sig[i] === "+") {
          i++;
          parts.push(`? extends ${ref()}`);
        } else if (sig[i] === "-") {
          i++;
          parts.push(`? super ${ref()}`);
        } else parts.push(ref());
      }
      i++;
      args = `<${parts.join(", ")}>`;
    }
    if (sig[i] === ".") ok = false; // inner class of a generic class
    while (sig[i] !== ";" && i < sig.length) i++;
    i++;
    return name.replace(/\//g, ".").replace(/\$/g, ".") + args;
  };
  const PRIM: Record<string, string> = { Z: "boolean", B: "byte", C: "char", S: "short", I: "int", J: "long", F: "float", D: "double" };
  const prim = (): string => PRIM[sig[i++]] ?? "Object";
  const out: (string | null)[] = [];
  while (i < sig.length && sig[i] !== ")") {
    if (PRIM[sig[i]]) {
      i++;
      out.push(null);
    } else if (sig[i] === "[") {
      ref();
      out.push(null);
    } else {
      foreign = false;
      const t = ref();
      out.push(foreign ? null : t);
    }
  }
  return ok ? out : null;
}

/** Other methods of that name and arity in the class (overloads a generic call could confuse). */
export function hasSameArityOverload(c: RawClass, name: string, desc: string): boolean {
  const n = parseMethodDesc(desc).params.length;
  return c.methods.filter((x) => c.memberName(x) === name && !(x.access & ACC_BRIDGE_SYNTH) && parseMethodDesc(c.memberDesc(x)).params.length === n).length > 1;
}

export function signatureOf(c: RawClass, m: RawMember): string | null {
  const a = m.attrs.find((x) => x.name === "Signature");
  if (!a || a.data.length < 2) return null;
  return c.cp.utf8((a.data[0] << 8) | a.data[1]);
}

/** Classes and interfaces a peer key names, checked: null (with a report line) if no peer can be made. */
function parseKey(key: string, ctx: PeerCtx): { superName: string; interfaces: string[] } | null {
  const parts = key.split("&").filter(Boolean);
  let superName = "java/lang/Object";
  const interfaces: string[] = [];
  for (const p of parts) {
    if (p === "java/lang/Object") continue;
    if (/\$\d/.test(p)) {
      ctx.report.push(`peer ${key}: ${p} is an anonymous/local class (skipped)`);
      return null;
    }
    if (p.startsWith("java/")) {
      if (!JDK_PEER_SAMS[p]) {
        ctx.report.push(`peer ${key}: ${p} isn't a Java interface peers support (skipped)`);
        return null;
      }
      interfaces.push(p);
      continue;
    }
    if (!ctx.known(p)) {
      ctx.report.push(`peer ${key}: ${p} is not in the game or its libraries (skipped)`);
      return null;
    }
    const c = ctx.cls(p);
    if (c.access & ACC_INTERFACE) interfaces.push(p);
    else if (superName !== "java/lang/Object") {
      ctx.report.push(`peer ${key}: two superclasses (skipped)`);
      return null;
    } else superName = p;
  }
  if (superName !== "java/lang/Object") {
    const c = ctx.cls(superName);
    if (c.access & ACC_FINAL) return (ctx.report.push(`peer ${key}: ${superName} is final (skipped)`), null);
    if (c.access & ACC_ENUM || c.superName() === "java/lang/Enum" || c.superName() === "java/lang/Record") return (ctx.report.push(`peer ${key}: ${superName} is an enum or record (skipped)`), null);
    if (ctx.isLib(superName) && !(c.access & ACC_PUBLIC)) return (ctx.report.push(`peer ${key}: library class ${superName} isn't public (skipped)`), null);
  }
  for (const i of interfaces) if (!i.startsWith("java/") && ctx.isLib(i) && !(ctx.cls(i).access & ACC_PUBLIC)) return (ctx.report.push(`peer ${key}: library interface ${i} isn't public (skipped)`), null);
  return { superName, interfaces };
}

/**
 * Works out each peer's members (and widens what Java needs to reach: package-private constructors,
 * abstract methods and fields of game classes become protected; types in signatures public).
 */
export function analyzePeers(keys: readonly string[], ctx: PeerCtx, gid: () => number): GenPeer[] {
  const out: GenPeer[] = [];
  const seenKeys = new Set<string>();
  for (const key of keys) {
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    if (ctx.excluded.has(`peer:${key}`)) {
      ctx.report.push(`peer ${key}: excluded`);
      continue;
    }
    const parsed = parseKey(key, ctx);
    if (!parsed) continue;
    const p = analyzeOne(key, parsed.superName, parsed.interfaces, ctx, gid, out.length);
    if (p) out.push(p);
  }
  return out;
}

function analyzeOne(key: string, superName: string, interfaces: string[], ctx: PeerCtx, gid: () => number, n: number): GenPeer | null {
  const ex = (s: string) => ctx.excluded.has(`peer:${key}#${s}`);
  const classChain: RawClass[] = [];
  for (let s: string | null = superName; s && s !== "java/lang/Object" && !s.startsWith("java/"); ) {
    if (!ctx.known(s)) {
      ctx.report.push(`peer ${key}: superclass ${s} not found (skipped)`);
      return null;
    }
    const c = ctx.cls(s);
    classChain.push(c);
    s = c.superName();
  }
  const ancestors = new Set<string>();
  for (const c of classChain) ancestors.add(c.name);

  // Type arguments the class chain fixes (KeyBindsList extends ContainerObjectSelectionList<KeyBindsList.Entry>):
  // inherited members are seen with those types, so the peer must use them too. A generic superclass
  // is extended raw, where everything is erased and nothing needs substituting.
  const env = new Map<string, Map<string, string>>();
  const RAW = new Map<string, string>();
  const sigAttr = (c: RawClass): string | null => {
    const a = c.attrs.find((x) => x.name === "Signature");
    return a && a.data.length >= 2 ? c.cp.utf8((a.data[0] << 8) | a.data[1]) : null;
  };
  const resolveArg = (d: string, own: Map<string, string>): string => {
    if (d.startsWith("T")) return own.get(d.slice(1, -1)) ?? "Ljava/lang/Object;";
    if (d.startsWith("[")) return `[${resolveArg(d.slice(1), own)}`;
    return d;
  };
  const rootSig = superName !== "java/lang/Object" && ctx.known(superName) ? sigAttr(ctx.cls(superName)) : null;
  if (superName !== "java/lang/Object" && !rootSig?.startsWith("<")) {
    const queue: { name: string; own: Map<string, string> }[] = [{ name: superName, own: new Map() }];
    while (queue.length) {
      const { name, own } = queue.shift()!;
      if (env.has(name) || !ctx.known(name)) continue;
      env.set(name, own);
      const cs = sigAttr(ctx.cls(name));
      if (!cs) continue;
      for (const sup of classSig(cs).supers) {
        const sn = sup.desc.slice(1, -1);
        if (!ctx.known(sn)) continue;
        const ss = sigAttr(ctx.cls(sn));
        const names = ss ? classSig(ss).params : [];
        const m = new Map<string, string>();
        names.forEach((tv, k) => m.set(tv, sup.args[k] ? resolveArg(sup.args[k], own) : "Ljava/lang/Object;"));
        queue.push({ name: sn, own: m });
      }
    }
  }
  /** A member's descriptor as seen from the peer: class type variables replaced by what the chain fixed. */
  const seenDesc = (c: RawClass, m: RawMember, desc: string, bound = env.get(c.name)): string => {
    if (!bound?.size) return desc;
    const sig = signatureOf(c, m);
    const ms = sig ? methodSig(sig) : null;
    if (!ms) return desc;
    const orig = parseMethodDesc(desc);
    if (ms.params.length !== orig.params.length) return desc;
    const sub = (gen: string, erased: string): string => {
      const tvd = gen.replace(/^\[+/, "");
      if (!tvd.startsWith("T")) return erased;
      const tv = tvd.slice(1, -1);
      if (ms.own.has(tv) || !bound.has(tv)) return erased;
      const b = bound.get(tv)!;
      return b.startsWith("T") ? erased : gen.slice(0, gen.length - tvd.length) + b;
    };
    return `(${ms.params.map((g, k) => sub(g, orig.params[k])).join("")})${sub(ms.ret, orig.ret)}`;
  };

  /** Interfaces a class or interface extends, with their type arguments resolved against `own`. */
  const superIfaces = (c: RawClass, own: Map<string, string>): { name: string; own: Map<string, string> }[] => {
    const cs = sigAttr(c);
    // A raw type's supertypes are raw too: nothing is substituted below it.
    if (!cs || own === RAW) return c.interfaceNames().map((name) => ({ name, own: own === RAW ? RAW : new Map() }));
    return classSig(cs)
      .supers.slice(1)
      .map((sup) => {
        const name = sup.desc.slice(1, -1);
        const tps = JDK_PEER_SAMS[name]?.tps ?? (ctx.known(name) ? ((x) => (x ? classSig(x).params : []))(sigAttr(ctx.cls(name))) : []);
        const m = new Map<string, string>();
        tps.forEach((tv, k) => m.set(tv, sup.args[k] ? resolveArg(sup.args[k], own) : "Ljava/lang/Object;"));
        return { name, own: m };
      });
  };

  const methods: PeerMethod[] = [];
  const byKey = new Map<string, PeerMethod>();
  /** name + parameter types: Java can't declare two methods differing only in return type. */
  const bySig = new Set<string>();
  const sigKey = (name: string, desc: string) => name + desc.slice(0, desc.indexOf(")") + 1);
  const add = (m: Omit<PeerMethod, "k" | "gid">) => {
    const mk = m.name + m.desc;
    const pm: PeerMethod = { ...m, k: methods.length, gid: gid() };
    methods.push(pm);
    byKey.set(mk, pm);
    bySig.add(sigKey(m.name, m.desc));
  };
  const skippedKeys = new Set<string>();
  const usable = (desc: string, owner: string): boolean => {
    for (const t of desc.matchAll(/L([^;]+);/g)) {
      const name = t[1];
      if (/\$\d/.test(name)) return false;
      if (name.startsWith("java/") || !ctx.known(name)) continue;
      if (ctx.isLib(name) && !(ctx.cls(name).access & ACC_PUBLIC)) {
        ctx.report.push(`peer ${key}: ${owner} member uses non-public library type ${name}`);
        return false;
      }
    }
    return true;
  };

  // Class chain: the most-derived declaration of each signature decides (final, abstract, access).
  for (const c of classChain) {
    const lib = ctx.isLib(c.name);
    for (const m of c.methods) {
      const name = c.memberName(m);
      if (name === "<init>" || name === "<clinit>" || m.access & ACC_STATIC || m.access & ACC_BRIDGE_SYNTH) continue;
      const declared = c.memberDesc(m);
      const desc = seenDesc(c, m, declared);
      const mk = name + desc;
      if (byKey.has(mk) || bySig.has(sigKey(name, desc)) || skippedKeys.has(mk) || OBJECT_METHODS.has(mk)) continue;
      if (m.access & ACC_PRIVATE) continue;
      const abstract = (m.access & ACC_ABSTRACT) !== 0;
      if (!(m.access & (ACC_PUBLIC | ACC_PROTECTED))) {
        // Package-private: invisible from modlab.gen. Abstract ones must be implemented, so they
        // become protected (game classes only).
        if (!abstract || lib) {
          if (abstract) return (ctx.report.push(`peer ${key}: abstract package-private library method ${c.name}.${mk} (skipped)`), null);
          skippedKeys.add(mk);
          continue;
        }
        m.access = toProtected(m.access);
        ctx.touch(c.name);
      }
      if (ex(mk) || !usable(desc, c.name)) {
        if (abstract) return (ctx.report.push(`peer ${key}: abstract method ${mk} can't be implemented (skipped)`), null);
        skippedKeys.add(mk);
        continue;
      }
      if (!lib) ctx.widenTypesIn(desc);
      const sig = signatureOf(c, m);
      if (!abstract && ctx.reachesMissing?.(c.name, name, declared)) {
        skippedKeys.add(mk);
        continue;
      }
      add({ name, desc, abstract, final: (m.access & ACC_FINAL) !== 0, generic: !!sig?.startsWith("<"), tv: sig?.startsWith("<") && !hasSameArityOverload(c, name, declared) ? (typeVarParams(sig) ?? undefined) : undefined, via: null, noJs: hasLong(desc), ...(desc !== declared ? { orig: declared } : {}), ...(throwsOf(c, m) ? { throws: throwsOf(c, m) } : {}) });
    }
  }

  // Interfaces: defaults and abstract methods the class chain doesn't declare.
  const ifaceQueue: { name: string; via: string | null; own: Map<string, string> }[] = [];
  const rawRoot = !!rootSig?.startsWith("<");
  for (const c of classChain) for (const x of superIfaces(c, rawRoot ? RAW : (env.get(c.name) ?? new Map()))) ifaceQueue.push({ name: x.name, via: null, own: x.own });
  // `implements I`: raw only when I is generic (its supertypes then erased); otherwise what I fixes holds.
  // A direct interface another direct supertype already extends is redundant: `I.super.m()` through it
  // is illegal when that supertype overrides m ("bad type qualifier I in default super call").
  const supersOf = (name: string, acc = new Set<string>()): Set<string> => {
    const sam = JDK_PEER_SAMS[name];
    const next = sam ? (sam.supers ?? []).map((x) => x.name) : !name.startsWith("java/") && ctx.known(name) ? ctx.cls(name).interfaceNames() : [];
    for (const n of next) if (!acc.has(n)) (acc.add(n), supersOf(n, acc));
    return acc;
  };
  const inherited = new Set<string>();
  for (const c of classChain) for (const n of c.interfaceNames()) (inherited.add(n), supersOf(n, inherited));
  for (const i of interfaces) supersOf(i, inherited);
  for (const i of interfaces) {
    if (inherited.has(i)) continue;
    ifaceQueue.push({ name: i, via: i, own: JDK_PEER_SAMS[i]?.tps || (ctx.known(i) && sigAttr(ctx.cls(i))?.startsWith("<")) ? RAW : new Map() });
  }
  const seenIface = new Set<string>();
  while (ifaceQueue.length) {
    const { name: iname, via, own } = ifaceQueue.shift()!;
    if (seenIface.has(`${iname}|${via}`)) continue;
    seenIface.add(`${iname}|${via}`);
    ancestors.add(iname);
    const sam = JDK_PEER_SAMS[iname];
    if (sam) {
      for (const sup of sam.supers ?? []) {
        const tps = JDK_PEER_SAMS[sup.name]?.tps ?? [];
        ifaceQueue.push({ name: sup.name, via, own: own === RAW ? RAW : new Map(tps.map((tv, k) => [tv, own.get(sup.args[k]) ?? "Ljava/lang/Object;"])) });
      }
      const desc = jdkSamDesc(sam, own);
      const mk = sam.name + desc;
      if (byKey.has(mk) || bySig.has(sigKey(sam.name, desc))) continue;
      if (ex(mk)) return (ctx.report.push(`peer ${key}: abstract method ${mk} can't be implemented (skipped)`), null);
      add({ name: sam.name, desc, abstract: true, final: false, generic: false, via, noJs: false });
      continue;
    }
    if (iname.startsWith("java/") || !ctx.known(iname)) continue;
    const ic = ctx.cls(iname);
    for (const x of superIfaces(ic, own)) ifaceQueue.push({ name: x.name, via, own: x.own });
    const lib = ctx.isLib(iname);
    for (const m of ic.methods) {
      const name = ic.memberName(m);
      if (name === "<clinit>" || m.access & (ACC_STATIC | ACC_PRIVATE | ACC_BRIDGE_SYNTH)) continue;
      const declared = ic.memberDesc(m);
      const desc = seenDesc(ic, m, declared, own);
      const mk = name + desc;
      if (byKey.has(mk) || bySig.has(sigKey(name, desc)) || skippedKeys.has(mk) || OBJECT_METHODS.has(mk)) continue;
      const abstract = (m.access & ACC_ABSTRACT) !== 0;
      if (ex(mk) || !usable(desc, iname)) {
        if (abstract) return (ctx.report.push(`peer ${key}: abstract method ${mk} can't be implemented (skipped)`), null);
        skippedKeys.add(mk);
        continue;
      }
      if (!lib) ctx.widenTypesIn(desc);
      const sig = signatureOf(ic, m);
      add({ name, desc, abstract, final: false, generic: !!sig?.startsWith("<"), tv: sig?.startsWith("<") && !hasSameArityOverload(ic, name, declared) ? (typeVarParams(sig) ?? undefined) : undefined, via, noJs: hasLong(desc), ...(desc !== declared ? { orig: declared } : {}), ...(throwsOf(ic, m) ? { throws: throwsOf(ic, m) } : {}) });
    }
  }
  if (superName !== "java/lang/Object") ancestors.add("java/lang/Object");

  // Fields of the class chain: the most-derived one per name.
  const fields: PeerField[] = [];
  const fieldNames = new Set<string>();
  for (const c of classChain) {
    const lib = ctx.isLib(c.name);
    for (const f of c.fields) {
      const name = c.memberName(f);
      const desc = c.memberDesc(f);
      if (f.access & (ACC_STATIC | ACC_BRIDGE_SYNTH) || fieldNames.has(name)) continue;
      fieldNames.add(name);
      if (f.access & ACC_PRIVATE || ex(`field:${name}:${desc}`)) continue;
      if (!(f.access & (ACC_PUBLIC | ACC_PROTECTED))) {
        if (lib) continue;
        f.access = toProtected(f.access);
        ctx.touch(c.name);
      }
      if (!usable(desc, c.name)) continue;
      if (!lib) ctx.widenTypesIn(desc);
      fields.push({ gid: gid(), name, desc, final: (f.access & ACC_FINAL) !== 0 });
    }
  }

  // Constructors of the superclass (Object: one no-arg constructor).
  const ctors: PeerCtor[] = [];
  if (superName === "java/lang/Object") ctors.push({ gid: gid(), desc: "()V", generic: false });
  else {
    const c = ctx.cls(superName);
    const lib = ctx.isLib(superName);
    for (const m of c.methods) {
      if (c.memberName(m) !== "<init>" || m.access & ACC_BRIDGE_SYNTH) continue;
      const desc = c.memberDesc(m);
      if (m.access & ACC_PRIVATE || ex(`<init>${desc}`) || !usable(desc, superName) || hasLong(desc)) continue;
      if (!(m.access & (ACC_PUBLIC | ACC_PROTECTED))) {
        if (lib) continue;
        m.access = toProtected(m.access);
        ctx.touch(superName);
      }
      if (!lib) ctx.widenTypesIn(desc);
      const sig = signatureOf(c, m);
      ctors.push({ gid: gid(), desc, generic: !!sig?.startsWith("<"), tv: sig?.startsWith("<") ? (typeVarParams(sig) ?? undefined) : undefined });
    }
    if (!ctors.length) return (ctx.report.push(`peer ${key}: ${superName} has no usable constructor (skipped)`), null);
    if (!lib) ctx.widenClass(superName);
  }
  for (const i of interfaces) if (!i.startsWith("java/") && !ctx.isLib(i)) ctx.widenClass(i);
  ctx.report.push(`peer ${key}: P${n}, ${methods.length} methods (${methods.filter((m) => m.abstract).length} abstract), ${fields.length} fields, ${ctors.length} constructors`);
  return { key, cls: `P${n}`, superName, interfaces, ancestors: [...ancestors], methods, fields, ctors };
}

function hasLong(desc: string): boolean {
  const s = parseMethodDesc(desc.startsWith("(") ? desc : `()${desc}`);
  return [...s.params, s.ret].includes("J");
}
