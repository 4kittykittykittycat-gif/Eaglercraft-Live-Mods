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
export const JDK_PEER_SAMS: Readonly<Record<string, { name: string; desc: string; supers?: string[] }>> = {
  "java/lang/Runnable": { name: "run", desc: "()V" },
  "java/util/concurrent/Callable": { name: "call", desc: "()Ljava/lang/Object;" },
  "java/util/function/Consumer": { name: "accept", desc: "(Ljava/lang/Object;)V" },
  "java/util/function/BiConsumer": { name: "accept", desc: "(Ljava/lang/Object;Ljava/lang/Object;)V" },
  "java/util/function/Supplier": { name: "get", desc: "()Ljava/lang/Object;" },
  "java/util/function/Function": { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;" },
  "java/util/function/BiFunction": { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;" },
  "java/util/function/UnaryOperator": { name: "apply", desc: "(Ljava/lang/Object;)Ljava/lang/Object;", supers: ["java/util/function/Function"] },
  "java/util/function/BinaryOperator": { name: "apply", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", supers: ["java/util/function/BiFunction"] },
  "java/util/function/Predicate": { name: "test", desc: "(Ljava/lang/Object;)Z" },
  "java/util/function/BiPredicate": { name: "test", desc: "(Ljava/lang/Object;Ljava/lang/Object;)Z" },
  "java/util/function/BooleanSupplier": { name: "getAsBoolean", desc: "()Z" },
  "java/util/function/IntSupplier": { name: "getAsInt", desc: "()I" },
  "java/util/function/DoubleSupplier": { name: "getAsDouble", desc: "()D" },
  "java/util/function/IntConsumer": { name: "accept", desc: "(I)V" },
  "java/util/function/IntFunction": { name: "apply", desc: "(I)Ljava/lang/Object;" },
  "java/util/function/IntPredicate": { name: "test", desc: "(I)Z" },
  "java/util/function/IntUnaryOperator": { name: "applyAsInt", desc: "(I)I" },
  "java/util/function/ToIntFunction": { name: "applyAsInt", desc: "(Ljava/lang/Object;)I" },
  "java/util/function/ToDoubleFunction": { name: "applyAsDouble", desc: "(Ljava/lang/Object;)D" },
  "java/util/function/DoubleConsumer": { name: "accept", desc: "(D)V" },
  "java/util/function/ObjIntConsumer": { name: "accept", desc: "(Ljava/lang/Object;I)V" },
  "java/util/Comparator": { name: "compare", desc: "(Ljava/lang/Object;Ljava/lang/Object;)I" },
};

/** Peers every client gets (mods' own menus), on top of what the hook list asks for. */
export const BASE_PEERS: readonly string[] = [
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
  /** Generic method (own type parameters): arguments to super calls go through an unchecked cast. */
  generic: boolean;
  /** Interface named in `I.super.m()` for a default method reached through a direct interface; null: `super.m()`. */
  via: string | null;
  /** long values don't cross the JS boundary: such methods are never routed to mod code. */
  noJs: boolean;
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
}

const OBJECT_METHODS = new Set(["equals(Ljava/lang/Object;)Z", "hashCode()I", "toString()Ljava/lang/String;", "finalize()V", "clone()Ljava/lang/Object;"]);
const toProtected = (a: number) => (a & ~ACC_PRIVATE) | (a & ACC_PUBLIC ? 0 : ACC_PROTECTED);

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
  const ifaceQueue: { name: string; via: string | null }[] = [];
  for (const c of classChain) for (const i of c.interfaceNames()) ifaceQueue.push({ name: i, via: null });
  for (const i of interfaces) ifaceQueue.push({ name: i, via: i });

  const methods: PeerMethod[] = [];
  const byKey = new Map<string, PeerMethod>();
  const add = (m: Omit<PeerMethod, "k" | "gid">) => {
    const mk = m.name + m.desc;
    const pm: PeerMethod = { ...m, k: methods.length, gid: gid() };
    methods.push(pm);
    byKey.set(mk, pm);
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
      const desc = c.memberDesc(m);
      const mk = name + desc;
      if (name === "<init>" || name === "<clinit>" || m.access & ACC_STATIC || m.access & ACC_BRIDGE_SYNTH) continue;
      if (byKey.has(mk) || skippedKeys.has(mk) || OBJECT_METHODS.has(mk)) continue;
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
      add({ name, desc, abstract, final: (m.access & ACC_FINAL) !== 0, generic: !!sig?.startsWith("<"), via: null, noJs: hasLong(desc) });
    }
  }

  // Interfaces: defaults and abstract methods the class chain doesn't declare.
  const seenIface = new Set<string>();
  while (ifaceQueue.length) {
    const { name: iname, via } = ifaceQueue.shift()!;
    if (seenIface.has(`${iname}|${via}`)) continue;
    seenIface.add(`${iname}|${via}`);
    ancestors.add(iname);
    const sam = JDK_PEER_SAMS[iname];
    if (sam) {
      for (const s of sam.supers ?? []) ifaceQueue.push({ name: s, via });
      const mk = sam.name + sam.desc;
      if (!byKey.has(mk)) add({ name: sam.name, desc: sam.desc, abstract: true, final: false, generic: false, via, noJs: false });
      continue;
    }
    if (iname.startsWith("java/") || !ctx.known(iname)) continue;
    const ic = ctx.cls(iname);
    for (const s of ic.interfaceNames()) ifaceQueue.push({ name: s, via });
    const lib = ctx.isLib(iname);
    for (const m of ic.methods) {
      const name = ic.memberName(m);
      const desc = ic.memberDesc(m);
      const mk = name + desc;
      if (name === "<clinit>" || m.access & (ACC_STATIC | ACC_PRIVATE | ACC_BRIDGE_SYNTH)) continue;
      if (byKey.has(mk) || skippedKeys.has(mk) || OBJECT_METHODS.has(mk)) continue;
      const abstract = (m.access & ACC_ABSTRACT) !== 0;
      if (ex(mk) || !usable(desc, iname)) {
        if (abstract) return (ctx.report.push(`peer ${key}: abstract method ${mk} can't be implemented (skipped)`), null);
        skippedKeys.add(mk);
        continue;
      }
      if (!lib) ctx.widenTypesIn(desc);
      const sig = signatureOf(ic, m);
      add({ name, desc, abstract, final: false, generic: !!sig?.startsWith("<"), via, noJs: hasLong(desc) });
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
      ctors.push({ gid: gid(), desc, generic: !!signatureOf(c, m)?.startsWith("<") });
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
