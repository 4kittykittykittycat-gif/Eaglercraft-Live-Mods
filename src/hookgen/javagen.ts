/**
 * Generates the Java side of the hooks (package modlab.gen), compiled against the hooked game classes:
 *   Hooks       ON[] flags, per-method wrappers m<k>, call-site helpers c<id>, constant helpers k<id>,
 *               per-method context (self + args) for call sites / constants, cancel via HookCancel
 *   N           the JS boundary: one native per hook (backend "teavm": @JSBody calling globalThis.modlab;
 *               backend "jvm": a pluggable JvmDispatch, for testing on a desktop JVM)
 *   Exports     originals for INVOKE/METHOD hooks (o<id>) and the bridge (b<n>, g<n>, s<n>)
 *   H           object <-> integer handle table
 *   HookCancel  control-flow exception: "return from the enclosing method"
 *
 * Values cross the boundary "raw": int for int-like primitives, booleans (0/1) and object handles;
 * float/double/long as themselves (long is a BigInt in JS); String as String.
 */
import type { HookDecl } from "../runtime/hooktable.ts";
import { parseMethodDesc, type MethodSig } from "../runtime/values.ts";
import type { GenPeer } from "./peers.ts";

export interface GenSite {
  /** call: INVOKE / FIELD / NEW sites (a "call" as a method: see callShape); const: CONSTANT, STORE, LOAD (value in, value out). */
  kind: "call" | "const";
  hook: HookDecl;
  targetOwner?: string;
  targetName?: string;
  /** Method form of the call (FIELD get ()T / put (T)V, NEW (args)Owner). */
  targetDesc?: string;
  targetStatic?: boolean;
  targetItf?: boolean;
  /** FIELD: the access; NEW: object creation. */
  field?: "get" | "put";
  isNew?: boolean;
  /** Local variables the helper receives after the call's arguments (desc per local). */
  locals?: string[];
  constType?: string;
}

export interface GenMethod {
  index: number;
  owner: string;
  name: string;
  desc: string;
  vanilla: string;
  isStatic: boolean;
  hooks: HookDecl[];
  sites: GenSite[];
  /** Calls into Java compiled into the client (javaHooks): always on. */
  java?: { at: "HEAD" | "TAIL" | "RETURN"; call: string; modifyReturn?: boolean; cancel?: boolean }[];
  /** Constructor TAIL/RETURN hooks: Hooks.t<index>(self, args) is called before each return. */
  ctor?: boolean;
}

export interface GenBridge {
  kind: "method" | "field" | "ctor";
  id: number;
  owner: string;
  name: string;
  desc: string;
  isStatic: boolean;
  final?: boolean;
  /** Generic method (own type parameters, e.g. <T extends A & B> T add(T)): bare type-variable arguments go through H.u. */
  generic?: boolean;
  tv?: boolean[];
  /** Declaring class when it isn't `owner` (an ancestor): the call goes through it. */
  decl?: string;
  /** Argument types to cast to, when they differ from `desc` (a generic JDK method the game class fixes). */
  castDesc?: string;
  /**
   * Explicit type arguments (all Object) for a generic method with a same-arity overload: with raw
   * arguments Java can't pick between builder(Function, Supplier<T>) and builder(Function, T).
   */
  witness?: number;
  /** With witness: argument casts as generic Java types (type variables as Object), null = the usual cast. */
  gcasts?: (string | null)[];
}

const STRING = "Ljava/lang/String;";

/** java.util.function interfaces and their one method (an exact method reference names it). */
const FN_METHOD: Record<string, string> = { Supplier: "get", Function: "apply", BiFunction: "apply", UnaryOperator: "apply", BinaryOperator: "apply", Consumer: "accept", BiConsumer: "accept", Predicate: "test", BiPredicate: "test", BooleanSupplier: "getAsBoolean", IntSupplier: "getAsInt", LongSupplier: "getAsLong", DoubleSupplier: "getAsDouble", IntFunction: "apply", ToIntFunction: "applyAsInt", IntConsumer: "accept", IntPredicate: "test", IntUnaryOperator: "applyAsInt" };

/**
 * An argument cast to a generic type. A java.util.function value goes as a method reference: with an
 * overload taking a bare type variable there (CycleButton.builder(Function, Supplier<T>) next to
 * builder(Function, T)) only a lambda or method reference lets Java pick the functional one.
 */
function genericArg(cast: string, v: string): string {
  const m = /^java\.util\.function\.(\w+)(<|$)/.exec(cast);
  const fn = m ? FN_METHOD[m[1]] : undefined;
  return fn ? `((${cast}) H.get(${v}))::${fn}` : `((${cast}) H.get(${v}))`;
}

/** Classes only the client has (the integrated server, built separately, never does). */
// net/minecraft/client/server/ (IntegratedServer and friends) is the integrated server: it runs in the
// server worker, so it counts as shared. A hook there must not start Install (client-only bridge
// exports) from server code (run 47772690378: one hook on IntegratedServer.tickServer pulled every
// client member into the server link, 2,933 "was not found").
// The chunk-meshing worker (mesh-worker.wasm) has its own link of the block-model, chunk-compile,
// texture-atlas and colour classes: those count as shared too (lab/fast-run, run 47903844442: hooks on
// ModelBlockRenderer, SectionCompiler, ModelBakery... and the mesh link ran out of its 10 GiB heap).
// On the page the client still installs from its first client-only hook (Minecraft.tick).
const WORKER_SHARED = [
  "net/minecraft/client/server/",
  "net/minecraft/client/renderer/block/",
  "net/minecraft/client/renderer/chunk/",
  "net/minecraft/client/renderer/texture/",
  "net/minecraft/client/resources/model/",
  "net/minecraft/client/color/",
];
/** Server classes whose first hook registers the server module's functions (in the worker only). */
export const isServerAnchor = (owner: string): boolean => owner.startsWith("net/minecraft/server/") && !owner.startsWith("net/minecraft/server/packs/");
/** Generic game functions (no game class in them): the server module's registrations. */
const SERVER_SAFE = /^(setHook|setSplit|setWoven|lm(Str|StrOf|Kind|Box|BoxJ|NumOf|LongOf|ArrLen|ArrGet|ArrSet|ArrGetN|ArrSetN|ArrGetJ|ArrSetJ|ClassOf|LastError|NewColl|CollAdd|MapPut|IterOf|Opt|OptGet|StreamArr))$/;
export const isClientOnly = (owner: string): boolean =>
  (owner.startsWith("net/minecraft/client/") && !WORKER_SHARED.some((p) => owner.startsWith(p))) || owner.startsWith("com/mojang/blaze3d/") || owner.startsWith("com/mojang/realmsclient/");

/** Java source type for a descriptor. */
export function jtype(d: string): string {
  switch (d) {
    case "V": return "void";
    case "Z": return "boolean";
    case "B": return "byte";
    case "C": return "char";
    case "S": return "short";
    case "I": return "int";
    case "J": return "long";
    case "F": return "float";
    case "D": return "double";
  }
  if (d.startsWith("[")) return `${jtype(d.slice(1))}[]`;
  return d.slice(1, -1).replace(/[/$]/g, ".");
}

/** Type a value has on the JS boundary. */
export function rawType(d: string): string {
  if (d === "F") return "float";
  if (d === "D") return "double";
  if (d === "J") return "long";
  if (d === STRING) return "String";
  return "int";
}

const isObj = (d: string) => (d.startsWith("L") || d.startsWith("[")) && d !== STRING;

function toRaw(d: string, e: string): string {
  if (d === "Z") return `(${e} ? 1 : 0)`;
  if (isObj(d)) return `H.of(${e})`;
  return e;
}

function fromRaw(d: string, e: string): string {
  switch (d) {
    case "Z": return `(${e} != 0)`;
    case "B": return `(byte) ${e}`;
    case "C": return `(char) ${e}`;
    case "S": return `(short) ${e}`;
  }
  if (isObj(d)) return `((${jtype(d)}) H.get(${e}))`;
  return e;
}

const cap = (t: string) => ({ int: "I", float: "F", double: "D", long: "J", String: "S" })[t]!;

interface Native {
  name: string;
  ret: string; // raw java type
  params: [string, string][]; // [rawType, name]
  op: "fireVoid" | "fireValue" | "fireCall" | "fireConst" | "fireArg" | "fireMethod" | "fireCallPre" | "fireCallPost";
  /** Which params go in JS arrays (fireCall: args, enclosing; fireConst/fireArg: enclosing; fireMethod: args). */
  arrays: string[][];
  plain: string[];
  voidCall?: boolean;
}

export interface GenEntry {
  /** Internal name of a hand-written class whose public static methods are re-exported (TeaVM only exports from the main class). */
  name: string;
  methods: { name: string; desc: string }[];
}

export function generateJava(methods: GenMethod[], bridge: GenBridge[], hookCount: number, backend: "teavm" | "jvm", entry?: GenEntry, jsExports = true, peers: GenPeer[] = []): Map<string, string> {
  // Real clients have their own TeaVM main class; there the page reaches the game only through the
  // self-installed functions, so @JSExport (main-class only) is left out.
  const exportBackend = jsExports ? backend : "plain";
  const natives: Native[] = [];
  const hooks: string[] = [];
  const exports: string[] = [];
  /** Game functions the page needs (bridge, originals, setHook): also self-installed into globalThis.modlab.game. */
  const installs: { name: string; ret: string; params: string[] }[] = [];
  const exportFn = (b: string, name: string, ret: string, params: string[], expr: string) => {
    installs.push({ name, ret: ret === "V" ? "void" : rawType(ret), params: params.map((p) => p.slice(0, p.lastIndexOf(" "))) });
    return exportFnRaw(b === backend ? exportBackend : b, name, ret, params, expr);
  };
  const setterFn = (b: string, name: string, desc: string, target: string) => {
    installs.push({ name, ret: "void", params: ["int", rawType(desc)] });
    return setterFnRaw(b === backend ? exportBackend : b, name, desc, target);
  };
  const J = (s: string) => s;
  // TeaVM clients also build the integrated server (a worker) from the same game classes. Nothing the
  // server can reach may refer to client-only classes: so Install (every bridge export) runs from
  // the first hook on a client-only class, not from Hooks' static init, and Java hooks on shared
  // classes go through slots that only the client fills (JavaSlots.fill, called by Install).
  const gated = backend === "teavm" && methods.some((m) => isClientOnly(m.owner));
  const slots: { n: number; iface: string; fill: string }[] = [];

  for (const m of methods) {
    const sig = parseMethodDesc(m.desc);
    if (m.ctor) {
      const owner = jtype(`L${m.owner};`);
      const ps = sig.params.map((p, i) => `${jtype(p)} p${i}`);
      const raws = sig.params.map((p, i) => toRaw(p, `p${i}`));
      const body: string[] = [];
      if (gated && isClientOnly(m.owner)) body.push(`    if (!installed) install();`);
      if (gated && isServerAnchor(m.owner)) body.push(`    if (!serverInstalled) serverInstall();`);
      body.push(`    if (!(${m.hooks.map((h) => `ON[${h.id}]`).join(" || ")})) return;`, `    final int hs = H.of(self);`);
      for (const h of m.hooks) {
        const nat = `v${h.id}`;
        natives.push({ name: nat, ret: "int", params: [["int", "id"], ["int", "self"], ...sig.params.map((p, i): [string, string] => [rawType(p), `a${i}`])], op: "fireVoid", plain: ["id", "self", ...sig.params.map((_, i) => `a${i}`)], arrays: [] });
        body.push(`    if (ON[${h.id}]) N.${nat}(${[String(h.id), "hs", ...raws].join(", ")});`);
      }
      hooks.push(`  // ---- ${m.owner}.<init>${m.desc}  constructor hooks ${m.hooks.map((h) => h.id).join(", ")}`, `  public static void t${m.index}(${[`${owner} self`, ...ps].join(", ")}) {`, ...body, `  }`);
      continue;
    }
    const owner = jtype(`L${m.owner};`);
    const params = sig.params.map((p, i) => `${jtype(p)} p${i}`);
    const selfParam = m.isStatic ? [] : [`${owner} self`];
    const allParams = [...selfParam, ...params].join(", ");
    const argNames = sig.params.map((_, i) => `p${i}`);
    const callVanilla = `${m.isStatic ? owner : "self"}.${m.vanilla}(${argNames.join(", ")})`;
    const ret = sig.ret;
    const R = jtype(ret);
    const ids = m.hooks.map((h) => h.id);
    const anyOn = ids.map((i) => `ON[${i}]`).join(" || ");
    const hs = m.isStatic ? "0" : "H.of(self)";
    const rawArgs = sig.params.map((p, i) => toRaw(p, `p${i}`));
    const needsCtx = m.sites.length > 0;
    const canCancel = m.sites.some((s) => s.kind === "call");
    const ctx = `c${m.index}`;
    const passArgs = [...(m.isStatic ? [] : ["self"]), ...argNames].join(", ");
    const ret_ = (e: string) => (ret === "V" ? `${e}; return;` : `return ${e};`);
    const cancelValue = ret === "V" ? "return;" : `return ${fromRaw(ret, `N.cv${cap(rawType(ret))}()`)};`;

    hooks.push(`  // ---- ${m.owner}.${m.name}${m.desc}  hooks ${ids.join(", ")}`);
    if (needsCtx) {
      hooks.push(`  static int ${ctx}_sp;`, `  static final int[] ${ctx}_self = new int[DEPTH];`);
      sig.params.forEach((p, i) => hooks.push(`  static final ${rawType(p)}[] ${ctx}_p${i} = new ${rawType(p)}[DEPTH];`));
    }

    // Outer wrapper: fast path when every hook of this method is off (never, with Java hooks).
    const body: string[] = [];
    const java = m.java ?? [];
    if (gated && isClientOnly(m.owner)) body.push(`    if (!installed) install();`);
    if (gated && isServerAnchor(m.owner)) body.push(`    if (!serverInstalled) serverInstall();`);
    if (!java.length) body.push(`    if (!(${anyOn})) { ${ret_(callVanilla)} }`);
    if (needsCtx) {
      body.push(`    final int sp = ${ctx}_sp;`, `    if (sp >= DEPTH) { ${ret_(callVanilla)} }`);
      body.push(`    ${ctx}_self[sp] = ${hs};`);
      sig.params.forEach((p, i) => body.push(`    ${ctx}_p${i}[sp] = ${toRaw(p, `p${i}`)};`));
      body.push(`    ${ctx}_sp = sp + 1;`, `    try {`, `      ${ret_(`m${m.index}_outer(${passArgs})`)}`);
      if (canCancel) body.push(`    } catch (HookCancel e) {`, `      ${cancelValue}`);
      body.push(`    } finally {`, `      ${ctx}_sp = sp;`, `    }`);
    } else {
      body.push(`    ${ret_(`m${m.index}_outer(${passArgs})`)}`);
    }
    hooks.push(`  /*@hooks ${m.hooks.map((h) => h.id).join(",")}*/`, `  public static ${R} m${m.index}(${allParams}) throws Throwable {`, ...body, `  }`);

    // METHOD layer (@WrapMethod / @Overwrite), then the inner layer.
    const methodHook = m.hooks.find((h) => h.at === "METHOD");
    const outer: string[] = [];
    if (methodHook) {
      const nat = `m${methodHook.id}`;
      natives.push({ name: nat, ret: ret === "V" ? "int" : rawType(ret), params: [["int", "id"], ["int", "self"], ...sig.params.map((p, i): [string, string] => [rawType(p), `a${i}`])], op: "fireMethod", plain: ["id", "self"], arrays: [sig.params.map((_, i) => `a${i}`)], voidCall: ret === "V" });
      outer.push(`    if (ON[${methodHook.id}]) { ${ret === "V" ? `N.${nat}(${methodHook.id}, ${[hs, ...rawArgs].join(", ")}); return;` : `return ${fromRaw(ret, `N.${nat}(${methodHook.id}, ${[hs, ...rawArgs].join(", ")})`)};`} }`);
      exports.push(`  /*@hooks ${methodHook.id}*/`, ...exportFn(backend, `o${methodHook.id}`, ret, ["int self", ...sig.params.map((p, i) => `${rawType(p)} a${i}`)], `Hooks.m${m.index}_inner(${[...(m.isStatic ? [] : [fromRaw(`L${m.owner};`, "self")]), ...sig.params.map((p, i) => fromRaw(p, `a${i}`))].join(", ")})`));
    }
    outer.push(`    ${ret_(`m${m.index}_inner(${passArgs})`)}`);
    hooks.push(`  /*@hooks ${m.hooks.map((h) => h.id).join(",")}*/`, `  static ${R} m${m.index}_outer(${allParams}) throws Throwable {`, ...outer, `  }`);

    // Inner layer: ARG hooks, HEAD, vanilla body, RETURN/TAIL.
    const inner: string[] = [];
    inner.push(`    final int hs = ${hs};`);
    for (const h of m.hooks.filter((x) => x.at === "ARG")) {
      const p = sig.params[h.param!];
      const nat = `a${h.id}`;
      natives.push({ name: nat, ret: rawType(p), params: [["int", "id"], ["int", "self"], [rawType(p), "v"], ...sig.params.map((q, i): [string, string] => [rawType(q), `e${i}`])], op: "fireArg", plain: ["id", "self", "v"], arrays: [sig.params.map((_, i) => `e${i}`)] });
      const argCall = `N.${nat}(${[String(h.id), "hs", toRaw(p, `p${h.param}`), ...rawArgs].join(", ")})`;
      inner.push(`    if (ON[${h.id}]) {`, `      p${h.param} = ${fromRaw(p, argCall)};`);
      if (needsCtx) inner.push(`      if (${ctx}_sp > 0) ${ctx}_p${h.param}[${ctx}_sp - 1] = ${toRaw(p, `p${h.param}`)};`);
      inner.push(`    }`);
    }
    const voidNative = (h: HookDecl) => {
      const nat = `v${h.id}`;
      natives.push({ name: nat, ret: "int", params: [["int", "id"], ["int", "self"], ...sig.params.map((p, i): [string, string] => [rawType(p), `a${i}`])], op: "fireVoid", plain: ["id", "self", ...sig.params.map((_, i) => `a${i}`)], arrays: [] });
      return `N.${nat}(${[String(h.id), "hs", ...rawArgs].join(", ")})`;
    };
    const javaCall = (call: string, modify = false) => {
      const cls = jtype(`L${call.slice(0, call.lastIndexOf("."))};`);
      const fn = call.slice(call.lastIndexOf(".") + 1);
      const args = [...(m.isStatic ? [] : ["self"]), ...argNames, ...(modify ? ["r"] : [])].join(", ");
      // Built-in code must never break the game: report once, carry on (keeping the vanilla value).
      if (isClientOnly(m.owner)) return `    try { ${modify ? "r = " : ""}${cls}.${fn}(${args}); } catch (Throwable t) { JavaHookError.report("${call}", t); }`;
      // Shared class (the server build has it too): call through a slot the client fills.
      const n = slots.length;
      const params = [...(m.isStatic ? [] : [`${owner} self`]), ...sig.params.map((p, i) => `${jtype(p)} p${i}`), ...(modify ? [`${R} r`] : [])];
      slots.push({
        n,
        iface: `  public interface JH${n} {\n    ${modify ? R : "void"} call(${params.join(", ")});\n  }\n  public static JH${n} jh${n};`,
        fill: `    Hooks.jh${n} = (${params.map((p) => p.slice(p.lastIndexOf(" ") + 1)).join(", ")}) -> ${modify ? "" : "{ "}${cls}.${fn}(${args})${modify ? "" : "; }"};`,
      });
      return `    { final JH${n} j = jh${n}; if (j != null) try { ${modify ? "r = " : ""}j.call(${args}); } catch (Throwable t) { JavaHookError.report("${call}", t); } }`;
    };
    for (const j of java.filter((x) => x.at === "HEAD")) {
      if (!j.cancel) {
        inner.push(javaCall(j.call));
        continue;
      }
      // Cancellable Java hook: Cls.fn(...) returns true to skip the method (void methods, client classes).
      if (ret !== "V" || !isClientOnly(m.owner)) throw new Error(`java hook ${j.call}: cancel needs a void method of a client-only class (${m.owner}.${m.name})`);
      const cls = jtype(`L${j.call.slice(0, j.call.lastIndexOf("."))};`);
      const fn = j.call.slice(j.call.lastIndexOf(".") + 1);
      const args = [...(m.isStatic ? [] : ["self"]), ...argNames].join(", ");
      inner.push(`    try { if (${cls}.${fn}(${args})) return; } catch (Throwable t) { JavaHookError.report("${j.call}", t); }`);
    }
    for (const h of m.hooks.filter((x) => x.at === "HEAD")) inner.push(`    if (ON[${h.id}] && ${voidNative(h)} != 0) { ${cancelValue} }`);
    if (ret === "V") inner.push(`    ${callVanilla};`);
    else inner.push(`    ${R} r = ${callVanilla};`);
    for (const h of m.hooks.filter((x) => x.at === "RETURN" || x.at === "TAIL")) {
      if (ret === "V") {
        inner.push(`    if (ON[${h.id}]) ${voidNative(h)};`);
      } else {
        const nat = `r${h.id}`;
        natives.push({ name: nat, ret: rawType(ret), params: [["int", "id"], ["int", "self"], [rawType(ret), "v"], ...sig.params.map((p, i): [string, string] => [rawType(p), `a${i}`])], op: "fireValue", plain: ["id", "self", "v", ...sig.params.map((_, i) => `a${i}`)], arrays: [] });
        inner.push(`    if (ON[${h.id}]) r = ${fromRaw(ret, `N.${nat}(${[String(h.id), "hs", toRaw(ret, "r"), ...rawArgs].join(", ")})`)};`);
      }
    }
    for (const j of java.filter((x) => x.at !== "HEAD")) inner.push(javaCall(j.call, j.modifyReturn === true && ret !== "V"));
    if (ret !== "V") inner.push(`    return r;`);
    // Marker: hook-classes.sh excludes these hooks if javac rejects this method (and retries).
    hooks.push(`  /*@hooks ${m.hooks.map((h) => h.id).join(",")}*/`, `  public static ${R} m${m.index}_inner(${allParams}) throws Throwable {`, ...inner, `  }`);

    // Call sites and constants inside the vanilla body.
    const ctxArgs = sig.params.map((_, i) => `${ctx}_p${i}[sp - 1]`);
    for (const s of m.sites) {
      const id = s.hook.id;
      if (s.kind === "const") {
        const t = s.constType!;
        const nat = `k${id}`;
        natives.push({ name: nat, ret: rawType(t), params: [["int", "id"], ["int", "self"], [rawType(t), "v"], ...sig.params.map((p, i): [string, string] => [rawType(p), `e${i}`])], op: "fireConst", plain: ["id", "self", "v"], arrays: [sig.params.map((_, i) => `e${i}`)] });
        hooks.push(
          `  /*@hooks ${id}*/`,
          `  public static ${jtype(t)} k${id}(${jtype(t)} v) {`,
          `    final int sp = ${ctx}_sp;`,
          `    if (!ON[${id}] || sp == 0) return v;`,
          `    return ${fromRaw(t, `N.${nat}(${[String(id), `${ctx}_self[sp - 1]`, toRaw(t, "v"), ...ctxArgs].join(", ")})`)};`,
          `  }`,
        );
        continue;
      }
      const tsig: MethodSig = parseMethodDesc(s.targetDesc!);
      const tOwner = jtype(`L${s.targetOwner};`);
      const tParams = tsig.params.map((p, i) => `${jtype(p)} t${i}`);
      const locals = s.locals ?? [];
      const helperParams = [...(s.targetStatic ? [] : [`${tOwner} recv`]), ...tParams, ...locals.map((d, i) => `${jtype(d)} x${i}`)].join(", ");
      // The real thing: a call, a field read/write, or `new`.
      const access = (recv: string, args: string[]) =>
        s.isNew ? `new ${tOwner}(${args.join(", ")})` : s.field === "get" ? `${recv}.${s.targetName}` : s.field === "put" ? `${recv}.${s.targetName} = ${args[0]}` : `${recv}.${s.targetName}(${args.join(", ")})`;
      const realCall = access(s.targetStatic ? tOwner : "recv", tsig.params.map((_, i) => `t${i}`));
      const nat = `c${id}`;
      const tRet = tsig.ret;
      natives.push({
        name: nat,
        ret: tRet === "V" ? "int" : rawType(tRet),
        params: [["int", "id"], ["int", "self"], ["int", "recv"], ...tsig.params.map((p, i): [string, string] => [rawType(p), `a${i}`]), ...sig.params.map((p, i): [string, string] => [rawType(p), `e${i}`]), ...locals.map((d, i): [string, string] => [rawType(d), `l${i}`])],
        op: "fireCall",
        plain: ["id", "self", "recv"],
        arrays: [tsig.params.map((_, i) => `a${i}`), sig.params.map((_, i) => `e${i}`), ...(locals.length ? [locals.map((_, i) => `l${i}`)] : [])],
        voidCall: tRet === "V",
      });
      const callArgs = [String(id), `${ctx}_self[sp - 1]`, s.targetStatic ? "0" : "H.of(recv)", ...tsig.params.map((p, i) => toRaw(p, `t${i}`)), ...ctxArgs, ...locals.map((d, i) => toRaw(d, `x${i}`))].join(", ");
      // Split path (SPLIT[id], set by the page when every bound handler only injects before/after or
      // changes the call's value): the game makes the call itself, in Java, between two page calls. A
      // call that suspends (TeaVM async: worker messages, IndexedDB — a click that starts a world) must
      // never run under a JS frame: under one it returned nothing and the game trapped (runs 47331724726…).
      const preNat = `p${id}`, postNat = `q${id}`;
      natives.push({ name: preNat, ret: "int", params: natives[natives.length - 1].params, op: "fireCallPre", plain: ["id", "self", "recv"], arrays: natives[natives.length - 1].arrays });
      const encLocParams = [...sig.params.map((p, i): [string, string] => [rawType(p), `e${i}`]), ...locals.map((d, i): [string, string] => [rawType(d), `l${i}`])];
      natives.push({
        name: postNat,
        ret: tRet === "V" ? "int" : rawType(tRet),
        params: [["int", "id"], ["int", "self"], ...(tRet === "V" ? [] : [[rawType(tRet), "v"] as [string, string]]), ...encLocParams],
        op: "fireCallPost",
        plain: ["id", "self", tRet === "V" ? "0" : "v"],
        arrays: [sig.params.map((_, i) => `e${i}`), ...(locals.length ? [locals.map((_, i) => `l${i}`)] : [])],
        voidCall: tRet === "V",
      });
      const postArgs = (v: string | null) => [String(id), `${ctx}_self[sp - 1]`, ...(v === null ? [] : [v]), ...ctxArgs, ...locals.map((d, i) => toRaw(d, `x${i}`))].join(", ");
      hooks.push(`  /*@hooks ${id}*/`, `  public static ${jtype(tRet)} c${id}(${helperParams}) throws Throwable {`, `    final int sp = ${ctx}_sp;`);
      if (tRet === "V") {
        hooks.push(
          `    if (!ON[${id}] || sp == 0) { ${realCall}; return; }`,
          `    if (SPLIT[${id}]) {`,
          `      final int pre = N.${preNat}(${callArgs});`,
          `      if (N.takeCancel() != 0) throw HookCancel.I;`,
          `      if (pre != 2) ${realCall};`,
          `      N.${postNat}(${postArgs(null)});`,
          `      if (N.takeCancel() != 0) throw HookCancel.I;`,
          `      return;`,
          `    }`,
        );
        hooks.push(`    N.${nat}(${callArgs});`, `    if (N.takeCancel() != 0) throw HookCancel.I;`);
      } else {
        hooks.push(
          `    if (SPLIT[${id}] && ON[${id}] && sp != 0) {`,
          `      N.${preNat}(${callArgs});`,
          `      if (N.takeCancel() != 0) throw HookCancel.I;`,
          `      final ${jtype(tRet)} r = ${realCall};`,
          `      final ${rawType(tRet)} q = N.${postNat}(${postArgs(toRaw(tRet, "r"))});`,
          `      if (N.takeCancel() != 0) throw HookCancel.I;`,
          `      return ${fromRaw(tRet, "q")};`,
          `    }`,
        );
        hooks.push(
          `    if (!ON[${id}] || sp == 0) return ${realCall};`,
          `    final ${rawType(tRet)} v = N.${nat}(${callArgs});`,
          `    if (N.takeCancel() != 0) throw HookCancel.I;`,
          `    return ${fromRaw(tRet, "v")};`,
        );
      }
      hooks.push(`  }`);
      // Original: what JS calls to perform the real call.
      // The receiver always crosses as a handle (c<id> passes H.of(recv)), String receivers too.
      exports.push(`  /*@hooks ${id}*/`, ...exportFn(backend, `o${id}`, tRet, ["int recv", ...tsig.params.map((p, i) => `${rawType(p)} a${i}`)], access(s.targetStatic ? tOwner : `((${tOwner}) H.get(recv))`, tsig.params.map((p, i) => fromRaw(p, `a${i}`)))));
    }
  }

  for (const b of bridge) {
    const via = b.kind === "method" && b.decl ? b.decl : b.owner;
    const owner = jtype(`L${via};`);
    const self = b.isStatic ? owner : fromRaw(`L${via};`, "self");
    if (b.kind === "ctor") {
      const sig = parseMethodDesc(b.desc);
      exports.push(...exportFn(backend, `n${b.id}`, `L${b.owner};`, ["int self", ...sig.params.map((p, i) => `${rawType(p)} a${i}`)], `new ${owner}(${sig.params.map((p, i) => fromRaw(p, `a${i}`)).join(", ")})`));
    } else if (b.kind === "method") {
      const sig = parseMethodDesc(b.desc);
      const casts = b.castDesc ? parseMethodDesc(b.castDesc).params : sig.params;
      const arg = (p: string, i: number) => (b.gcasts?.[i] && isObj(p) ? genericArg(b.gcasts[i]!, `a${i}`) : b.tv?.[i] && isObj(p) ? `H.u(H.get(a${i}))` : fromRaw(isObj(p) && isObj(casts[i] ?? p) ? (casts[i] ?? p) : p, `a${i}`));
      const targs = b.witness ? `<${Array(b.witness).fill("Object").join(", ")}>` : "";
      exports.push(...exportFn(backend, `b${b.id}`, sig.ret, ["int self", ...sig.params.map((p, i) => `${rawType(p)} a${i}`)], `${self}.${targs}${b.name}(${sig.params.map(arg).join(", ")})`));
    } else {
      exports.push(...exportFn(backend, `g${b.id}`, b.desc, ["int self"], `${self}.${b.name}`));
      if (!b.final) exports.push(...setterFn(backend, `s${b.id}`, b.desc, `${self}.${b.name}`));
    }
  }

  // Game-side instanceof for the page (handles.ts: instanceof on game objects, and checking a game
  // object's type before it goes back to the game: a wrong one is a Wasm trap, not a
  // ClassCastException). One tiny method per type, named after a bridge member whose export already
  // casts to that type (so it's accessible): if javac rejects one, hook-classes.sh excludes that
  // member and the next attempt picks another or drops the type.
  const isATypes = new Map<string, string>();
  const isAMethods: string[] = [];
  for (const b of bridge) {
    const exp = b.kind === "ctor" ? `n${b.id}` : b.kind === "method" ? `b${b.id}` : `g${b.id}`;
    const types: string[] = [];
    if (!b.isStatic && b.kind !== "ctor") types.push(b.kind === "method" && b.decl ? b.decl : b.owner);
    if (b.kind === "field") types.push(...(isObj(b.desc) && !b.desc.startsWith("[") ? [b.desc.slice(1, -1)] : []));
    else {
      const sig = parseMethodDesc(b.desc);
      for (const d of [...sig.params, sig.ret]) if (isObj(d) && !d.startsWith("[") && !(b.tv ?? []).some(Boolean)) types.push(d.slice(1, -1));
      if (b.kind === "ctor") types.push(b.owner);
    }
    for (const t of types) {
      if (isATypes.has(t) || t === "java/lang/Object") continue;
      const name = `${exp}$isA${isATypes.size}`;
      isATypes.set(t, name);
      isAMethods.push(`  public static int ${name}(Object o) {`, `    return o instanceof ${jtype(`L${t};`).replace(/<.*>$/, "")} ? 1 : 0;`, `  }`, ``);
    }
  }
  exports.push(...isAMethods);
  // The type switch in parts of 300 cases (one method's code is capped at 64 KB: "code too large"
  // with all 200 mods' types, run 47633578926).
  const isAList = [...isATypes];
  const isAParts = Math.max(1, Math.ceil(isAList.length / 300));
  for (let k = 0; k < isAParts; k++)
    exports.push(`  static int isA${k}(Object o, String c) {`, `    switch (c) {`, ...isAList.slice(k * 300, (k + 1) * 300).map(([t, n]) => `      case "${t}": return ${n}(o);`), `      default: return -2;`, `    }`, `  }`, ``);
  exports.push(`  /** 1 if o is an instance of the game type (internal name), 0 if not, -1 if this build can't tell. */`, `  public static int isA(Object o, String c) {`, `    if (o == null) return 0;`, `    int r;`, ...Array.from({ length: isAParts }, (_, k) => `    if ((r = isA${k}(o, c)) != -2) return r;`), `    return -1;`, `  }`, ``);
  exports.push(...exportFn(backend, "lmIsA", "I", ["int h", "String c"], "isA(H.get(h), c)"));
  // The runtime class of a game object (dotted, as Class.getName gives it): Object.getClass() for mods.
  exports.push(...exportFn(backend, "lmClassOf", "Ljava/lang/String;", ["int h"], "H.get(h) == null ? null : H.get(h).getClass().getName()"));

  // Peers: subclasses standing in for mod classes (peers.ts). Their exports are bridge-like.
  const peerSources = new Map<string, string>();
  const peerNatives: { name: string; k: number; ret: string; params: string[] }[] = [];
  for (const p of peers) {
    peerSources.set(`modlab/gen/${p.cls}.java`, peerClassSource(p));
    const P = p.cls;
    for (const c of p.ctors) {
      const sig = parseMethodDesc(c.desc);
      exports.push(`  /*@peer ${p.key}#<init>${c.desc}*/`, ...exportFn(backend, `pn${c.gid}`, "Ljava/lang/Object;", ["int self", ...sig.params.map((x, i) => `${rawType(x)} a${i}`)], `new ${P}(self${sig.params.map((x, i) => `, ${fromRaw(x, `a${i}`)}`).join("")})`));
    }
    for (const m of p.methods) {
      const sig = parseMethodDesc(m.desc);
      if (!m.noJs) peerNatives.push({ name: `k${m.gid}`, k: m.k, ret: sig.ret === "V" ? "int" : rawType(sig.ret), params: sig.params.map(rawType) });
      if (m.abstract || m.noJs) continue;
      exports.push(`  /*@peer ${p.key}#${m.name}${m.desc}*/`, ...exportFn(backend, `ps${m.gid}`, sig.ret, ["int self", ...sig.params.map((x, i) => `${rawType(x)} a${i}`)], `((${P}) H.get(self)).s$${m.gid}(${sig.params.map((x, i) => fromRaw(x, `a${i}`)).join(", ")})`));
    }
    for (const f of p.fields) {
      if (f.desc === "J") continue;
      exports.push(`  /*@peer ${p.key}#field:${f.name}:${f.desc}*/`, ...exportFn(backend, `pg${f.gid}`, f.desc, ["int self"], `((${P}) H.get(self)).g$${f.gid}()`));
      if (!f.final) exports.push(...exportFn(backend, `pf${f.gid}`, "V", ["int self", `${rawType(f.desc)} v`], `((${P}) H.get(self)).f$${f.gid}(${fromRaw(f.desc, "v")})`));
    }
  }

  // Game control + the hand-written entry's functions. Exports is the TeaVM main class.
  exports.push(...exportFn(backend, "setHook", "V", ["int id", "int on"], "Hooks.ON[id] = on != 0"));
  exports.push(...exportFn(backend, "setSplit", "V", ["int id", "int on"], "Hooks.SPLIT[id] = on != 0"));
  // Woven hooks' on/off (ids from 100000; modlab.gen.W, teavm builds only).
  if (backend === "teavm") exports.push(...exportFn(backend, "setWoven", "V", ["int id", "int on"], "W.setOn(id, on)"));
  // Text readers/writers for game methods taking java.io.Reader/Writer (Gson's JsonReader, toJson(o, w)):
  // the page hands over a mod file's text, and copies written text back into the mod's file.
  exports.push(...exportFn(backend, "lmReader", "Ljava/io/Reader;", ["String s"], "new java.io.StringReader(s)"));
  exports.push(...exportFn(backend, "lmWriter", "Ljava/io/Writer;", [], "new java.io.StringWriter()"));
  exports.push(...exportFn(backend, "lmWriterText", "Ljava/lang/String;", ["int w"], "String.valueOf(H.get(w))"));
  // Values that aren't game objects, where the game takes or returns Object (a String, a boxed number)
  // and arrays (varargs like Component.translatable(key, args...), enum values()): converted through
  // these helpers by the page (handles.ts), element by element.
  const arrTypes = new Set<string>();
  const addArr = (d: string) => {
    if (d.startsWith("[") && !d.startsWith("[[")) arrTypes.add(d);
  };
  for (const b of bridge) {
    if (b.kind === "field") addArr(b.desc);
    else {
      const sig = parseMethodDesc(b.desc);
      sig.params.forEach(addArr);
      addArr(sig.ret);
    }
  }
  for (const t of [...arrTypes].sort()) exports.push(...exportFn(backend, `lmNewArr_${arrayExportName(t)}`, t, ["int n"], `new ${jtype(t.slice(1))}[n]`));
  exports.push(`  static int arrLen(Object a) {`, `    if (a instanceof Object[]) return ((Object[]) a).length;`, ...["int", "byte", "short", "char", "boolean", "float", "double", "long"].map((t) => `    if (a instanceof ${t}[]) return ((${t}[]) a).length;`), `    return -1;`, `  }`, ``);
  exports.push(`  static double arrNum(Object a, int i) {`, ...["int", "byte", "short", "char", "float", "double"].map((t) => `    if (a instanceof ${t}[]) return ((${t}[]) a)[i];`), `    if (a instanceof boolean[]) return ((boolean[]) a)[i] ? 1 : 0;`, `    return 0;`, `  }`, ``);
  exports.push(`  static void arrSetNum(Object a, int i, double v) {`, ...["int", "byte", "short", "char", "float"].map((t) => `    if (a instanceof ${t}[]) ((${t}[]) a)[i] = (${t}) v;`), `    if (a instanceof double[]) ((double[]) a)[i] = v;`, `    if (a instanceof boolean[]) ((boolean[]) a)[i] = v != 0;`, `  }`, ``);
  exports.push(`  static Object box(int k, double v) {`, `    switch (k) {`, `      case 2: return Integer.valueOf((int) v);`, `      case 4: return Double.valueOf(v);`, `      case 5: return Float.valueOf((float) v);`, `      case 6: return Boolean.valueOf(v != 0);`, `      case 7: return Character.valueOf((char) v);`, `      case 8: return Short.valueOf((short) v);`, `      case 9: return Byte.valueOf((byte) v);`, `      default: return null;`, `    }`, `  }`, ``);
  exports.push(`  static int kind(Object o) {`, `    if (o instanceof String) return 1;`, `    if (o instanceof Integer) return 2;`, `    if (o instanceof Long) return 3;`, `    if (o instanceof Double) return 4;`, `    if (o instanceof Float) return 5;`, `    if (o instanceof Boolean) return 6;`, `    if (o instanceof Character) return 7;`, `    if (o instanceof Short) return 8;`, `    if (o instanceof Byte) return 9;`, `    return 0;`, `  }`, ``);
  exports.push(`  static double numOf(Object o) {`, `    if (o instanceof Number) return ((Number) o).doubleValue();`, `    if (o instanceof Boolean) return ((Boolean) o) ? 1 : 0;`, `    if (o instanceof Character) return ((Character) o).charValue();`, `    return 0;`, `  }`, ``);
  // Mod collections where the game takes a List/Set/Map/Collection/Iterable: a game copy.
  exports.push(`  static Object newColl(int k) {`, `    if (k == 1) return new java.util.ArrayList<Object>();`, `    if (k == 2) return new java.util.LinkedHashSet<Object>();`, `    return new java.util.LinkedHashMap<Object, Object>();`, `  }`, ``);
  exports.push(`  @SuppressWarnings("unchecked")`, `  static void collAdd(Object c, Object v) {`, `    ((java.util.Collection<Object>) c).add(v);`, `  }`, ``);
  exports.push(`  @SuppressWarnings("unchecked")`, `  static void mapPut(Object m, Object k, Object v) {`, `    ((java.util.Map<Object, Object>) m).put(k, v);`, `  }`, ``);
  exports.push(...exportFn(backend, "lmNewColl", "Ljava/lang/Object;", ["int k"], "newColl(k)"));
  exports.push(...exportFn(backend, "lmCollAdd", "V", ["int c", "int v"], "collAdd(H.get(c), H.get(v))"));
  exports.push(...exportFn(backend, "lmMapPut", "V", ["int m", "int k", "int v"], "mapPut(H.get(m), H.get(k), H.get(v))"));
  // A game stream's elements (consumed) for a page stream (handles.ts fromGameStream).
  exports.push(...exportFn(backend, "lmStreamArr", "Ljava/lang/Object;", ["int s"], "java.util.stream.StreamSupport.stream(((java.util.stream.BaseStream<?, ?>) H.get(s)).spliterator(), false).toArray()"));
  // Optionals both ways (RenderPipeline.Builder.withDepthStencilState(Optional), Optional returns).
  exports.push(...exportFn(backend, "lmOpt", "Ljava/util/Optional;", ["int v"], "java.util.Optional.ofNullable(H.get(v))"));
  exports.push(...exportFn(backend, "lmOptGet", "Ljava/lang/Object;", ["int o"], "((java.util.Optional<?>) H.get(o)).orElse(null)"));
  exports.push(...exportFn(backend, "lmIterOf", "Ljava/lang/Object;", ["int c"], "((java.util.Collection<?>) H.get(c)).iterator()"));
  exports.push(...exportFn(backend, "lmArrLen", "I", ["int a"], "arrLen(H.get(a))"));
  exports.push(...exportFn(backend, "lmArrGet", "Ljava/lang/Object;", ["int a", "int i"], "((Object[]) H.get(a))[i]"));
  exports.push(...exportFn(backend, "lmArrSet", "V", ["int a", "int i", "int v"], "((Object[]) H.get(a))[i] = H.get(v)"));
  exports.push(...exportFn(backend, "lmArrGetN", "D", ["int a", "int i"], "arrNum(H.get(a), i)"));
  exports.push(...exportFn(backend, "lmArrSetN", "V", ["int a", "int i", "double v"], "arrSetNum(H.get(a), i, v)"));
  exports.push(...exportFn(backend, "lmArrGetJ", "J", ["int a", "int i"], "((long[]) H.get(a))[i]"));
  exports.push(...exportFn(backend, "lmArrSetJ", "V", ["int a", "int i", "long v"], "((long[]) H.get(a))[i] = v"));
  exports.push(...exportFn(backend, "lmStr", "Ljava/lang/Object;", ["String s"], "s"));
  exports.push(...exportFn(backend, "lmBox", "Ljava/lang/Object;", ["int k", "double v"], "box(k, v)"));
  exports.push(...exportFn(backend, "lmBoxJ", "Ljava/lang/Object;", ["long v"], "Long.valueOf(v)"));
  exports.push(...exportFn(backend, "lmKind", "I", ["int h"], "kind(H.get(h))"));
  exports.push(...exportFn(backend, "lmStrOf", "Ljava/lang/String;", ["int h"], "(String) H.get(h)"));
  exports.push(...exportFn(backend, "lmNumOf", "D", ["int h"], "numOf(H.get(h))"));
  exports.push(...exportFn(backend, "lmLongOf", "J", ["int h"], "((Long) H.get(h)).longValue()"));
  // The last Java exception a bridge export saw: "class\nmessage" (the page turns it into a Java
  // exception mod code can catch), then forgotten.
  exports.push(`  static Throwable lastError;`, ``, `  static String lastErrorText() {`, `    Throwable t = lastError;`, `    lastError = null;`, `    if (t == null) return null;`, `    String m = t.getMessage();`, `    return t.getClass().getName() + (m != null ? "\\n" + m : "");`, `  }`, ``);
  // (TeaVM's Wasm builds keep no stack traces: the page names the game member it called instead.)
  exports.push(...exportFn(backend, "lmLastError", "Ljava/lang/String;", [], "lastErrorText()"));
  const installed = [...installs];
  const entryJ = entry ? jtype(`L${entry.name};`) : null;
  const hasMain = entry?.methods.some((m) => m.name === "main" && m.desc === "([Ljava/lang/String;)V");
  exports.push(`  public static void main(String[] args) {`, hasMain ? `    ${entryJ}.main(args);` : ``, `  }`, ``);
  for (const em of entry?.methods ?? []) {
    if (em.name === "main" || em.name === "<clinit>") continue;
    const sig = parseMethodDesc(em.desc);
    if ([...sig.params, sig.ret].some((d) => isObj(d))) continue; // only primitives and strings cross
    exports.push(...exportFnRaw(exportBackend, em.name, sig.ret, sig.params.map((p, i) => `${rawType(p)} a${i}`), `${entryJ}.${em.name}(${sig.params.map((p, i) => fromRaw(p, `a${i}`)).join(", ")})`));
  }

  const out = new Map<string, string>();
  const header = `// GENERATED by tools/hookgen.ts. Do not edit.\npackage modlab.gen;\n`;
  out.set(
    "modlab/gen/Hooks.java",
    `${header}\npublic final class Hooks {\n  private Hooks() {}\n\n  public static final boolean[] ON = new boolean[${Math.max(1, hookCount)}];\n  /** Call sites whose handlers let the game make the call itself (see c<id>). */\n  public static final boolean[] SPLIT = new boolean[${Math.max(1, hookCount)}];\n  static final int DEPTH = 64;\n${
      gated
        ? "\n  static boolean installed;\n\n  /** First hook on a client-only class: register the game functions with the page. */\n  static void install() {\n    installed = true;\n    Install.run();\n  }\n\n  static boolean serverInstalled;\n\n  /** First hook on a server class: in the integrated server's worker only, its generic functions (ServerInstall). */\n  static void serverInstall() {\n    serverInstalled = true;\n    ServerInstall.run();\n  }\n"
        : backend === "teavm"
          ? "\n  static {\n    Install.run();\n  }\n"
          : slots.length
            ? "\n  static {\n    JavaSlots.fill();\n  }\n"
            : ""
    }${slots.map((x) => `\n${x.iface}\n`).join("")}\n${hooks.join("\n")}\n}\n`,
  );
  if (backend === "teavm") out.set("modlab/gen/W.java", wovenSource(header));
  out.set("modlab/gen/N.java", `${header}\n${nativesSource(natives, backend)}`);
  out.set("modlab/gen/PN.java", `${header}\n${peerNativesSource(peerNatives, backend)}`);
  out.set("modlab/gen/Peer.java", `${header}\n/** Every peer (a game subclass standing in for a mod object): its page-side object id. */\npublic interface Peer {\n  int lm$id();\n}\n`);
  for (const [path, src] of peerSources) out.set(path, `${header}\n${src}`);
  out.set("modlab/gen/JavaSlots.java", `${header}\n/** Fills the Java-hook slots of shared classes (client side only). */\nfinal class JavaSlots {\n  private JavaSlots() {}\n\n  static void fill() {\n${slots.map((x) => x.fill).join("\n")}\n  }\n}\n`);
  out.set(
    "modlab/gen/JavaHookError.java",
    `${header}
/** A built-in Java hook threw: print it once per hook, never break the game. */
public final class JavaHookError {
  private JavaHookError() {}
  private static final java.util.HashSet<String> SEEN = new java.util.HashSet<>();

  public static void report(String where, Throwable t) {
    if (SEEN.add(where)) {
      System.err.println("[livemods] built-in hook " + where + " failed: " + t);
      t.printStackTrace();
    }
  }
}
`,
  );
  // Real clients (no @JSExport): the generated game functions (o/b/g/s/n/p*) spill into classes E0..En,
  // so no class goes past the class file's 65,535 constants (javac "too many constants": all 200 mods'
  // hooks and members in one Exports, run 47631516708). Install calls each where it lives.
  const home = new Map<string, string>();
  let mainLines = exports;
  if (exportBackend === "plain") {
    mainLines = [];
    const spills: string[][] = [];
    let n = 0;
    let block: string[] = [];
    const flush = () => {
      const text = block.join("\n");
      const m = /public static \S+ ((?:o|b|g|s|n|pn|ps|pg|pf)\d+)\(/.exec(text);
      const defs = block.filter((l) => /^\s*(?:public )?static [^=;]*\(.*\)\s*\{\s*$/.test(l)).length;
      if (m && defs === 1) {
        const k = Math.floor(n++ / SPILL_PER_CLASS);
        (spills[k] ??= []).push(...block.map((l) => l.replace(/^(\s*)lastError = /, "$1Exports.lastError = ")));
        home.set(m[1], `E${k}`);
      } else mainLines.push(...block);
      block = [];
    };
    for (const line of exports) {
      block.push(line);
      if (line === "") flush();
    }
    mainLines.push(...block);
    spills.forEach((lines, k) => out.set(`modlab/gen/E${k}.java`, `${header}\n/** Generated game functions (part ${k + 1} of ${spills.length}); Install calls them. */\nfinal class E${k} {\n  private E${k}() {}\n\n${lines.join("\n")}\n}\n`));
  }
  out.set("modlab/gen/Exports.java", `${header}\npublic final class Exports {\n  private Exports() {}\n\n${mainLines.join("\n")}\n}\n`);
  if (backend === "teavm") out.set("modlab/gen/Install.java", installSource(header, installed, home, exportBackend === "plain" ? out : undefined));
  // The integrated server's module (server mixins, TASKS-90 D2): the functions that reach no client-only
  // class, registered in the worker only (Install's would pull client classes into the server link).
  if (backend === "teavm") out.set("modlab/gen/ServerInstall.java", installSource(header, installed.filter((f) => SERVER_SAFE.test(f.name)), home, exportBackend === "plain" ? out : undefined, "ServerInstall"));
  out.set(
    "modlab/gen/H.java",
    `${header}
/** Object <-> integer handle table. Handles are never freed in this version (see docs/RUNTIME.md). */
public final class H {
  private H() {}
  private static final java.util.IdentityHashMap<Object, Integer> IDS = new java.util.IdentityHashMap<>();
  private static Object[] objs = new Object[256];
  private static int next = 1;

  public static int of(Object o) {
    if (o == null) return 0;
    Integer i = IDS.get(o);
    if (i != null) return i;
    int n = next++;
    if (n >= objs.length) objs = java.util.Arrays.copyOf(objs, objs.length * 2);
    objs[n] = o;
    IDS.put(o, n);
    return n;
  }

  public static Object get(int h) {
    return h > 0 && h < next ? objs[h] : null;
  }

  /** Unchecked cast for arguments of generic methods (<T extends A & B> T m(T)). */
  @SuppressWarnings("unchecked")
  public static <X> X u(Object o) {
    return (X) o;
  }
}
`,
  );
  out.set(
    "modlab/gen/HookCancel.java",
    `${header}
/** Thrown by a call-site hook to return from the enclosing method; caught by that method's wrapper. */
public final class HookCancel extends RuntimeException {
  public static final HookCancel I = new HookCancel();

  private HookCancel() {
    super();
  }

  @Override
  public Throwable fillInStackTrace() {
    return this;
  }
}
`,
  );
  if (backend === "jvm") {
    out.set(
      "modlab/gen/JvmDispatch.java",
      `${header}
/** Desktop-JVM stand-in for the JS runtime (tests and debugging). */
public interface JvmDispatch {
  int fireVoid(int id, int self, Object[] args);
  Object fireValue(int id, int self, Object v, Object[] args);
  Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing);
  default Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing, Object[] locals) {
    return fireCall(id, self, recv, args, enclosing);
  }
  /** Split call sites: before the game's own call (injects before); then after it, with its value. */
  default int fireCallPre(int id, int self, int recv, Object[] args, Object[] enclosing, Object[] locals) {
    return 0;
  }
  default Object fireCallPost(int id, int self, Object v, Object[] enclosing, Object[] locals) {
    return v;
  }
  Object fireConst(int id, int self, Object v, Object[] enclosing);
  Object fireArg(int id, int self, Object v, Object[] enclosing);
  Object fireMethod(int id, int self, Object[] args);
  int takeCancel();
  Object cancelValue();
  /** Peers: the game called method k of the mod object behind peer id o. */
  default Object peerCall(int k, int o, Object[] args) {
    return null;
  }
  /** Peers: '1' per method index the mod object overrides. */
  default String peerMask(int o) {
    return "";
  }

  final class Holder {
    private Holder() {}
    public static JvmDispatch d;
  }
}
`,
    );
  }
  void J;
  return out;
}

/**
 * Self-install: when the game first touches Hooks, every game function the page needs is handed to
 * globalThis.modlab.game, then modlab.gameReady() is called. So the page never has to find TeaVM's
 * exports, whatever loader the client uses.
 *
 * One TeaVM @JSFunctor per call shape (return + parameter types), not per function: each shape gets a
 * dispatcher `d<n>(id, args...)` switching to the export, and a name table makes `game[name](...)`
 * call its shape's dispatcher with its id. (One functor class per function made a build with ~18k
 * functions take hours to compile.)
 */
/** Generated game functions per spill class (E0, E1, ...): small enough for the class file's constant pool. */
const SPILL_PER_CLASS = 1200;

function installSource(header: string, fns: { name: string; ret: string; params: string[] }[], home: ReadonlyMap<string, string> = new Map(), extra?: Map<string, string>, cls = "Install"): string {
  const server = cls !== "Install";
  const dspName = server ? "SDsp" : "Dsp";
  const shapes = new Map<string, { n: number; ret: string; params: string[]; names: string[] }>();
  const skipped: string[] = [];
  for (const f of fns) {
    // JSO has no portable long mapping: long values cross as decimal strings (exact), converted here
    // and by the name table's wrapper (BigInt <-> string) on the page side.
    const key = `${f.ret}(${f.params.join(",")})`;
    let sh = shapes.get(key);
    if (!sh) shapes.set(key, (sh = { n: shapes.size, ret: f.ret, params: f.params, names: [] }));
    sh.names.push(f.name);
  }
  const lines: string[] = [];
  const regs: string[] = [];
  const table: string[] = [];
  const CASES = 400;
  const dsp: string[][] = [];
  let dspCount = 0;
  for (const sh of shapes.values()) {
    const { n } = sh;
    const L = (t: string) => (t === "long" ? "String" : t);
    const ret = L(sh.ret);
    const params = sh.params.map(L);
    const ps = params.map((t, i) => `${t} a${i}`);
    const args = sh.params.map((t, i) => (t === "long" ? `Long.parseLong(a${i})` : `a${i}`)).join(", ");
    const call = (e: string) => (sh.ret === "long" ? `Long.toString(${e})` : e);
    const all = ["int id", ...ps].join(", ");
    const pass = ["id", ...params.map((_, i) => `a${i}`)].join(", ");
    const longMark = sh.ret === "long" || sh.params.includes("long") ? `${sh.params.map((t, i) => (t === "long" ? i : -1)).filter((i) => i >= 0).join(",")}${sh.ret === "long" ? ",R" : ""}` : "";
    lines.push(`  @org.teavm.jso.JSFunctor`, `  public interface D${n} extends org.teavm.jso.JSObject {`, `    ${ret} invoke(${all});`, `  }`, ``);
    lines.push(`  @org.teavm.jso.JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); var g = m.game || (m.game = {}); (g.$d || (g.$d = {}))[${n}] = f;")`, `  static native void regD${n}(D${n} f);`, ``);
    const parts = Math.ceil(sh.names.length / CASES);
    const where: string[] = [];
    for (let c = 0; c < parts; c++) {
      const names = sh.names.slice(c * CASES, (c + 1) * CASES);
      // With a home map (real clients), the case methods go to classes Dsp<k> (30 each), so Install's
      // constant pool stays small however many functions there are.
      const k = extra ? Math.floor(dspCount++ / 30) : -1;
      const out = k >= 0 ? (dsp[k] ??= []) : lines;
      where.push(k >= 0 ? `${dspName}${k}.` : "");
      out.push(`  static ${ret} d${n}_${c}(${all}) {`, `    switch (id) {`);
      names.forEach((name, i) => {
        const cls = home.get(name) ?? "Exports";
        out.push(ret === "void" ? `      case ${c * CASES + i}: ${cls}.${name}(${args}); return;` : `      case ${c * CASES + i}: return ${call(`${cls}.${name}(${args})`)};`);
      });
      out.push(`      default: throw new IllegalArgumentException("no game function " + id);`, `    }`, `  }`, ``);
    }
    const body = Array.from({ length: parts }, (_, c) => (c < parts - 1 ? `    if (id < ${(c + 1) * CASES}) ${ret === "void" ? `{ ${where[c]}d${n}_${c}(${pass}); return; }` : `return ${where[c]}d${n}_${c}(${pass});`}` : `    ${ret === "void" ? "" : "return "}${where[c]}d${n}_${c}(${pass});`));
    lines.push(`  static ${ret} d${n}(${all}) {`, ...body, `  }`, ``);
    regs.push(`    regD${n}(${cls}::d${n});`);
    sh.names.forEach((name, i) => table.push(longMark ? `${name} ${n} ${i} ${longMark}` : `${name} ${n} ${i}`));
  }
  dsp.forEach((l, k) => extra?.set(`modlab/gen/${dspName}${k}.java`, `${header}\n/** Game function dispatch (part ${k + 1} of ${dsp.length}); ${cls} registers the entry points. */\nfinal class ${dspName}${k} {\n  private ${dspName}${k}() {}\n\n${l.join("\n")}\n}\n`));
  // The name table, in string constants well under the class-file limit (65535 bytes each).
  const chunks: string[] = [];
  let cur = "";
  for (const e of table) {
    if (cur.length + e.length + 1 > 20000) {
      chunks.push(cur);
      cur = "";
    }
    cur += (cur ? ";" : "") + e;
  }
  if (cur) chunks.push(cur);
  // Entries "name shape id [longs]": longs lists the long parameters' positions (",R": a long result),
  // passed as decimal strings and given back as BigInt.
  const script =
    "var g = globalThis.modlab.game, d = g.$d; s.split(';').forEach(function (e) { var p = e.split(' '); var f = d[+p[1]], id = +p[2]; if (p.length > 3) { var ls = p[3].split(','), r = ls.indexOf('R') >= 0, li = ls.filter(function (x) { return x !== 'R' && x !== ''; }).map(Number); g[p[0]] = function () { var a = [id]; for (var i = 0; i < arguments.length; i++) a.push(li.indexOf(i) >= 0 ? String(arguments[i]) : arguments[i]); var v = f.apply(null, a); return r ? BigInt(v) : v; }; } else g[p[0]] = function () { var a = [id]; for (var i = 0; i < arguments.length; i++) a.push(arguments[i]); return f.apply(null, a); }; });";
  return `${header}
/** GENERATED: registers game functions with the page (see javagen.ts installSource).${skipped.length ? ` Not installed (long values): ${skipped.join(", ")}.` : ""} */
final class ${cls} {
  private ${cls}() {}

  private static boolean done;
${server ? `
  /** The integrated server's worker (no document; importScripts): the page realm keeps Install's. */
  @org.teavm.jso.JSBody(script = "return typeof document === 'undefined' && typeof importScripts === 'function';")
  static native boolean inWorker();
` : ""}
${lines.join("\n")}
  @org.teavm.jso.JSBody(params = {"s"}, script = "${script}")
  static native void names(String s);

  @org.teavm.jso.JSBody(script = "var m = globalThis.modlab; if (m && typeof m.gameReady === 'function') m.gameReady();")
  static native void ready();

  static void run() {
    if (done) return;
    done = true;
${server ? "    if (!inWorker()) return;" : ""}
    W.off = W.never();
    if (W.off) W.keep();
${server ? "" : "    JavaSlots.fill();"}
${regs.join("\n")}
${chunks.map((c) => `    names("${c}");`).join("\n")}
    ready();
  }
}
`;
}

/**
 * Generic calls for hooks woven into the Wasm at load (docs/HANDOFF.md §0.9, spikes/wasm-weave): the same
 * for every mod set. TeaVM turns each @JSBody native into an inline call through its generic JS-function
 * imports, so woven code calls these Java wrappers instead; each carries a block that never runs and keeps
 * it over TeaVM's inlining limits (FULL: 20 instructions; ADVANCED: 100 for a method used once), so it stays
 * a function the weaver finds by name ("modlab.gen.W::fire").
 */
function wovenSource(header: string): string {
  const pad = `    if (off) { ${Array.from({ length: 40 }, (_, i) => `sink = sink * ${i + 3} + ${i + 1} ^ (sink >>> ${(i % 7) + 1});`).join(" ")} }`;
  return `${header}
/** GENERATED: generic calls for woven hooks (see javagen.ts wovenSource). */
public final class W {
  private W() {}

  static boolean off;
  static int sink;

  @org.teavm.jso.JSBody(script = "return false;")
  static native boolean never();

  @org.teavm.jso.JSBody(params = {"id", "self"}, script = "return globalThis.modlab.fireVoid(id, self);")
  static native int fireN(int id, int self);

  @org.teavm.jso.JSBody(params = {"id", "self", "a"}, script = "return globalThis.modlab.fireVoid(id, self, a);")
  static native int fireIN(int id, int self, int a);

  @org.teavm.jso.JSBody(script = "return globalThis.modlab.takeCancel();")
  static native int takeCancelN();

  @org.teavm.jso.JSBody(script = "return globalThis.modlab.cancelValue();")
  static native int cancelIntN();

  /** A woven HEAD hook: the page's fireVoid(id, self); 1 = cancelled. */
  public static int fire(int id, int self) {
${pad}
    return fireN(id, self);
  }

  /** The same with one int-sized argument (a handle or a number). */
  public static int fireI(int id, int self, int a) {
${pad}
    return fireIN(id, self, a);
  }

  public static int takeCancel() {
${pad}
    return takeCancelN();
  }

  public static int cancelInt() {
${pad}
    return cancelIntN();
  }

  /** Woven hooks on (ids from 100000, set by the page through setWoven): woven code skips the page otherwise.
   *  1 << 18: a redirect slot per game method (live weaving) needs well over 65,536 (LM_WOVEN_FLAGS). */
  static final boolean[] ON = new boolean[1 << 18];

  public static boolean on(int id) {
${pad}
    final int i = id - 100000;
    return i >= 0 && i < ON.length && ON[i];
  }

  public static void setOn(int id, int on) {
    final int i = id - 100000;
    if (i >= 0 && i < ON.length) ON[i] = on != 0;
  }

  /** A handle's object (a woven hook's changed return value). */
  public static Object obj(int h) {
${pad}
    return H.get(h);
  }

  /** Keeps every function above in the module (called on a path TeaVM can't prove dead). */
  static void keep() {
    sink += fire(sink, sink) + fireI(sink, sink, sink) + takeCancel() + cancelInt() + (on(sink) ? 1 : 0) + (obj(sink) != null ? 1 : 0);
  }
}
`;
}

/** Export name part for an array type: "[Lnet/minecraft/core/Direction;" -> "Lnet_minecraft_core_Direction" (one dimension). */
export function arrayExportName(desc: string): string {
  return desc.slice(1).replace(/;$/, "").replace(/\//g, "_");
}

function exportFnRaw(backend: string, name: string, ret: string, params: string[], expr: string): string[] {
  const ann = backend === "teavm" ? "  @org.teavm.jso.JSExport\n" : "";
  const R = ret === "V" ? "void" : rawType(ret);
  const body = ret === "V" ? `      ${expr};` : `      return ${toRaw(ret, expr)};`;
  // Game and library methods may declare checked exceptions (IOException...): rethrown unchecked.
  // The exception is kept for lmLastError (the page reads its class and message: TeaVM can't always).
  return [`${ann}  public static ${R} ${name}(${params.join(", ")}) {`, `    try {`, body, `    } catch (RuntimeException | Error e) {`, `      lastError = e;`, `      throw e;`, `    } catch (Throwable t) {`, `      lastError = t;`, `      throw new RuntimeException(t);`, `    }`, `  }`, ``];
}

function setterFnRaw(backend: string, name: string, desc: string, target: string): string[] {
  const ann = backend === "teavm" ? "  @org.teavm.jso.JSExport\n" : "";
  return [`${ann}  public static void ${name}(int self, ${rawType(desc)} v) {`, `    ${target} = ${fromRaw(desc, "v")};`, `  }`, ``];
}

function nativesSource(natives: Native[], backend: "teavm" | "jvm"): string {
  const lines: string[] = ["final class N {", "  private N() {}", ""];
  const cv = [
    ["cvI", "int"],
    ["cvF", "float"],
    ["cvD", "double"],
    ["cvJ", "long"],
    ["cvS", "String"],
  ];
  const wide = widePushers();
  if (backend === "teavm") {
    lines.push(`  @org.teavm.jso.JSBody(script = "return globalThis.modlab.takeCancel();")`, `  static native int takeCancel();`, ``);
    for (const [n, t] of cv) lines.push(`  @org.teavm.jso.JSBody(script = "return globalThis.modlab.cancelValue();")`, `  static native ${t} ${n}();`, ``);
    for (const nat of natives) {
      const args = [...nat.plain, ...nat.arrays.map((a) => `[${a.join(", ")}]`)].join(", ");
      const call = `globalThis.modlab.${nat.op}(${args})`;
      const script = nat.voidCall ? `${call}; return 0;` : `return ${call};`;
      lines.push(...jsBody(nat.name, nat.ret, nat.params, script, wide));
    }
    lines.push(...wide.pushers());
  } else {
    const D = "JvmDispatch.Holder.d";
    const conv = (t: string, e: string) => (t === "int" ? `((Number) ${e}).intValue()` : t === "float" ? `((Number) ${e}).floatValue()` : t === "double" ? `((Number) ${e}).doubleValue()` : t === "long" ? `((Number) ${e}).longValue()` : `(String) ${e}`);
    lines.push(`  static int takeCancel() { return ${D}.takeCancel(); }`, ``);
    for (const [n, t] of cv) lines.push(`  static ${t} ${n}() { return ${conv(t, `${D}.cancelValue()`)}; }`, ``);
    for (const nat of natives) {
      const arr = (a: string[]) => `new Object[] {${a.join(", ")}}`;
      let call: string;
      switch (nat.op) {
        case "fireVoid":
          call = `${D}.fireVoid(id, self, ${arr(nat.plain.slice(2))})`;
          break;
        case "fireValue":
          call = `${D}.fireValue(id, self, v, ${arr(nat.plain.slice(3))})`;
          break;
        case "fireCall":
          call = `${D}.fireCall(id, self, recv, ${arr(nat.arrays[0])}, ${arr(nat.arrays[1])}${nat.arrays[2] ? `, ${arr(nat.arrays[2])}` : ""})`;
          break;
        case "fireConst":
        case "fireArg":
          call = `${D}.${nat.op}(id, self, v, ${arr(nat.arrays[0])})`;
          break;
        case "fireMethod":
          call = `${D}.fireMethod(id, self, ${arr(nat.arrays[0])})`;
          break;
        case "fireCallPre":
          call = `${D}.fireCallPre(id, self, recv, ${arr(nat.arrays[0])}, ${arr(nat.arrays[1])}, ${arr(nat.arrays[2] ?? [])})`;
          break;
        case "fireCallPost":
          call = `${D}.fireCallPost(id, self, ${nat.plain[2]}, ${arr(nat.arrays[0])}, ${arr(nat.arrays[1] ?? [])})`;
          break;
      }
      const body = nat.voidCall ? `${call}; return 0;` : nat.op === "fireVoid" || nat.op === "fireCallPre" ? `return ${call};` : `return ${conv(nat.ret, call)};`;
      lines.push(`  static ${nat.ret} ${nat.name}(${nat.params.map(([t, n]) => `${t} ${n}`).join(", ")}) { ${body} }`, ``);
    }
  }
  lines.push("}");
  return lines.join("\n") + "\n";
}

const defaultReturn = (d: string): string => (d === "V" ? "return;" : d === "Z" ? "return false;" : isObj(d) || d === STRING ? "return null;" : d === "J" ? "return 0L;" : d === "F" ? "return 0f;" : d === "D" ? "return 0d;" : d === "C" ? "return (char) 0;" : d === "B" ? "return (byte) 0;" : d === "S" ? "return (short) 0;" : "return 0;");

/** Java source of one peer class (see peers.ts). */
export function peerClassSource(p: GenPeer): string {
  const L: string[] = [];
  const sup = p.superName === "java/lang/Object" ? "" : ` extends ${jtype(`L${p.superName};`)}`;
  const ifs = ` implements ${[...p.interfaces.map((i) => jtype(`L${i};`)), "Peer"].join(", ")}`;
  L.push(`/*@peer ${p.key}*/`, `@SuppressWarnings({"unchecked", "rawtypes", "deprecation", "removal"})`, `public class ${p.cls}${sup}${ifs} {`);
  L.push(`  public final int lm$o;`, `  private final String lm$m;`, ``);
  for (const c of p.ctors) {
    const sig = parseMethodDesc(c.desc);
    const ps = sig.params.map((x, i) => `${jtype(x)} a${i}`);
    const args = sig.params.map((x, i) => (c.tv?.[i] && isObj(x) ? `H.u(a${i})` : `a${i}`)).join(", ");
    L.push(`  /*@peer ${p.key}#<init>${c.desc}*/`, `  public ${p.cls}(${["int lm$o", ...ps].join(", ")}) {`, `    super(${args});`, `    this.lm$o = lm$o;`, `    this.lm$m = PN.mask(lm$o);`, `  }`, ``);
  }
  L.push(`  public int lm$id() {`, `    return lm$o;`, `  }`, ``);
  L.push(`  private boolean lm$h(int k) {`, `    String m = lm$m;`, `    return m != null && k < m.length() && m.charAt(k) == '1';`, `  }`, ``);
  for (const m of p.methods) {
    const sig = parseMethodDesc(m.desc);
    const R = jtype(sig.ret);
    const ps = sig.params.map((x, i) => `${jtype(x)} a${i}`).join(", ");
    const args = sig.params.map((x, i) => (m.tv?.[i] && isObj(x) ? `H.u(a${i})` : isObj(x) ? `(${jtype(x)}) a${i}` : `a${i}`)).join(", ");
    const superCall = m.abstract ? null : `${m.via ? `${jtype(`L${m.via};`)}.super` : "super"}.${m.name}(${args})`;
    const ret = sig.ret === "V";
    const th = m.throws?.length ? ` throws ${m.throws.map((t) => jtype(`L${t};`)).join(", ")}` : "";
    L.push(`  /*@peer ${p.key}#${m.name}${m.desc}*/`);
    if (!m.final && !(m.noJs && !m.abstract)) {
      L.push(`  public ${R} ${m.name}(${ps})${th} {`);
      if (!m.noJs) {
        const call = `PN.k${m.gid}(${["lm$o", ...sig.params.map((x, i) => toRaw(x, `a${i}`))].join(", ")})`;
        L.push(`    if (lm$h(${m.k})) {`, ret ? `      ${call};\n      return;` : `      return ${fromRaw(sig.ret, call)};`, `    }`);
      }
      L.push(superCall ? (ret ? `    ${superCall};` : `    return ${superCall};`) : `    ${defaultReturn(sig.ret)}`, `  }`);
    }
    if (superCall && !m.noJs) L.push(`  public ${R} s$${m.gid}(${ps})${th} {`, ret ? `    ${superCall};` : `    return ${superCall};`, `  }`);
    L.push(``);
  }
  for (const f of p.fields) {
    if (f.desc === "J") continue;
    const T = jtype(f.desc);
    L.push(`  /*@peer ${p.key}#field:${f.name}:${f.desc}*/`, `  public ${T} g$${f.gid}() {`, `    return super.${f.name};`, `  }`);
    if (!f.final) L.push(`  public void f$${f.gid}(${T} v) {`, `    super.${f.name} = v;`, `  }`);
    L.push(``);
  }
  L.push(`}`);
  return L.join("\n") + "\n";
}

/**
 * A @JSBody native, or for more than WIDE_JS parameters (TeaVM's Wasm GC JS calls take at most 32: "Index 33
 * out of bounds for length 32", run 47678286698) a Java method that pushes each argument to a page-side
 * list through typed one-argument natives, then calls a no-argument native running the same script with
 * the arguments spread back into their names.
 */
const WIDE_JS = Number(process.env.LM_WIDE_JS) || 24; // LM_WIDE_JS: tests only
function widePushers() {
  const types = new Set<string>();
  return {
    use(t: string): string {
      types.add(t);
      return `lmPush_${t.replace(/[^A-Za-z0-9]/g, "_")}`;
    },
    pushers(): string[] {
      return [...types].flatMap((t) => [`  @org.teavm.jso.JSBody(params = {"v"}, script = "var m = globalThis.modlab; (m.$wide || (m.$wide = [])).push(v);")`, `  static native void lmPush_${t.replace(/[^A-Za-z0-9]/g, "_")}(${t} v);`, ``]);
    },
  };
}
function jsBody(name: string, ret: string, params: [string, string][], script: string, wide: ReturnType<typeof widePushers>): string[] {
  const names = params.map((p) => p[1]);
  if (params.length <= WIDE_JS)
    return [`  @org.teavm.jso.JSBody(params = {${names.map((n) => `"${n}"`).join(", ")}}, script = "${script}")`, `  static native ${ret} ${name}(${params.map(([t, n]) => `${t} ${n}`).join(", ")});`, ``];
  const spread = `var m = globalThis.modlab; var a = m.$wide || []; m.$wide = []; return (function(${names.join(", ")}) { ${script} })(...a);`;
  return [
    `  static ${ret} ${name}(${params.map(([t, n]) => `${t} ${n}`).join(", ")}) {`,
    ...params.map(([t, n]) => `    ${wide.use(t)}(${n});`),
    `    ${ret === "void" ? "" : "return "}${name}$w();`,
    `  }`,
    `  @org.teavm.jso.JSBody(script = "${spread}")`,
    `  static native ${ret} ${name}$w();`,
    ``,
  ];
}

function peerNativesSource(natives: { name: string; k: number; ret: string; params: string[] }[], backend: "teavm" | "jvm"): string {
  const L: string[] = ["/** Peers' calls into the page (see peers.ts). */", "final class PN {", "  private PN() {}", ""];
  const wide = widePushers();
  if (backend === "teavm") {
    L.push(`  @org.teavm.jso.JSBody(params = {"o"}, script = "return globalThis.modlab.peerMask(o);")`, `  static native String mask(int o);`, ``);
    for (const n of natives) {
      const names = n.params.map((_, i) => `a${i}`);
      const call = `globalThis.modlab.peerCall(o, ${n.k}, [${names.join(", ")}])`;
      L.push(...jsBody(n.name, n.ret, [["int", "o"], ...n.params.map((t, i) => [t, `a${i}`] as [string, string])], `return ${call};`, wide));
    }
    L.push(...wide.pushers());
  } else {
    const D = "JvmDispatch.Holder.d";
    const conv = (t: string, e: string) => (t === "int" ? `((Number) ${e}).intValue()` : t === "float" ? `((Number) ${e}).floatValue()` : t === "double" ? `((Number) ${e}).doubleValue()` : t === "long" ? `((Number) ${e}).longValue()` : `(String) ${e}`);
    L.push(`  static String mask(int o) {`, `    return ${D}.peerMask(o);`, `  }`, ``);
    for (const n of natives) {
      const call = `${D}.peerCall(${n.k}, o, new Object[] {${n.params.map((_, i) => `a${i}`).join(", ")}})`;
      L.push(`  static ${n.ret} ${n.name}(${["int o", ...n.params.map((t, i) => `${t} a${i}`)].join(", ")}) {`, `    Object r = ${call};`, `    return r == null ? ${n.ret === "String" ? "null" : "0"} : ${conv(n.ret, "r")};`, `  }`, ``);
    }
  }
  L.push("}");
  return L.join("\n") + "\n";
}
