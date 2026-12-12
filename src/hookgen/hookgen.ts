/**
 * Hook generator: compiled game classes + hook declarations -> hooked classes + generated Java glue.
 *
 *   per hooked method M:   M is renamed M$vanilla (body untouched apart from call-site/constant edits)
 *                          and a new branch-free M is added that calls Hooks.m<k>(this, args...)
 *   HEAD/RETURN/TAIL/ARG/METHOD hooks live in the generated Hooks.m<k> (Java source)
 *   INVOKE hooks:          the call instruction becomes invokestatic Hooks.c<id>(receiver, args...)
 *   CONSTANT hooks:        the constant load is followed by invokestatic Hooks.k<id>(value)
 *   bridge members:        made public, exported through Exports.b<n>/g<n>/s<n>
 *
 * The generated Java (javagen.ts) is compiled against the hooked classes, then TeaVM builds both.
 * Nothing here needs ASM: frames stay valid because edits are stack-neutral and branch-free (see code.ts).
 */
import { FormatError } from "../errors.ts";
import { parseMethodDesc, isWide } from "../runtime/values.ts";
import { callShape, isCallSite, parseTarget, type HookDecl, type HookLocal, type HookTable } from "../runtime/hooktable.ts";
import { frameLocals, frameOffsets, instructions, insnLength, loadLocal, localAccess, storeLocal, localVariables, readCode, rewriteCode, slotsOf, writeCode, type CodeAttr, type Edits, type LocalVar } from "./code.ts";
import { ByteWriter, RawClass, type RawMember } from "./rawclass.ts";
import { analyzePeers, BASE_PEERS, hasSameArityOverload, genericParamCasts, signatureOf, typeVarParams, unboundedTypeParams, type GenPeer } from "./peers.ts";
import { generateJava, type GenEntry, type GenMethod, type GenBridge } from "./javagen.ts";

export const GEN_PKG = "modlab/gen";
export const HOOKS = `${GEN_PKG}/Hooks`;

const ACC_PUBLIC = 0x0001, ACC_PRIVATE = 0x0002, ACC_PROTECTED = 0x0004, ACC_STATIC = 0x0008, ACC_FINAL = 0x0010;
const ACC_SYNCHRONIZED = 0x0020, ACC_NATIVE = 0x0100, ACC_INTERFACE = 0x0200, ACC_ABSTRACT = 0x0400;
const ACC_BRIDGE_SYNTH = 0x0040 | 0x1000; // compiler bridge methods / synthetic members
const toPublic = (a: number) => (a & ~(ACC_PRIVATE | ACC_PROTECTED)) | ACC_PUBLIC;

export { BRIDGE_DENY } from "../owners.ts";
import { BRIDGE_DENY } from "../owners.ts";

/**
 * Library members the browser build can't link (run 47658441432: TeaVM "class not found"): the desktop
 * narrator library, and Guava calls into JDK classes TeaVM's class library lacks.
 */
const NOT_IN_BROWSER: readonly RegExp[] = [/com\/mojang\/text2speech\//, /^com\/google\/common\/collect\/Queues\.newPriorityBlockingQueue/];

/** Arguments a generated JS call may carry beyond its own (TeaVM Wasm GC: 32 in all). */
const MAX_JS_ARGS = 29;
const argCount = (desc: string): number => {
  try {
    return parseMethodDesc(desc).params.length;
  } catch {
    return 0;
  }
};

/** Anonymous and local classes (Foo$1, Foo$1Local): generated Java can't name them. */
export const unnamable = (s: string): boolean => /\$\d/.test(s);

export interface GenOptions {
  backend: "teavm" | "jvm";
  /** Hand-written class (internal name) whose public static methods are re-exported from Exports. */
  entry?: string;
  /** Emit TeaVM @JSExport on Exports (only valid when Exports is TeaVM's main class). Default true. */
  jsExports?: boolean;
  /**
   * Skip (and report) hooks and bridge members that don't resolve against these classes, instead of
   * failing. For bulk lists (census hook points, members real mods use). Default false.
   */
  lenient?: boolean;
  /** Bridge members to leave out ("owner.name(desc)" / "owner.name:desc"), e.g. ones Java can't call. */
  excludeBridge?: ReadonlySet<string>;
  /**
   * The game's library classes (Gson, Guava, JOML, ...), read only: their public members can be
   * bridged (and inherited ones found), but they are never rewritten or widened.
   */
  libs?: ReadonlyMap<string, Uint8Array>;
}

export interface PeerJson {
  super: string;
  interfaces: string[];
  ancestors: string[];
  /** Constructor descriptor -> export (object id, ...args) -> handle. */
  ctors: Record<string, string>;
  /** In mask order. `sup`: export calling the game's own implementation (super.m). */
  methods: { name: string; desc: string; abstract?: boolean; js?: false; sup?: string; orig?: string }[];
  /** "name:desc" -> exports. */
  fields: Record<string, { get: string; set?: string }>;
}

export interface BridgeJson {
  methods: Record<string, string>;
  fields: Record<string, { get: string; set?: string }>;
  /** Peer key ("Super&Iface...") -> its exports (peers.ts). */
  peers?: Record<string, PeerJson>;
  /** Constructors: "owner.<init>(desc)V" -> exported name (returns a handle). */
  ctors?: Record<string, string>;
}

export interface GenResult {
  /** Every input class, hooked ones rewritten. Internal name -> bytes. */
  classes: Map<string, Uint8Array>;
  /** Generated Java sources: relative path -> text. */
  sources: Map<string, string>;
  table: HookTable;
  bridge: BridgeJson;
  report: string[];
}

export function generateHooks(input: Map<string, Uint8Array>, decl: HookTable, opts: GenOptions): GenResult {
  const report: string[] = [];
  // Hooks javac rejected in an earlier attempt (hook-classes.sh writes "hook:<id>"): left out.
  const droppedHooks = new Set([...(opts.excludeBridge ?? [])].filter((x) => x.startsWith("hook:")).map((x) => Number(x.slice(5))));
  if (droppedHooks.size) {
    for (const h of decl.hooks) if (droppedHooks.has(h.id)) report.push(`hook ${h.id} (${h.owner}.${h.method} @${h.at}): excluded (Java can't compile it)`);
    decl = { ...decl, hooks: decl.hooks.filter((h) => !droppedHooks.has(h.id)) };
  }
  const parsed = new Map<string, RawClass>();
  const libs = opts.libs ?? new Map<string, Uint8Array>();
  const isLib = (name: string) => !input.has(name) && libs.has(name);
  const known = (name: string) => input.has(name) || libs.has(name);
  const cls = (name: string): RawClass => {
    let c = parsed.get(name);
    if (!c) {
      const b = input.get(name) ?? libs.get(name);
      if (!b) throw new FormatError("HOOKGEN", `class ${name} is not in the input`);
      parsed.set(name, (c = RawClass.read(b)));
    }
    return c;
  };
  // Hooks, Java hooks and widening only ever touch the game's own classes, never library classes.
  const gameCls = (name: string): RawClass => {
    if (!input.has(name)) throw new FormatError("HOOKGEN", `class ${name} is not in the input${libs.has(name) ? " (it's a library class: those are never rewritten)" : ""}`);
    return cls(name);
  };
  // Desktop code the browser build doesn't have (Eaglercraft replaces OpenGL): a bridged or peer
  // method whose code reaches it would fail the client build (run 47053636002: GlStateManager -> GL33C).
  const MISSING_IN_BROWSER = /^org\/lwjgl\/opengl\//;
  // Only the method's own code (no calls followed): for hooks, where a wider walk could drop hooks the
  // game reaches anyway (Minecraft.tick...), which link fine.
  const directlyMissing = (owner: string, name: string, desc: string): boolean => {
    try {
      if (!input.has(owner)) return false;
      const c = cls(owner);
      const codeAttr = c.findMethod(name, desc)?.attrs.find((a) => a.name === "Code");
      if (!codeAttr) return false;
      const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
      for (const pc of instructions(code.code)) {
        const op = code.code[pc];
        const idx = (code.code[pc + 1] << 8) | code.code[pc + 2];
        if ((op === 0xbb || op === 0xc0 || op === 0xc1) && MISSING_IN_BROWSER.test(c.cp.className(idx))) return true;
        if (op >= 0xb2 && op <= 0xb9 && MISSING_IN_BROWSER.test(c.cp.memberRef(idx).owner)) return true;
      }
    } catch {}
    return false;
  };
  const reachMemo = new Map<string, boolean>();
  const reachesMissing = (owner: string, name: string, desc: string, depth = 0): boolean => {
    const key = `${owner}.${name}${desc}`;
    const memo = reachMemo.get(key);
    if (memo !== undefined) return memo;
    reachMemo.set(key, false); // cycles: assume fine until shown otherwise
    let bad = false;
    try {
      if (input.has(owner)) {
        const c = cls(owner);
        const m = c.findMethod(name, desc);
        const codeAttr = m?.attrs.find((a) => a.name === "Code");
        if (codeAttr) {
          const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
          for (const pc of instructions(code.code)) {
            const op = code.code[pc];
            if (op === 0xbb || op === 0xc0 || op === 0xc1) {
              if (MISSING_IN_BROWSER.test(c.cp.className((code.code[pc + 1] << 8) | code.code[pc + 2]))) bad = true;
            } else if (op >= 0xb2 && op <= 0xb9) {
              const ref = c.cp.memberRef((code.code[pc + 1] << 8) | code.code[pc + 2]);
              if (MISSING_IN_BROWSER.test(ref.owner)) bad = true;
              else if (op >= 0xb6 && depth < 4 && input.has(ref.owner) && !ref.owner.startsWith("java/")) bad = reachesMissing(ref.owner, ref.name, ref.desc, depth + 1);
            }
            if (bad) break;
          }
        }
      }
    } catch {
      bad = false;
    }
    reachMemo.set(key, bad);
    return bad;
  };
  const touched = new Set<string>();
  const ids = new Set<number>();
  for (const h of decl.hooks) {
    if (ids.has(h.id)) throw new FormatError("HOOKGEN", `duplicate hook id ${h.id}`);
    ids.add(h.id);
  }
  // Name-only declarations ("tick" instead of "tick()V") are resolved against the real classes, so a
  // hook list can be written before anyone has the exact descriptors. Ambiguity is an error, never a guess.
  const lenient = opts.lenient ?? false;
  const skip = (what: string, err: unknown) => {
    if (!lenient) throw err;
    report.push(`skipped ${what}: ${(err as Error).message}`);
  };
  // Mixin's "<init>" means every constructor: one hook each (extra ids after the list's own).
  let extraId = Math.max(-1, ...decl.hooks.map((h) => h.id)) + 1;
  const declaredKeys = new Set(decl.hooks.filter((h) => h.method.includes("(")).map((h) => `${h.owner} ${h.method} ${h.at}`));
  decl = {
    ...decl,
    hooks: decl.hooks.flatMap((h) => {
      try {
        if (unnamable(h.owner) || unnamable(h.method) || (h.target && unnamable(h.target))) throw new FormatError("HOOKGEN", `${h.owner}: anonymous/local classes can't be named in Java`);
        // "name*" (Mixin's quantifier): every method of that name, at any position; "<init>*": every constructor.
        if (!h.method.includes("(") && h.method.length > 1 && h.method.endsWith("*") && !h.method.slice(0, -1).includes("*")) {
          const name = h.method.slice(0, -1);
          if (known(h.owner) && !isLib(h.owner)) {
            const c = gameCls(h.owner);
            const all = c.methods.filter((m) => c.memberName(m) === name && !(m.access & ACC_BRIDGE_SYNTH)).map((m) => c.memberDesc(m));
            if (!all.length) throw new FormatError("HOOKGEN", `${h.owner}.${h.method}: no method named ${name}`);
            const fresh = all.filter((d) => !declaredKeys.has(`${h.owner} ${name}${d} ${h.at}`));
            report.push(`hook ${h.id}: ${h.owner}.${h.method}: ${all.length} method(s) named ${name}, one hook each (${fresh.length} new)`);
            return fresh.map((d, i) => resolveHookDecl({ ...h, id: i === 0 ? h.id : extraId++, method: `${name}${d}` }, gameCls, report));
          }
          h = { ...h, method: name };
        }
        if (h.method === "<init>" && known(h.owner) && !isLib(h.owner)) {
          const c = gameCls(h.owner);
          const ctors = c.methods.filter((m) => c.memberName(m) === "<init>").map((m) => c.memberDesc(m));
          if (ctors.length > 1) return ctors.map((d, i) => ({ ...h, id: i === 0 ? h.id : extraId++, method: `<init>${d}` }));
        }
        // A name without a descriptor that has overloads, at HEAD/RETURN/TAIL: one hook each; the runtime
        // binds a mod's handler to the overload its parameters fit (hooktable.ts matchHooks).
        if (!h.method.includes("(") && (h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL") && known(h.owner) && !isLib(h.owner)) {
          const c = gameCls(h.owner);
          const all = c.methods.filter((m) => c.memberName(m) === h.method && !(m.access & ACC_BRIDGE_SYNTH)).map((m) => c.memberDesc(m));
          if (all.length > 1) {
            // Overloads another hook of the list already covers (same position) keep that hook.
            const fresh = all.filter((d) => !declaredKeys.has(`${h.owner} ${h.method}${d} ${h.at}`));
            report.push(`hook ${h.id}: ${h.owner}.${h.method} has ${all.length} overloads: one hook each (${fresh.length} new)`);
            return fresh.map((d, i) => ({ ...h, id: i === 0 ? h.id : extraId++, method: `${h.method}${d}` }));
          }
        }
        return [resolveHookDecl(h, gameCls, report)];
      } catch (e) {
        skip(`hook ${h.id} (${h.owner}.${h.method} @${h.at})`, e);
        return [];
      }
    }),
  };
  const javaHooks = (decl.javaHooks ?? []).map((j) => {
    if (j.at !== "HEAD" && j.at !== "TAIL" && j.at !== "RETURN") throw new FormatError("HOOKGEN", `java hook ${j.owner}.${j.method}: only HEAD/TAIL/RETURN`);
    const r = resolveHookDecl({ id: -1, owner: j.owner, method: j.method, at: j.at }, gameCls, report);
    return { owner: r.owner, method: r.method, at: j.at, call: j.call, modifyReturn: j.modifyReturn, cancel: j.cancel };
  });

  // A hook whose original (the hooked method, or the call it wraps) reaches desktop-only code gets
  // exported to the page, so the browser link would pull that code in and fail (run 47633581462:
  // GlStateManager._glBindFramebuffer -> GL33C via a call-site hook's original). Left out.
  decl = {
    ...decl,
    hooks: decl.hooks.filter((h) => {
      const m = h.method.includes("(") ? h.method : null;
      const site = isCallSite(h.at) && h.target ? (() => { try { return callShape(h); } catch { return null; } })() : null;
      const bad = (m && directlyMissing(h.owner, m.slice(0, m.indexOf("(")), m.slice(m.indexOf("(")))) || (site && h.at === "INVOKE" && directlyMissing(site.owner, site.name, site.desc));
      if (bad) report.push(`hook ${h.id} (${h.owner}.${h.method} @${h.at}${h.target ? ` ${h.target}` : ""}): left out (reaches desktop-only code the browser build doesn't have)`);
      // TeaVM's Wasm GC JS calls take at most 32 arguments (run 47642008630: "Index 33 out of bounds for
      // length 32" in WasmGCJSFunctions); a hook passes the id, the receiver and the arguments (plus locals).
      const wide = (m ? argCount(m.slice(m.indexOf("("))) : 0) + (site ? argCount(site.desc) : 0) + (Array.isArray(h.locals) ? h.locals.length : 0) > MAX_JS_ARGS;
      if (wide && !bad) report.push(`hook ${h.id} (${h.owner}.${h.method} @${h.at}): left out (too many arguments for a JS call)`);
      return !bad && !wide;
    }),
  };
  // Group hooks by method.
  const byMethod = new Map<string, HookDecl[]>();
  for (const h of decl.hooks) {
    const k = `${h.owner}.${h.method}`;
    (byMethod.get(k) ?? byMethod.set(k, []).get(k)!).push(h);
  }
  const javaByMethod = new Map<string, { at: "HEAD" | "TAIL" | "RETURN"; call: string; modifyReturn?: boolean; cancel?: boolean }[]>();
  for (const j of javaHooks) {
    const k = `${j.owner}.${j.method}`;
    if (!byMethod.has(k)) byMethod.set(k, []);
    (javaByMethod.get(k) ?? javaByMethod.set(k, []).get(k)!).push({ at: j.at, call: j.call, modifyReturn: j.modifyReturn, cancel: j.cancel });
  }

  const methods: GenMethod[] = [];
  const resolved: HookDecl[] = [];
  let k = 0;
  for (const [key, declared] of byMethod) {
    const owner = key.slice(0, key.indexOf("."));
    const full = key.slice(key.indexOf(".") + 1);
    const name = full.slice(0, full.indexOf("("));
    const desc = full.slice(full.indexOf("("));
    const java = javaByMethod.get(key);
    let c: RawClass, m: RawMember;
    try {
      c = gameCls(owner);
      const found = c.findMethod(name, desc);
      if (!found) throw new FormatError("HOOKGEN", `${key}: method not found`);
      m = found;
      if (name === "<clinit>") throw new FormatError("HOOKGEN", `${key}: hooks in static initializers aren't supported yet`);
      if (m.access & (ACC_ABSTRACT | ACC_NATIVE)) throw new FormatError("HOOKGEN", `${key}: abstract or native method has no body to hook`);
      if (c.findMethod(`${name}$vanilla`, desc)) throw new FormatError("HOOKGEN", `${key}: ${name}$vanilla already exists`);
    } catch (e) {
      skip(`method ${key} (hooks ${declared.map((h) => h.id).join(",")})`, e);
      continue;
    }
    const isStatic = (m.access & ACC_STATIC) !== 0;

    // Constructors can't be renamed: TAIL/RETURN hooks become a call to Hooks.t<k>(this, args...)
    // right before each `return` (the object is fully constructed there). Other positions: not yet.
    if (name === "<init>") {
      // TAIL/RETURN: before each return (the object is fully constructed). CTOR_HEAD: right after the
      // constructor's own super()/this() call (fields set by initializers may not be set yet).
      const tails: HookDecl[] = [];
      const heads: HookDecl[] = [];
      for (const h of declared) {
        if (h.at === "TAIL" || h.at === "RETURN") tails.push({ ...h, static: false, modifyReturn: undefined, cancellable: false });
        else if (h.at === "CTOR_HEAD") heads.push({ ...h, static: false, modifyReturn: undefined, cancellable: false });
        else skip(`hook ${h.id} (${key} @${h.at})`, new FormatError("HOOKGEN", `${key}: only TAIL/RETURN/CTOR_HEAD hooks in constructors`));
      }
      if (!tails.length && !heads.length) continue;
      try {
        const codeAttr = m.attrs.find((a) => a.name === "Code")!;
        const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
        const params = parseMethodDesc(desc).params;
        const loads: number[] = [0x2a];
        let slot = 1;
        for (const p of params) {
          if (slot > 255) throw new FormatError("HOOKGEN", `${key}: too many constructor parameters`);
          loads.push(p === "J" ? 0x16 : p === "F" ? 0x17 : p === "D" ? 0x18 : p.length === 1 ? 0x15 : 0x19, slot);
          slot += isWide(p) ? 2 : 1;
        }
        const edits: Edits = new Map();
        const parts: string[] = [];
        if (heads.length) {
          const pc = delegateCall(c, code.code);
          if (pc < 0) throw new FormatError("HOOKGEN", `${key}: no super()/this() call found for CTOR_HEAD`);
          const index = k++;
          const call = invokestatic(c, HOOKS, `t${index}`, `(L${owner};${params.join("")})V`);
          // The delegate call stays; the hook call goes right after it.
          const len = 3;
          const e = new Uint8Array(len + loads.length + call.length);
          e.set(code.code.subarray(pc, pc + len));
          e.set(loads, len);
          e.set(call, len + loads.length);
          edits.set(pc, e);
          resolved.push(...heads);
          methods.push({ index, owner, name, desc, vanilla: "", isStatic: false, hooks: heads, sites: [], ctor: true });
          parts.push(...heads.map((h) => `${h.id}:${h.at}`));
        }
        if (tails.length) {
          const index = k++;
          const call = invokestatic(c, HOOKS, `t${index}`, `(L${owner};${params.join("")})V`);
          let n = 0;
          for (const pc of instructions(code.code)) {
            if (code.code[pc] !== 0xb1) continue;
            const e = new Uint8Array(loads.length + call.length + 1);
            e.set(loads);
            e.set(call, loads.length);
            e[e.length - 1] = 0xb1;
            edits.set(pc, e);
            n++;
          }
          if (!n) throw new FormatError("HOOKGEN", `${key}: no return instruction`);
          resolved.push(...tails);
          methods.push({ index, owner, name, desc, vanilla: "", isStatic: false, hooks: tails, sites: [], ctor: true });
          parts.push(...tails.map((h) => `${h.id}:${h.at}`));
        }
        code.maxStack = Math.max(code.maxStack, slot);
        codeAttr.data = writeCode(rewriteCode(code, edits, c.cp));
        c.access = toPublic(c.access);
        touched.add(owner);
        report.push(`hooked ${owner}.${name}${desc}: ${parts.join(" ")} (constructor)`);
      } catch (e) {
        skip(`method ${key} (constructor hooks)`, e);
      }
      continue;
    }

    // Body edits: call sites and constants, in the method's own code. A site that can't be found
    // drops only that hook (lenient).
    const codeAttr = m.attrs.find((a) => a.name === "Code")!;
    const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
    const edits: Edits = new Map();
    const sites: GenMethod["sites"] = [];
    const kept: HookDecl[] = [];
    const widen: { owner: string; name: string; desc: string }[] = [];
    const fieldWiden: { owner: string; name: string; put: boolean }[] = [];
    let lvtMemo: LocalVar[] | null = null;
    const lvt = () => (lvtMemo ??= localVariables(code, (i) => c.cp.utf8(i)));
    let framesMemo: { offset: number; locals: (string | null)[] }[] | null = null;
    const frames = () => {
      if (framesMemo) return framesMemo;
      const init: (string | null)[] = isStatic ? [] : [`L${owner};`];
      for (const p of parseMethodDesc(desc).params) init.push(p === "Z" || p === "B" || p === "C" || p === "S" ? "I" : p);
      return (framesMemo = frameLocals(code, (i) => c.cp.className(i), init));
    };
    /**
     * Locals at pc (not `this`), in slot order: what @Local / locals capture can pick from. Named ones
     * from the local variable table; others (compiler-made, like a for-each loop's iterator) from the
     * last stack map frame, when nothing stored to that slot since (as Mixin sees them).
     */
    const localsAt = (pc: number): HookLocal[] => {
      const bySlot = new Map<number, HookLocal>();
      for (const v of lvt()) if (v.start <= pc && pc < v.start + v.length && !(v.slot === 0 && !isStatic) && !bySlot.has(v.slot)) bySlot.set(v.slot, { slot: v.slot, desc: v.desc, name: v.name });
      const fr = frames().filter((f) => f.offset <= pc).at(-1);
      if (fr) {
        const stored = new Set<number>();
        for (const q of instructions(code.code)) {
          if (q < fr.offset || q >= pc) continue;
          const acc = localAccess(code.code, q);
          if (acc?.store) {
            stored.add(acc.slot);
            if (acc.kind === "J" || acc.kind === "D") stored.add(acc.slot + 1);
          }
        }
        for (const [slot, d] of slotsOf(fr.locals)) {
          if (slot === 0 && !isStatic) continue;
          if (bySlot.has(slot) || stored.has(slot)) continue;
          // A wide local's second slot can't hold another local.
          if ([...bySlot.values()].some((l) => (l.desc === "J" || l.desc === "D") && l.slot + 1 === slot)) continue;
          bySlot.set(slot, { slot, desc: d });
        }
      }
      return [...bySlot.values()].sort((a, b) => a.slot - b.slot).slice(0, 16);
    };
    const loads = (ls: HookLocal[]) => {
      const parts = ls.map((l) => loadLocal(l.desc, l.slot));
      const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
      let o = 0;
      for (const p of parts) {
        out.set(p, o);
        o += p.length;
      }
      return out;
    };
    const concat = (...xs: Uint8Array[]) => {
      const out = new Uint8Array(xs.reduce((n, x) => n + x.length, 0));
      let o = 0;
      for (const x of xs) {
        out.set(x, o);
        o += x.length;
      }
      return out;
    };
    let extraStack = 0;
    for (const h of declared) {
      const out: HookDecl = { ...h, static: isStatic };
      try {
        if (h.at === "INVOKE" || h.at === "FIELD" || h.at === "NEW") {
          // A call site: the instruction becomes invokestatic Hooks.c<id>(receiver?, args..., locals...).
          let pc: number, itf = false;
          let shape: { owner: string; name: string; desc: string; static: boolean };
          const nops: number[] = [];
          if (h.at === "INVOKE") {
            const site = findCallSite(c, code.code, h);
            pc = site.pc;
            itf = site.opcode === 0xb9;
            out.targetStatic = site.opcode === 0xb8;
            shape = callShape(out);
            widen.push(parseTarget(h.target!));
          } else if (h.at === "FIELD") {
            const site = findFieldSite(c, code.code, h);
            pc = site.pc;
            out.targetStatic = site.opcode === 0xb2 || site.opcode === 0xb3;
            out.fieldOp = site.opcode === 0xb4 || site.opcode === 0xb2 ? "get" : "put";
            shape = callShape(out);
            fieldWiden.push({ owner: shape.owner, name: shape.name, put: out.fieldOp === "put" });
          } else {
            const site = findNewSite(c, code, h);
            pc = site.initPc;
            nops.push(site.newPc, site.dupPc);
            out.target = `L${site.owner};<init>${site.desc}`;
            out.targetStatic = true;
            shape = callShape(out);
            widen.push({ owner: site.owner, name: "<init>", desc: site.desc });
          }
          if (edits.has(pc) || nops.some((n) => edits.has(n))) throw new FormatError("HOOKGEN", `hook ${h.id}: site already hooked by another id`);
          const sig = parseMethodDesc(shape.desc);
          // With the official method's locals (decl-from-refs), only those are passed: locals only
          // this client's patched code has are never asked for, and cost a crossing each call.
          const official = h.officialLocals?.length ? new Set(h.officialLocals.map((o) => o.name)) : null;
          // (Unnamed locals, like a for-each iterator, are "" on both sides.)
          const ls = h.locals === true ? localsAt(pc).filter((l) => !official || official.has(l.name ?? "")) : [];
          if (h.locals === true) out.locals = ls;
          const helperDesc = `(${shape.static ? "" : `L${shape.owner};`}${sig.params.join("")}${ls.map((l) => l.desc).join("")})${sig.ret}`;
          edits.set(pc, concat(loads(ls), invokestatic(c, HOOKS, `c${h.id}`, helperDesc)));
          for (const n of nops) edits.set(n, new Uint8Array(insnLength(code.code, n)));
          extraStack = Math.max(extraStack, ls.reduce((k, l) => k + (l.desc === "J" || l.desc === "D" ? 2 : 1), 0));
          sites.push({ kind: "call", hook: out, targetOwner: shape.owner, targetName: shape.name, targetDesc: shape.desc, targetStatic: shape.static, targetItf: itf, ...(out.fieldOp ? { field: out.fieldOp } : {}), ...(h.at === "NEW" ? { isNew: true } : {}), ...(ls.length ? { locals: ls.map((l) => l.desc) } : {}) });
        } else if (h.at === "STORE" || h.at === "LOAD") {
          // @ModifyVariable: the value stored (before the store) or loaded (after the load) goes through Hooks.k<id>(v).
          const site = findLocalSite(code, h, lvt(), h.at === "STORE");
          if (edits.has(site.pc)) throw new FormatError("HOOKGEN", `hook ${h.id}: local access already hooked by another id`);
          out.local = site.local;
          out.locals = undefined;
          const tail = invokestatic(c, HOOKS, `k${h.id}`, `(${site.local.desc})${site.local.desc}`);
          const orig = code.code.subarray(site.pc, site.pc + insnLength(code.code, site.pc));
          edits.set(site.pc, h.at === "STORE" ? concat(tail, orig) : concat(orig, tail));
          sites.push({ kind: "const", hook: out, constType: site.local.desc });
        } else if (h.at === "VAR") {
          // @ModifyVariable at a call, a field access or a return: the local in scope there goes through
          // Hooks.k<id>(v) right before that instruction (INVOKE_ASSIGN: right after the call's result
          // is stored), as Mixin does: load, hook, store back.
          const v = h.varAt ?? fail(h, "VAR hook without a position");
          let anchor: number;
          let after = false;
          if (v === "INVOKE" || v === "INVOKE_ASSIGN") {
            anchor = findCallSite(c, code.code, { ...h, at: "INVOKE" }).pc;
            if (v === "INVOKE_ASSIGN") {
              const pcs = instructions(code.code);
              const next = pcs.find((q) => q > anchor && localAccess(code.code, q)?.store);
              if (next === undefined) fail(h, "no store after the call (INVOKE_ASSIGN)");
              anchor = next!;
              after = true;
            }
          } else if (v === "FIELD") anchor = findFieldSite(c, code.code, { ...h, at: "FIELD" }).pc;
          else {
            const rets = instructions(code.code).filter((q) => code.code[q] >= 0xac && code.code[q] <= 0xb1);
            if (!rets.length) fail(h, "no return instruction");
            anchor = v === "TAIL" ? rets[rets.length - 1] : (rets[h.ordinal ?? 0] ?? fail(h, `return #${h.ordinal ?? 0} not found`));
          }
          const at = after ? anchor + insnLength(code.code, anchor) : anchor;
          const local = varLocalAt(lvt(), at, h) ?? fail(h, `local ${h.local?.name ?? h.local?.desc ?? "?"} not in scope at the ${v} site`);
          out.local = local;
          out.locals = undefined;
          const mod = concat(loadLocal(local.desc, local.slot), invokestatic(c, HOOKS, `k${h.id}`, `(${local.desc})${local.desc}`), storeLocal(local.desc, local.slot));
          const prev = edits.get(anchor) ?? code.code.subarray(anchor, anchor + insnLength(code.code, anchor));
          edits.set(anchor, after ? concat(prev, mod) : concat(mod, prev));
          extraStack = Math.max(extraStack, local.desc === "J" || local.desc === "D" ? 2 : 1);
          sites.push({ kind: "const", hook: out, constType: local.desc });
        } else if (h.at === "CONSTANT") {
          const site = findConstant(c, code.code, h);
          if (edits.has(site.pc)) throw new FormatError("HOOKGEN", `hook ${h.id}: constant already hooked by another id`);
          const tail = invokestatic(c, HOOKS, `k${h.id}`, `(${site.type})${site.type}`);
          const orig = code.code.subarray(site.pc, site.pc + insnLength(code.code, site.pc));
          const e = new Uint8Array(orig.length + tail.length);
          e.set(orig);
          e.set(tail, orig.length);
          edits.set(site.pc, e);
          sites.push({ kind: "const", hook: out, constType: site.type });
        } else if (h.at === "ARG") {
          const p = parseMethodDesc(desc).params;
          if (h.param === undefined || h.param < 0 || h.param >= p.length) throw new FormatError("HOOKGEN", `${key}: ARG hook ${h.id} has no parameter ${h.param}`);
        }
        kept.push(out);
      } catch (e) {
        skip(`hook ${h.id} (${key} @${h.at})`, e);
      }
    }
    if (!kept.length && !java?.length) continue;
    try {
      code.maxStack += extraStack;
      if (edits.size) codeAttr.data = writeCode(rewriteCode(code, edits, c.cp));
    } catch (e) {
      skip(`method ${key} (code rewrite)`, e);
      continue;
    }
    for (const t of widen) widenTarget(t, cls, input, touched);
    for (const f of fieldWiden) widenField(f, cls, input, touched);
    resolved.push(...kept);
    const index = k++;

    // Rename the original and add the stub.
    // Numbered per hooked method: a subclass whose override is hooked too gets its own copy instead of
    // overriding this one. With one name for both, Player.tick$vanilla's super.tick() went to
    // LivingEntity's hook, whose this.tick$vanilla() dispatched back to Player's: endless recursion,
    // the stack overflow right after a player joined (runs 47407398521, 47429283748; no mods needed).
    const vanilla = `${name}$vanilla${index}`;
    const stub: RawMember = {
      access: m.access,
      nameIdx: m.nameIdx,
      descIdx: m.descIdx,
      attrs: [{ name: "Code", nameIdx: c.cp.addUtf8("Code"), data: stubCode(c, owner, isStatic, desc, `m${index}`) }, ...m.attrs.filter((a) => a.name !== "Code")],
    };
    m.nameIdx = c.cp.addUtf8(vanilla);
    m.access = toPublic(m.access) & ~ACC_SYNCHRONIZED;
    c.methods.push(stub);
    c.access = toPublic(c.access);
    touched.add(owner);
    methods.push({ index, owner, name, desc, vanilla, isStatic, hooks: kept, sites, java });
    report.push(`hooked ${owner}.${name}${desc}: ${[...kept.map((h) => `${h.id}:${h.at}`), ...(java ?? []).map((j) => `java:${j.at}->${j.call}`)].join(" ")}`);
  }

  // Bridge: make listed members reachable and export them.
  const bridgeList: GenBridge[] = [];
  const bridge: BridgeJson = { methods: {}, fields: {} };
  let n = 0;
  // Members may be declared in a superclass or interface of the class mods name (player.getFoodData()
  // is declared in Player). The bridge key keeps the owner the mod's bytecode uses.
  const ancestors = (name: string): RawClass[] => {
    const out: RawClass[] = [];
    const seen = new Set<string>();
    const walk = (n: string | null) => {
      if (!n || seen.has(n) || !known(n)) return;
      seen.add(n);
      const c = cls(n);
      out.push(c);
      walk(c.superName());
      for (const i of c.interfaceNames()) walk(i);
    };
    walk(name);
    return out;
  };
  const findMember = (owner: string, name: string, desc: string, isMethod: boolean) => {
    for (const c of ancestors(owner)) {
      const mem = (isMethod ? c.methods : c.fields).find((x) => c.memberName(x) === name && c.memberDesc(x) === desc);
      if (mem) return { c, mem };
    }
    return null;
  };
  const excluded = opts.excludeBridge ?? new Set<string>();
  const bridgedKeys = new Map<string, string[]>();
  // Types in a bridged member's descriptor appear in the generated Java (casts): game classes among
  // them are made public too (nested ones also in InnerClasses, below).
  const widenTypesIn = (desc: string) => {
    for (const m of desc.matchAll(/L([^;]+);/g)) {
      const t = m[1];
      if (!input.has(t)) continue;
      const c = cls(t);
      if ((c.access & ACC_PUBLIC) && !t.includes("$")) continue;
      c.access = toPublic(c.access);
      touched.add(t);
    }
  };
  // Types in hooked methods' and call targets' descriptors appear in Hooks.java (helper signatures,
  // casts): open them up too (private nested types such as ChatComponent.LineConsumer, Hud.ContextualInfo).
  for (const h of resolved) {
    widenTypesIn(h.method.slice(h.method.indexOf("(")));
    if (h.target) widenTypesIn(h.target);
  }
  for (const [owner, members] of Object.entries(decl.classes)) {
    if (unnamable(owner)) {
      report.push(`bridge: ${owner} is an anonymous/local class Java can't name (skipped)`);
      continue;
    }
    if (!known(owner)) {
      report.push(`bridge: ${owner} is not in the input or the libraries (skipped)`);
      continue;
    }
    const c = cls(owner);
    if (isLib(owner)) {
      if (!(c.access & ACC_PUBLIC)) {
        report.push(`bridge: library class ${owner} isn't public (skipped)`);
        continue;
      }
    } else {
      c.access = toPublic(c.access);
      touched.add(owner);
    }
    let keys: string[];
    try {
      keys = expandMembers(c, owner, members, report, (k) => {
        const isMethod = k.includes("(");
        return isMethod ? ancestors(owner).flatMap((a) => a.methods.filter((x) => a.memberName(x) === k.slice(0, k.indexOf("("))).map((x) => `${a.memberName(x)}${a.memberDesc(x)}`)) : [];
      }, lenient);
    } catch (e) {
      skip(`bridge class ${owner}`, e);
      continue;
    }
    for (const key of keys) {
      if (excluded.has(`${owner}.${key}`)) {
        report.push(`bridge ${owner}.${key}: excluded`);
        continue;
      }
      if (BRIDGE_DENY.some((re) => re.test(`${owner}.${key}`))) {
        report.push(`bridge ${owner}.${key}: denied (safety: never exposed to mods)`);
        continue;
      }
      if (NOT_IN_BROWSER.some((re) => re.test(`${owner}.${key}`))) {
        report.push(`bridge ${owner}.${key}: left out (desktop-only library code the browser build doesn't have)`);
        continue;
      }
      const isMethod = key.includes("(");
      const name = isMethod ? key.slice(0, key.indexOf("(")) : key.slice(0, key.indexOf(":"));
      const desc = isMethod ? key.slice(key.indexOf("(")) : key.slice(key.indexOf(":") + 1);
      if (name === "<clinit>") continue;
      // A malformed key (a descriptor cut off in a log line, run 49024177721: "updateSimulation(I")
      // skips that one member; it used to throw out of generateHooks and fail the whole build.
      if (isMethod) {
        try { parseMethodDesc(desc); } catch (e) { skip(`bridge member ${owner}.${key}`, e); continue; }
      } else if (!/^\[*([ZBCSIJFD]|L[^;]+;)$/.test(desc)) {
        report.push(`bridge ${owner}.${key}: malformed field descriptor (skipped)`);
        continue;
      }
      if (isMethod && argCount(desc) > MAX_JS_ARGS) {
        report.push(`bridge ${owner}.${key}: too many arguments for a JS call (skipped)`);
        continue;
      }
      if (unnamable(desc)) {
        report.push(`bridge ${owner}.${key}: uses an anonymous/local class Java can't name (skipped)`);
        continue;
      }
      if (name === "<init>") {
        // `new Owner(...)` from mod code: only the class's own constructors, of a concrete class.
        const ctor = c.methods.find((x) => c.memberName(x) === "<init>" && c.memberDesc(x) === desc);
        if (!ctor) {
          skip(`bridge member ${owner}.${key}`, new FormatError("HOOKGEN", `constructor ${owner}.${key} not found`));
          continue;
        }
        if (c.access & (ACC_ABSTRACT | ACC_INTERFACE)) {
          report.push(`bridge ${owner}.${key}: abstract class or interface, can't be constructed (skipped)`);
          continue;
        }
        if (isLib(owner) && !(ctor.access & ACC_PUBLIC)) {
          report.push(`bridge ${owner}.${key}: library constructor isn't public (skipped)`);
          continue;
        }
        if (!isLib(owner)) ctor.access = toPublic(ctor.access);
        const id = n++;
        (bridgedKeys.get(owner) ?? bridgedKeys.set(owner, []).get(owner)!).push(key);
        (bridge.ctors ??= {})[`${owner}.${key}`] = `n${id}`;
        widenTypesIn(desc);
        bridgeList.push({ kind: "ctor", id, owner, name, desc, isStatic: true });
        continue;
      }
      const found = findMember(owner, name, desc, isMethod);
      if (!found && isMethod && !c.methods.some((x) => c.memberName(x) === name && c.memberDesc(x) === desc)) {
        // Not declared in the game or its libraries: inherited from Java itself (Enum.ordinal,
        // Iterable.iterator, Object.equals, List.size on a Guava list...). javac checks the call; the
        // build's retry loop drops it if it doesn't compile.
        const id = n++;
        (bridgedKeys.get(owner) ?? bridgedKeys.set(owner, []).get(owner)!).push(key);
        bridge.methods[`${owner}.${key}`] = `b${id}`;
        // A Java generic method a game class fixes the types of (ListTag.add(Object) is add(Tag)
        // there): the one same-name, same-arity method the game declares gives the argument types.
        const arity = parseMethodDesc(desc).params.length;
        const same = ancestors(owner).flatMap((a) => a.methods.filter((x) => a.memberName(x) === name && !(x.access & ACC_BRIDGE_SYNTH) && parseMethodDesc(a.memberDesc(x)).params.length === arity).map((x) => a.memberDesc(x)));
        const castDesc = new Set(same).size === 1 && same[0] !== desc ? same[0] : undefined;
        bridgeList.push({ kind: "method", id, owner, name, desc, isStatic: false, ...(castDesc ? { castDesc } : {}) });
        widenTypesIn(castDesc ?? desc);
        report.push(`bridge ${owner}.${key}: not declared in game or library classes; assumed inherited from Java (javac checks)${castDesc ? `; arguments as ${castDesc}` : ""}`);
        continue;
      }
      if (!found) {
        skip(`bridge member ${owner}.${key}`, new FormatError("HOOKGEN", `bridge member ${owner}.${key} not found`));
        continue;
      }
      if (isMethod && reachesMissing(found.c.name, name, desc)) {
        report.push(`bridge ${owner}.${key}: reaches desktop OpenGL the browser build doesn't have (skipped)`);
        continue;
      }
      // Make the member (and its declaring class) reachable from the generated package. A hooked
      // method keeps its public stub; widening applies to the stub (same name) as well. Library
      // classes are never rewritten: only their public members of public classes can be bridged.
      const d = found.c;
      if (isLib(d.name)) {
        if (!(found.mem.access & ACC_PUBLIC) || !(d.access & ACC_PUBLIC)) {
          report.push(`bridge ${owner}.${key}: library member isn't public (skipped)`);
          continue;
        }
      } else {
        d.access = toPublic(d.access);
        touched.add(d.name);
        for (const x of isMethod ? d.methods : d.fields) if (d.memberName(x) === name && d.memberDesc(x) === desc) x.access = toPublic(x.access);
      }
      const isStatic = (found.mem.access & ACC_STATIC) !== 0;
      widenTypesIn(desc);
      const id = n++;
      (bridgedKeys.get(owner) ?? bridgedKeys.set(owner, []).get(owner)!).push(key);
      // Called through the declaring class (a raw generic ancestor keeps the erased signature mods use).
      const decl = found.c.name !== owner && !unnamable(found.c.name) ? found.c.name : undefined;
      if (isMethod) {
        bridge.methods[`${owner}.${key}`] = `b${id}`;
        const gsig = signatureOf(found.c, found.mem);
        // Bare type-variable arguments go through H.u (intersection bounds), unless an overload of the
        // same arity would make that ambiguous: then plain casts pick the right one.
        // A compiler bridge method (ListTag.add(Object) for add(Tag)): Java can't call it by its erased
        // types; the one real method of that name and arity gives the argument types (cast).
        if (found.mem.access & 0x0040) {
          const arity = parseMethodDesc(desc).params.length;
          const real = [...new Set(found.c.methods.filter((x) => found.c.memberName(x) === name && !(x.access & ACC_BRIDGE_SYNTH) && parseMethodDesc(found.c.memberDesc(x)).params.length === arity).map((x) => found.c.memberDesc(x)))];
          const castDesc = real.length === 1 ? real[0] : undefined;
          if (castDesc) widenTypesIn(castDesc);
          bridgeList.push({ kind: "method", id, owner, name, desc, isStatic, ...(castDesc ? { castDesc } : {}), ...(decl ? { decl } : {}) });
          report.push(`bridge ${owner}.${key}: a compiler bridge method${castDesc ? `; arguments as ${castDesc}` : ""}`);
          continue;
        }
        const overloaded = hasSameArityOverload(found.c, name, desc);
        const tv = gsig?.startsWith("<") && !overloaded ? (typeVarParams(gsig) ?? undefined) : undefined;
        const witness = gsig?.startsWith("<") && overloaded ? (unboundedTypeParams(gsig) ?? undefined) : undefined;
        const gcasts = witness ? (genericParamCasts(gsig) ?? undefined) : undefined;
        bridgeList.push({ kind: "method", id, owner, name, desc, isStatic, generic: !!gsig?.startsWith("<"), tv, ...(witness ? { witness } : {}), ...(gcasts ? { gcasts } : {}), ...(decl ? { decl } : {}) });
      } else {
        // Instance fields of game classes lose `final` so mods can set them, as Mixin's @Mutable
        // accessors do (run e37f941: Cloth Config replaces Button.onPress). Statics and library fields keep it.
        if ((found.mem.access & ACC_FINAL) && !(found.mem.access & ACC_STATIC) && !isLib(d.name)) {
          for (const x of d.fields) if (d.memberName(x) === name && d.memberDesc(x) === desc) x.access &= ~ACC_FINAL;
          touched.add(d.name);
        }
        const final = (found.mem.access & ACC_FINAL) !== 0;
        bridge.fields[`${owner}.${key}`] = final ? { get: `g${id}` } : { get: `g${id}`, set: `s${id}` };
        bridgeList.push({ kind: "field", id, owner, name, desc, isStatic, final });
      }
    }
  }

  // Java library members on game-owned objects: no class files needed, the generated Java casts
  // the object to the library type (List, Map, Iterator, ...) and calls it.
  for (const [owner, members] of Object.entries(decl.jdk ?? {})) {
    if (!/^java\/(util|lang)\//.test(owner)) {
      skip(`jdk bridge ${owner}`, new FormatError("HOOKGEN", `jdk bridge owner ${owner} must be in java/util or java/lang`));
      continue;
    }
    for (const key of members) {
      const i = key.indexOf("(");
      if (i <= 0) {
        skip(`jdk bridge ${owner}.${key}`, new FormatError("HOOKGEN", `jdk bridge member ${owner}.${key} needs a full descriptor`));
        continue;
      }
      if (excluded.has(`${owner}.${key}`)) {
        report.push(`bridge ${owner}.${key}: excluded`);
        continue;
      }
      const id = n++;
      bridge.methods[`${owner}.${key}`] = `b${id}`;
      bridgeList.push({ kind: "method", id, owner, name: key.slice(0, i), desc: key.slice(i), isStatic: false });
    }
  }

  // Peers: subclasses compiled into the client for mod classes extending game classes (peers.ts).
  let peerGid = 0;
  // Functional game interfaces that bridged methods take (Button.OnPress, CycleButton.OnValueChange...):
  // mods pass lambdas there, so each gets a peer.
  const OBJ = new Set(["equals(Ljava/lang/Object;)Z", "hashCode()I", "toString()Ljava/lang/String;"]);
  const functional = (name: string): boolean => {
    if (name.startsWith("java/") || !known(name) || !(cls(name).access & ACC_INTERFACE)) return false;
    const abstract = new Set<string>();
    const seen = new Set<string>();
    const walk = (n: string) => {
      if (seen.has(n) || !known(n)) return;
      seen.add(n);
      const c = cls(n);
      for (const m of c.methods) if (m.access & ACC_ABSTRACT && !(m.access & ACC_STATIC) && !OBJ.has(c.memberName(m) + c.memberDesc(m))) abstract.add(c.memberName(m) + c.memberDesc(m));
      c.interfaceNames().forEach(walk);
    };
    walk(name);
    return abstract.size === 1;
  };
  // Mods' access wideners: "extendable" game classes and methods lose `final` (and classes become
  // public), so peers can extend them, as Fabric Loader does at class load.
  const extendableDone: string[] = [];
  const unfinalNested = new Set<string>();
  for (const e of decl.extendable ?? []) {
    const [kind, owner, name, desc] = e.split(" ");
    if (!input.has(owner)) {
      report.push(`extendable ${e}: not a game class here (skipped)`);
      continue;
    }
    const c = cls(owner);
    if (kind === "class") {
      c.access = toPublic(c.access) & ~ACC_FINAL;
      if (owner.includes("$")) unfinalNested.add(owner);
      touched.add(owner);
      extendableDone.push(e);
    } else if (kind === "method") {
      for (const m of c.methods) {
        if (c.memberName(m) !== name || c.memberDesc(m) !== desc || m.access & (ACC_PRIVATE | ACC_STATIC)) continue;
        m.access &= ~ACC_FINAL;
        touched.add(owner);
        extendableDone.push(e);
      }
    }
  }
  if (extendableDone.length) report.push(`extendable (access wideners): ${extendableDone.length} class(es)/method(s)`);
  const autoPeers = new Set<string>();
  for (const b of bridgeList) {
    if (b.kind === "field") continue;
    for (const t of parseMethodDesc(b.desc).params) if (t.startsWith("L") && functional(t.slice(1, -1))) autoPeers.add(`java/lang/Object&${t.slice(1, -1)}`);
  }
  if (autoPeers.size) report.push(`peers for functional interfaces bridged methods take: ${autoPeers.size}`);
  const peers: GenPeer[] = analyzePeers(
    [...BASE_PEERS, ...(decl.peers ?? []), ...autoPeers],
    {
      known,
      cls,
      isLib,
      widenClass: (name) => {
        if (isLib(name)) return;
        const c = cls(name);
        c.access = toPublic(c.access);
        touched.add(name);
      },
      touch: (name) => void touched.add(name),
      widenTypesIn,
      excluded,
      report,
      reachesMissing,
    },
    () => peerGid++,
  );
  if (peers.length) {
    bridge.peers = {};
    for (const p of peers) {
      bridge.peers[p.key] = {
        super: p.superName,
        interfaces: p.interfaces,
        ancestors: p.ancestors,
        ctors: Object.fromEntries(p.ctors.map((c) => [c.desc, `pn${c.gid}`])),
        methods: p.methods.map((m) => ({ name: m.name, desc: m.desc, ...(m.orig ? { orig: m.orig } : {}), ...(m.abstract ? { abstract: true } : {}), ...(m.noJs ? { js: false as const } : {}), ...(m.abstract || m.noJs ? {} : { sup: `ps${m.gid}` }) })),
        fields: Object.fromEntries(p.fields.filter((f) => f.desc !== "J").map((f) => [`${f.name}:${f.desc}`, f.final ? { get: `pg${f.gid}` } : { get: `pg${f.gid}`, set: `pf${f.gid}` }])),
      };
    }
  }

  // Widen-only members: public, no bridge (for Java compiled into the client).
  for (const [owner, members] of Object.entries(decl.widen ?? {})) {
    const c = gameCls(owner);
    c.access = toPublic(c.access);
    touched.add(owner);
    for (const key of expandMembers(c, owner, members, report)) {
      const isMethod = key.includes("(");
      const name = isMethod ? key.slice(0, key.indexOf("(")) : key.slice(0, key.indexOf(":"));
      const desc = isMethod ? key.slice(key.indexOf("(")) : key.slice(key.indexOf(":") + 1);
      for (const x of isMethod ? c.methods : c.fields) if (c.memberName(x) === name && c.memberDesc(x) === desc) x.access = toPublic(x.access);
    }
  }

  // A nested class made public must also be public in the InnerClasses attributes (javac reads a
  // nested class's access from there): in its own class file and its outer class's.
  const nestedWidened = [...touched].filter((n) => n.includes("$") && input.has(n));
  if (nestedWidened.length) {
    const names = new Set(nestedWidened);
    for (const n of nestedWidened) {
      const outer = n.slice(0, n.lastIndexOf("$"));
      if (input.has(outer)) touched.add(outer);
    }
    for (const n of touched) widenInnerClassEntries(cls(n), names, unfinalNested);
  }
  const classes = new Map(input);
  for (const name of touched) classes.set(name, parsed.get(name)!.write());
  // Every hooked class is a valid mixin target, even with no bridge members.
  const tableClasses: Record<string, string[]> = {};
  for (const owner of Object.keys(decl.classes)) if (known(owner)) tableClasses[owner] = bridgedKeys.get(owner) ?? [];
  for (const h of resolved) tableClasses[h.owner] ??= [];
  const { javaHooks: _j, widen: _w, jdk: _k, peers: _p, ...publicDecl } = decl;
  const { extendable: _x, ...rest } = publicDecl;
  const table: HookTable = { ...rest, classes: tableClasses, hooks: resolved.sort((a, b) => a.id - b.id), ...(peers.length ? { peers: peers.map((p) => p.key) } : {}), ...(extendableDone.length ? { extendable: [...new Set(extendableDone)] } : {}) };
  const maxId = Math.max(-1, ...decl.hooks.map((h) => h.id));
  let entry: GenEntry | undefined;
  if (opts.entry) {
    const e = cls(opts.entry);
    entry = {
      name: opts.entry,
      methods: e.methods.filter((m) => (m.access & (ACC_PUBLIC | ACC_STATIC)) === (ACC_PUBLIC | ACC_STATIC)).map((m) => ({ name: e.memberName(m), desc: e.memberDesc(m) })),
    };
  }
  return { classes, sources: generateJava(methods, bridgeList, maxId + 1, opts.backend, entry, opts.jsExports ?? true, peers), table, bridge, report };
}

// ---------------------------------------------------------------------------------------------

/** Fills in a missing descriptor of a hooked method (and of an INVOKE target) from the class itself. */
function resolveHookDecl(h: HookDecl, cls: (n: string) => RawClass, report: string[]): HookDecl {
  const out = { ...h };
  const c = cls(h.owner);
  if (!h.method.includes("(")) {
    const all = c.methods.map((m) => ({ name: c.memberName(m), desc: c.memberDesc(m), access: m.access })).filter((m) => m.name === h.method && !(m.access & ACC_BRIDGE_SYNTH));
    if (all.length !== 1) {
      const names = [...new Set(c.methods.map((m) => c.memberName(m)))].sort().join(", ");
      throw new FormatError("HOOKGEN", all.length ? `${h.owner}.${h.method}: ${all.length} overloads (${all.map((m) => m.desc).join(" | ")}); give the descriptor` : `${h.owner}.${h.method}: no such method; methods: ${names}`);
    }
    out.method = `${h.method}${all[0].desc}`;
    report.push(`resolved hook ${h.id}: ${h.owner}.${out.method}`);
  }
  if (h.at === "ARG" && h.param === undefined && h.argType) {
    const ps = parseMethodDesc(out.method.slice(out.method.indexOf("("))).params;
    const i = ps.indexOf(h.argType);
    if (i < 0) throw new FormatError("HOOKGEN", `${h.owner}.${out.method}: no parameter of type ${h.argType} for ARG hook ${h.id}`);
    out.param = i;
  }
  if (h.at === "INVOKE" && h.target && !h.target.includes("(")) {
    // "Lowner;name": take the descriptor from the calls of that name inside the hooked method.
    const semi = h.target.indexOf(";");
    const towner = h.target.slice(1, semi), tname = h.target.slice(semi + 1);
    const name = out.method.slice(0, out.method.indexOf("(")), desc = out.method.slice(out.method.indexOf("("));
    const m = c.findMethod(name, desc);
    if (!m) throw new FormatError("HOOKGEN", `${h.owner}.${out.method}: method not found`);
    const code = readCode(m.attrs.find((a) => a.name === "Code")!.data, (r) => c.readAttrs(r));
    const descs = new Set<string>();
    for (const pc of instructions(code.code)) {
      const op = code.code[pc];
      if (op < 0xb6 || op > 0xb9) continue;
      const ref = c.cp.memberRef((code.code[pc + 1] << 8) | code.code[pc + 2]);
      if (ref.owner === towner && ref.name === tname) descs.add(ref.desc);
    }
    if (descs.size !== 1) throw new FormatError("HOOKGEN", `hook ${h.id}: ${descs.size} different calls to ${towner}.${tname} in ${h.owner}.${out.method} (${[...descs].join(" | ")}); give the descriptor`);
    out.target = `L${towner};${tname}${[...descs][0]}`;
    report.push(`resolved hook ${h.id} target: ${out.target}`);
  }
  return out;
}

/** Bridge entries may be bare names: "font" or "drawString" expands to the field and every overload of that name. */
function expandMembers(c: RawClass, owner: string, members: string[], report: string[], inherited?: (key: string) => string[], lenient = false): string[] {
  const out: string[] = [];
  // Enum constants first, so the table lists them in declaration (ordinal) order.
  for (const key of [...members].sort((a, b) => Number(b === "<enumconstants>") - Number(a === "<enumconstants>"))) {
    if (key === "<enumconstants>") {
      // Every constant of a game enum, in declaration order (Class.getEnumConstants on game enums).
      if (!(c.access & 0x4000)) continue;
      const consts = c.fields.filter((f) => f.access & 0x4000).map((f) => `${c.memberName(f)}:${c.memberDesc(f)}`);
      report.push(`bridge ${owner}: ${consts.length} enum constants`);
      out.push(...consts);
      continue;
    }
    if (key.includes("(") || key.includes(":")) {
      out.push(key);
      continue;
    }
    let found = [
      ...c.methods.filter((m) => c.memberName(m) === key && !(m.access & ACC_BRIDGE_SYNTH)).map((m) => `${key}${c.memberDesc(m)}`),
      ...c.fields.filter((f) => c.memberName(f) === key).map((f) => `${key}:${c.memberDesc(f)}`),
    ];
    if (!found.length && inherited) found = [...new Set(inherited(`${key}(`))];
    if (!found.length) {
      if (lenient) {
        report.push(`skipped bridge member ${owner}.${key}: not found`);
        continue;
      }
      throw new FormatError("HOOKGEN", `bridge member ${owner}.${key} not found`);
    }
    report.push(`bridge ${owner}.${key} -> ${found.join(", ")}`);
    out.push(...found);
  }
  return [...new Set(out)];
}

function invokestatic(c: RawClass, owner: string, name: string, desc: string): Uint8Array {
  const idx = c.cp.addMethodRef(owner, name, desc);
  return new Uint8Array([0xb8, idx >> 8, idx & 0xff]);
}

/** The new method body: load this + args, call Hooks.m<k>, return. Straight-line, so no StackMapTable. */
function stubCode(c: RawClass, owner: string, isStatic: boolean, desc: string, helper: string): Uint8Array {
  const sig = parseMethodDesc(desc);
  const helperDesc = `(${isStatic ? "" : `L${owner};`}${sig.params.join("")})${sig.ret}`;
  const w = new ByteWriter();
  let slot = 0;
  const load = (op: number) => {
    if (slot <= 255) {
      w.u1(op);
      w.u1(slot);
    } else {
      w.u1(0xc4);
      w.u1(op);
      w.u2(slot);
    }
  };
  if (!isStatic) load(0x19), slot++;
  for (const p of sig.params) {
    load(p === "J" ? 0x16 : p === "F" ? 0x17 : p === "D" ? 0x18 : p.length === 1 ? 0x15 : 0x19);
    slot += isWide(p) ? 2 : 1;
  }
  const ref = c.cp.addMethodRef(HOOKS, helper, helperDesc);
  w.u1(0xb8);
  w.u2(ref);
  const r = sig.ret;
  w.u1(r === "V" ? 0xb1 : r === "J" ? 0xad : r === "F" ? 0xae : r === "D" ? 0xaf : r.length === 1 ? 0xac : 0xb0);
  const code = w.bytes();
  const out = new ByteWriter();
  out.u2(Math.max(slot, isWide(r) ? 2 : 1)); // max_stack: all args are on the stack at once
  out.u2(slot); // max_locals
  out.u4(code.length);
  out.raw(code);
  out.u2(0); // exception table
  out.u2(0); // attributes
  return out.bytes();
}

/**
 * A constructor's own super()/this() call: the first invokespecial <init> not paired with a `new`
 * before it (arguments can create objects: those `new`s are matched first).
 */
function delegateCall(c: RawClass, code: Uint8Array): number {
  let pending = 0;
  for (const pc of instructions(code)) {
    const op = code[pc];
    if (op === 0xbb) pending++;
    else if (op === 0xb7) {
      const ref = c.cp.memberRef((code[pc + 1] << 8) | code[pc + 2]);
      if (ref.name !== "<init>") continue;
      if (pending === 0) return pc;
      pending--;
    }
  }
  return -1;
}

function countSites(code: Uint8Array, match: (pc: number) => boolean): number {
  let n = 0;
  for (const pc of instructions(code)) if (match(pc)) n++;
  return n;
}

/** A hook lowered from a MixinExtras expression with unmatched context: only where its site is the method's only one. */
function onlySite(h: HookDecl, n: number): void {
  if (n > 1) throw new FormatError("HOOKGEN", `hook ${h.id}: from a MixinExtras expression: ${n} such sites in ${h.owner}.${h.method}, and the expression's context (which picks one) isn't matched`);
}

function findCallSite(c: RawClass, code: Uint8Array, h: HookDecl): { pc: number; opcode: number } {
  const t = parseTarget(h.target!);
  let seen = 0;
  let prev = -1;
  for (const pc of instructions(code)) {
    const before = prev;
    prev = pc;
    const op = code[pc];
    if (op < 0xb6 || op > 0xb9) continue;
    const ref = c.cp.memberRef((code[pc + 1] << 8) | code[pc + 2]);
    if (ref.owner !== t.owner || ref.name !== t.name || ref.desc !== t.desc) continue;
    if (h.ldc !== undefined) {
      // INVOKE_STRING: the string argument is loaded right before the call.
      const k = before >= 0 ? constantAt(c, code, before) : null;
      if (!k || k.type !== "Ljava/lang/String;" || k.value !== h.ldc) continue;
    }
    if (seen++ !== (h.ordinal ?? 0)) continue;
    if (op === 0xb7) throw new FormatError("HOOKGEN", `hook ${h.id}: call site is invokespecial (super/private call); can't be redirected`);
    if (h.unique) onlySite(h, countSites(code, (q) => {
      const o = code[q];
      if (o < 0xb6 || o > 0xb9) return false;
      const r = c.cp.memberRef((code[q + 1] << 8) | code[q + 2]);
      return r.owner === t.owner && r.name === t.name && r.desc === t.desc;
    }));
    return { pc, opcode: op };
  }
  throw new FormatError("HOOKGEN", `hook ${h.id}: call to ${h.target}${h.ldc !== undefined ? ` after "${h.ldc}"` : ""} #${h.ordinal ?? 0} not found in ${h.owner}.${h.method}`);
}

/** FIELD: the n-th access of the field (any of get/put/getstatic/putstatic, or the hook's fieldOp only). */
function findFieldSite(c: RawClass, code: Uint8Array, h: HookDecl): { pc: number; opcode: number } {
  const t = h.target ?? "";
  const semi = t.indexOf(";"), colon = t.indexOf(":", semi);
  const owner = t.slice(1, semi), name = t.slice(semi + 1, colon), desc = t.slice(colon + 1);
  let seen = 0;
  for (const pc of instructions(code)) {
    const op = code[pc];
    if (op < 0xb2 || op > 0xb5) continue;
    if (h.fieldOp === "get" && op !== 0xb2 && op !== 0xb4) continue;
    if (h.fieldOp === "put" && op !== 0xb3 && op !== 0xb5) continue;
    const ref = c.cp.memberRef((code[pc + 1] << 8) | code[pc + 2]);
    if (ref.owner !== owner || ref.name !== name || (desc && ref.desc !== desc)) continue;
    if (seen++ === (h.ordinal ?? 0)) {
      if (h.unique) onlySite(h, countSites(code, (q) => {
        const o = code[q];
        if (o !== op) return false;
        const r = c.cp.memberRef((code[q + 1] << 8) | code[q + 2]);
        return r.owner === owner && r.name === name && (!desc || r.desc === desc);
      }));
      return { pc, opcode: op };
    }
  }
  throw new FormatError("HOOKGEN", `hook ${h.id}: field access ${t} #${h.ordinal ?? 0} not found in ${h.owner}.${h.method}`);
}

/**
 * NEW: the n-th `new Owner` (with the constructor desc, if given): new, dup, args..., invokespecial.
 * The new/dup become nops and the invokespecial a static call returning the object. Only when no
 * branch target lies inside (a stack map frame there would hold the uninitialized object).
 */
function findNewSite(c: RawClass, code: CodeAttr, h: HookDecl): { newPc: number; dupPc: number; initPc: number; owner: string; desc: string } {
  const t = h.target ?? "";
  const owner = t.startsWith("L") ? t.slice(1, t.indexOf(";")) : t;
  const want = t.includes("(") ? t.slice(t.indexOf("(")) : null;
  const pcs = instructions(code.code);
  const frames = frameOffsets(code);
  let seen = 0;
  for (let k = 0; k < pcs.length; k++) {
    const pc = pcs[k];
    if (code.code[pc] !== 0xbb || c.cp.className((code.code[pc + 1] << 8) | code.code[pc + 2]) !== owner) continue;
    // Its constructor call: the first <init> at nesting depth 0 after it.
    let depth = 0, initPc = -1, desc = "";
    for (let j = k + 1; j < pcs.length; j++) {
      const q = pcs[j], op = code.code[q];
      if (op === 0xbb) depth++;
      else if (op === 0xb7) {
        const ref = c.cp.memberRef((code.code[q + 1] << 8) | code.code[q + 2]);
        if (ref.name !== "<init>") continue;
        if (depth === 0) {
          if (ref.owner === owner) {
            initPc = q;
            desc = ref.desc;
          }
          break;
        }
        depth--;
      }
    }
    if (initPc < 0 || (want && want !== desc)) continue;
    if (seen++ !== (h.ordinal ?? 0)) continue;
    if (h.unique) onlySite(h, pcs.filter((q) => code.code[q] === 0xbb && c.cp.className((code.code[q + 1] << 8) | code.code[q + 2]) === owner).length);
    const dupPc = pcs[k + 1];
    if (code.code[dupPc] !== 0x59) throw new FormatError("HOOKGEN", `hook ${h.id}: new ${owner} isn't followed by dup`);
    if (frames.some((f) => f > pc && f <= initPc)) throw new FormatError("HOOKGEN", `hook ${h.id}: new ${owner} has branches inside its constructor arguments`);
    return { newPc: pc, dupPc, initPc, owner, desc };
  }
  throw new FormatError("HOOKGEN", `hook ${h.id}: new ${owner}${want ?? ""} #${h.ordinal ?? 0} not found in ${h.owner}.${h.method}`);
}

/**
 * STORE / LOAD: the n-th store to (load of) the local the hook names: by slot, by name, or by type
 * (the local of that type, or the lord-th one, among locals in scope there). Needs the local variable
 * table except when the slot is given.
 */
function findLocalSite(code: CodeAttr, h: HookDecl, lvt: LocalVar[], store: boolean): { pc: number; local: HookLocal } {
  const spec = h.local ?? fail(h, "no local variable named");
  const lord = h.localOrdinal;
  const kindOf = (d: string) => (d === "J" || d === "F" || d === "D" ? d : d.length === 1 ? "I" : "A");
  const pcs = instructions(code.code);
  let seen = 0;
  let found: { pc: number; local: HookLocal } | null = null;
  for (const pc of pcs) {
    const a = localAccess(code.code, pc);
    if (!a || a.store !== store || a.kind !== kindOf(spec.desc)) continue;
    // The variable at this access: a store starts its scope right after the store.
    const at = store ? pc + insnLength(code.code, pc) : pc;
    const inScope = lvt.filter((v) => v.start <= at && at < v.start + v.length);
    const v = inScope.find((x) => x.slot === a.slot);
    if (spec.slot >= 0 && a.slot !== spec.slot) continue;
    if (spec.slot < 0) {
      if (!v || v.desc !== spec.desc) continue;
      if (spec.name && v.name !== spec.name) continue;
      if (!spec.name) {
        const ofType = inScope.filter((x) => x.desc === spec.desc).sort((x, y) => x.slot - y.slot);
        if (lord !== undefined ? ofType[lord]?.slot !== a.slot : ofType.length !== 1) continue;
      }
    }
    if (seen === (h.ordinal ?? 0)) found = { pc, local: { slot: a.slot, desc: spec.desc, ...(v?.name ? { name: v.name } : {}) } };
    seen++;
    if (found && !h.unique) return found;
  }
  if (found) {
    onlySite(h, seen);
    return found;
  }
  throw new FormatError("HOOKGEN", `hook ${h.id}: ${store ? "store to" : "load of"} local ${spec.name ?? (spec.slot >= 0 ? `#${spec.slot}` : spec.desc)} #${h.ordinal ?? 0} not found in ${h.owner}.${h.method}${lvt.length ? "" : " (no local variable table)"}`);
}

/** VAR: the local a @ModifyVariable names, in scope at pc (by slot, name, or type and ordinal among that type). */
function varLocalAt(lvt: LocalVar[], pc: number, h: HookDecl): HookLocal | null {
  const spec = h.local;
  if (!spec) return null;
  const inScope = lvt.filter((x) => x.start <= pc && pc < x.start + x.length);
  if (spec.slot >= 0) {
    const v = inScope.find((x) => x.slot === spec.slot);
    return { slot: spec.slot, desc: spec.desc, ...(v?.name ? { name: v.name } : {}) };
  }
  if (spec.name) {
    const v = inScope.find((x) => x.name === spec.name && x.desc === spec.desc);
    return v ? { slot: v.slot, desc: v.desc, name: v.name } : null;
  }
  const ofType = inScope.filter((x) => x.desc === spec.desc).sort((x, y) => x.slot - y.slot);
  const v = h.localOrdinal !== undefined ? ofType[h.localOrdinal] : ofType.length === 1 ? ofType[0] : undefined;
  return v ? { slot: v.slot, desc: v.desc, name: v.name } : null;
}

function fail(h: HookDecl, why: string): never {
  throw new FormatError("HOOKGEN", `hook ${h.id}: ${why}`);
}

/** A hooked field access must be reachable from the generated helper; a write site's field can't be final. */
function widenField(f: { owner: string; name: string; put: boolean }, cls: (n: string) => RawClass, input: Map<string, Uint8Array>, touched: Set<string>): void {
  if (!input.has(f.owner)) return;
  const c = cls(f.owner);
  for (const x of c.fields) {
    if (c.memberName(x) !== f.name) continue;
    x.access = toPublic(x.access);
    if (f.put && !(x.access & ACC_STATIC)) x.access &= ~ACC_FINAL;
  }
  c.access = toPublic(c.access);
  touched.add(f.owner);
}

function findConstant(c: RawClass, code: Uint8Array, h: HookDecl): { pc: number; type: string } {
  const want = h.constant ?? {};
  const type = want.int !== undefined ? "I" : want.float !== undefined ? "F" : want.double !== undefined ? "D" : want.long !== undefined ? "J" : "Ljava/lang/String;";
  let seen = 0;
  for (const pc of instructions(code)) {
    const v = constantAt(c, code, pc);
    if (!v || v.type !== type) continue;
    const match =
      type === "I" ? v.value === want.int : type === "F" ? v.value === Math.fround(want.float!) : type === "D" ? v.value === want.double : type === "J" ? String(v.value) === want.long : v.value === want.string;
    if (!match) continue;
    if (seen++ === (h.ordinal ?? 0)) {
      if (h.unique) {
        let n = 0;
        for (const q of instructions(code)) {
          const w = constantAt(c, code, q);
          if (w && w.type === type && w.value === v.value) n++;
        }
        onlySite(h, n);
      }
      return { pc, type };
    }
  }
  throw new FormatError("HOOKGEN", `hook ${h.id}: constant ${JSON.stringify(want)} #${h.ordinal ?? 0} not found in ${h.owner}.${h.method}`);
}

function constantAt(c: RawClass, code: Uint8Array, pc: number): { type: string; value: unknown } | null {
  const op = code[pc];
  if (op >= 0x02 && op <= 0x08) return { type: "I", value: op - 0x03 };
  if (op === 0x10) return { type: "I", value: (code[pc + 1] << 24) >> 24 };
  if (op === 0x11) return { type: "I", value: (((code[pc + 1] << 8) | code[pc + 2]) << 16) >> 16 };
  if (op === 0x09 || op === 0x0a) return { type: "J", value: BigInt(op - 0x09) };
  if (op >= 0x0b && op <= 0x0d) return { type: "F", value: op - 0x0b };
  if (op === 0x0e || op === 0x0f) return { type: "D", value: op - 0x0e };
  if (op === 0x12 || op === 0x13 || op === 0x14) {
    const idx = op === 0x12 ? code[pc + 1] : (code[pc + 1] << 8) | code[pc + 2];
    const k = c.cp.constant(idx);
    if (!k) return null;
    return { type: k.type === "S" ? "Ljava/lang/String;" : k.type, value: k.value };
  }
  return null;
}

/** A call site's target must be callable from the generated helper (another package). */
function widenTarget(t: { owner: string; name: string; desc: string }, cls: (n: string) => RawClass, input: Map<string, Uint8Array>, touched: Set<string>): void {
  if (!input.has(t.owner)) return;
  const c = cls(t.owner);
  for (const m of c.methods) if (c.memberName(m) === t.name && c.memberDesc(m) === t.desc) m.access = toPublic(m.access);
  c.access = toPublic(c.access);
  touched.add(t.owner);
}

/** Sets public access on InnerClasses entries for these (widened) nested classes (and clears final for extendable ones). */
function widenInnerClassEntries(c: RawClass, names: ReadonlySet<string>, unfinal: ReadonlySet<string> = new Set()): void {
  for (const a of c.attrs) {
    if (a.name !== "InnerClasses") continue;
    const d = (a.data = a.data.slice()); // never edit the input's bytes in place
    const count = (d[0] << 8) | d[1];
    for (let i = 0; i < count; i++) {
      const at = 2 + i * 8;
      const inner = c.cp.className((d[at] << 8) | d[at + 1]);
      if (!names.has(inner)) continue;
      const flags = toPublic((d[at + 6] << 8) | d[at + 7]) & (unfinal.has(inner) ? ~ACC_FINAL : 0xffff);
      d[at + 6] = flags >> 8;
      d[at + 7] = flags & 0xff;
    }
  }
}
