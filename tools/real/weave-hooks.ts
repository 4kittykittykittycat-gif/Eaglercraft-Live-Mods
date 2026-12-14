/**
 * Post-link weaving: the hooks the mods ask for that the build didn't compile in, added to the linked
 * classes.wasm instead (docs/HANDOFF.md §0.9). The TeaVM link's memory no longer limits how many hooks
 * there are: a woven hook costs a few bytes in one function body.
 *
 *   npx tsx tools/real/weave-hooks.ts <classes.wasm> <classes.names.json> <hooktable.json> <requests decl> <official classes dir> <report.json>
 *
 * Rewrites classes.wasm in place (only after the woven module validates) and appends the woven hooks to
 * hooktable.json, so the page binds mods to them like compiled hooks.
 *
 * What gets woven: @Inject-style hooks at HEAD and at RETURN / TAIL of void methods; and on methods that
 * return an int-sized value or an object (not String, long, float, double): cancellable HEAD (the value from
 * W::cancelInt) and RETURN / TAIL hooks that see or change the value (@ModifyReturnValue, CallbackInfoReturnable).
 * Strings cross woven exports as handles (the page converts them with lmStr / lmStrOf). Those wrap the method: its body is copied into a new function, and a prologue on the original calls the
 * copy, then a new "post" function (the value as its first parameter) fires each hook with the value
 * pushed last (WOVEN_ARG.VALUE) and takes the page's answer as the new value, objects through W::obj / H::get. The woven code calls the build's generic
 * modlab.gen.W::fireI once per argument (ids WOVEN_ARG_*, the page stacks them) and W::fire for the hook
 * itself; objects go through modlab.gen.H::of (a handle), longs and doubles as two 32-bit halves.
 * The game method is found by name in the module ("pkg.Class::name", TeaVM's names) and told apart from
 * its overloads by the official class file's descriptors and the Wasm parameter types; anything
 * ambiguous is left out and listed in the report.
 */
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseClass } from "../../src/classfile.ts";
import { parseMethodDesc } from "../../src/runtime/values.ts";
import { builtinEventHooks } from "../../src/runtime/fabric.ts";
import { I, WasmModule, addCopy, addFunc, applyEdits, newEdits, readS, s as sleb, u, walkBody, type FuncType } from "../../spikes/wasm-weave/weave.ts";

/** Argument pushes (W.fireI(id, 0, x)); the page (src/web/page.ts wovenArg) rebuilds the values. */
export const WOVEN_ARG = { REDIRECT: 99985, ARG: 99986, METHOD: 99987, CALL_STATIC: 99988, CALL: 99989, INT: 99990, LONG_LO: 99991, LONG_HI: 99992, FLOAT: 99993, DOUBLE_LO: 99994, DOUBLE_HI: 99995, STRING: 99996, BOOL: 99997, VALUE: 99998 } as const;
export const WOVEN_FIRST_ID = 100000;

interface Req {
  owner: string;
  method: string;
  at: string;
  cancellable?: boolean;
  modifyReturn?: boolean;
  static?: boolean;
  /** INVOKE: "Lowner;name(desc)ret", which call (0-based), a string constant before it, locals wanted. */
  target?: string;
  ordinal?: number;
  ldc?: string;
  locals?: boolean;
  /** ARG: the parameter's type (the first parameter of that type) or its index. */
  argType?: string;
  param?: number;
}
interface Built {
  id: number;
  owner: string;
  method: string;
  at: string;
}

const ACC_STATIC = 0x0008;
const ACC_ABSTRACT = 0x0400;
const ACC_NATIVE = 0x0100;

/**
 * A mixin method selector: "name", "name(desc)", "name*" (every overload), "Lowner;name(desc)" (owner
 * prefix, dropped: the request's owner is the class).
 */
export function selector(method: string): { name: string; wantDesc: string | null } {
  const m = method.replace(/^L[^;(]+;/, "");
  const p = m.indexOf("(");
  return { name: (p < 0 ? m : m.slice(0, p)).replace(/\*$/, ""), wantDesc: p < 0 ? null : m.slice(p) };
}

function main(): void {
  const [wasmPath, namesPath, tablePath, reqPath, officialDir, reportPath] = process.argv.slice(2);
  const report: Record<string, unknown> = {};
  const skipped: Record<string, string[]> = {};
  const skip = (why: string, what: string) => (skipped[why] ??= []).push(what);
  const t0 = Date.now();

  const table = JSON.parse(readFileSync(tablePath, "utf8")) as { hooks: (Built & Record<string, unknown>)[] };
  const builtKeys = new Set(table.hooks.map((h) => `${h.owner}.${h.method}@${h.at}`));
  const builtNames = new Set(table.hooks.map((h) => `${h.owner}.${h.method.split("(")[0]}@${h.at}`));
  const nextId = Math.max(WOVEN_FIRST_ID, ...table.hooks.map((h) => h.id + 1));
  const reqDecl = JSON.parse(readFileSync(reqPath, "utf8")) as { hooks: Req[]; classes?: Record<string, string[]> };
  // LM_WEAVE_SKIP_AT (diagnostics): hook positions not to weave, e.g. "INVOKE,METHOD". LM_WEAVE_SKIP_OWNER: a
  // prefix of "owner.method(desc)" to leave out (a class, or one method of it) (bisecting a woven hook that breaks the game).
  const skipAt = new Set((process.env.LM_WEAVE_SKIP_AT ?? "").split(",").filter(Boolean));
  const skipOwner = (process.env.LM_WEAVE_SKIP_OWNER ?? "").split(",").filter(Boolean);
  // LM_WEAVE_SKIP_CALL: call sites ("owner.method@INVOKE Ltarget;name(desc)ret", "|"-separated prefixes) left
  // out while the method's other hooks stay woven. Run 49172694746: Entity.setPosRaw's call to
  // SectionPos.blockToSectionCoord, woven for the first time (the bigger bridge kept it a function of its
  // own), trapped "illegal cast" on the first player position packet in 9 of 10 shards.
  const skipCall = (process.env.LM_WEAVE_SKIP_CALL ?? "").split("|").filter(Boolean);
  // The built-in Fabric events' hooks (src/runtime/fabric.ts): server tick/lifecycle events fire in the
  // server worker from these, whether or not a mod's mixin asked for the same method.
  const asked = new Set(reqDecl.hooks.map((h) => `${h.owner}.${selector(h.method).name}@${h.at}`));
  for (const e of builtinEventHooks()) if (!asked.has(`${e.owner}.${e.method}@${e.at}`)) reqDecl.hooks.push({ owner: e.owner, method: e.method, at: e.at });
  const allReqs = reqDecl.hooks.filter((h) => !skipAt.has(h.at) && !skipOwner.some((p) => `${h.owner}.${h.method}`.startsWith(p)));
  if (skipAt.size || skipOwner.length) console.log(`weave-hooks: skipping ${reqDecl.hooks.length - allReqs.length} requests (LM_WEAVE_SKIP_AT=${[...skipAt]} LM_WEAVE_SKIP_OWNER=${skipOwner})`);
  // The build's bridge (game members the page can call), next to the hook table: missing static methods
  // (and methods nothing can override) the mods use are woven as exports lmw_b<n> and added to it.
  const bridgePath = join(dirname(tablePath), "bridge.json");
  const bridge = existsSync(bridgePath) ? (JSON.parse(readFileSync(bridgePath, "utf8")) as { methods: Record<string, string>; fields?: Record<string, { get?: string; set?: string }> }) : null;
  // Static fields live in Wasm globals; their names come from <names>.globals.json (spikes/wasm-weave/names.ts).
  const globalsPath = namesPath.replace(/(\.names)?\.json$/, ".globals.json");
  const globalByName = new Map<string, number>();
  if (existsSync(globalsPath)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(globalsPath, "utf8")) as Record<string, string>)) globalByName.set(v, Number(k));
  report.globalNames = globalByName.size;
  // Instance fields live in the class's struct; names from <names>.fields.json (spikes/wasm-weave/names.ts).
  const fieldsPath = namesPath.replace(/(\.names)?\.json$/, ".fields.json");
  const structByName = new Map<string, { type: number; fields: Record<string, string> }>();
  if (existsSync(fieldsPath)) for (const [k, v] of Object.entries(JSON.parse(readFileSync(fieldsPath, "utf8")) as Record<string, { type: number; fields: Record<string, string> }>)) structByName.set(k, v);
  report.structNames = structByName.size;
  report.structSample = [...structByName.keys()].filter((n) => n.includes("minecraft")).slice(0, 5);
  report.globalSample = [...globalByName.keys()].filter((n) => n.includes("minecraft")).slice(0, 8);
  const reqs = allReqs.filter((h) => h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL");
  const invokeReqs = allReqs.filter((h) => h.at === "INVOKE" && h.target);
  const methodReqs = allReqs.filter((h) => h.at === "METHOD");
  const argReqs = allReqs.filter((h) => h.at === "ARG");
  // Built call sites, by enclosing method name and target (a request may name the method without its descriptor).
  const builtCalls = new Set(table.hooks.filter((h) => h.at === "INVOKE").map((h) => `${h.owner}.${h.method.split("(")[0]} ${String(h.target)} ${Number(h.ordinal ?? 0)}`));

  // Official class methods, on demand.
  const classes = new Map<string, { name: string; desc: string; access: number; calls: { owner: string; name: string; desc: string; opcode: number }[] }[] | null>();
  const classAccess = new Map<string, number>();
  const superOf = new Map<string, string | null>();
  const fieldsOf = new Map<string, { name: string; desc: string; access: number }[]>();
  const methodsOf = (owner: string) => {
    if (!classes.has(owner)) {
      const f = join(officialDir, `${owner}.class`);
      try {
        const cf = existsSync(f) ? parseClass(new Uint8Array(readFileSync(f))) : null;
        if (cf) {
          classAccess.set(owner, cf.access);
          superOf.set(owner, cf.superName);
          fieldsOf.set(owner, cf.fields.map((x) => ({ name: x.name, desc: x.desc, access: x.access })));
        }
        classes.set(
          owner,
          cf
            ? cf.methods.map((m) => ({
                name: m.name,
                desc: m.desc,
                access: m.access,
                calls: (m.code?.refs ?? []).flatMap((r) => (r.op === "invoke" ? [{ owner: r.owner, name: r.name, desc: r.desc, opcode: r.opcode }] : [])),
              }))
            : null,
        );
      } catch {
        classes.set(owner, null);
      }
    }
    return classes.get(owner)!;
  };

  const m = new WasmModule(new Uint8Array(readFileSync(wasmPath)));
  if (!m.names.size) for (const [k, v] of Object.entries(JSON.parse(readFileSync(namesPath, "utf8")) as Record<string, string>)) m.names.set(Number(k), v);
  const defined = (f: number) => f >= m.importedFuncs;
  const isI32 = (t: number[]) => t.length === 1 && t[0] === 0x7f;
  const isRef = (t: number[]) => t[0] === 0x63 || t[0] === 0x64 || (t[0] >= 0x69 && t[0] <= 0x74);
  const one = (re: RegExp, ok: (t: FuncType) => boolean, what: string) => {
    const fs = m.find(re).filter(defined).filter((f) => ok(m.typeOfFunc(f)));
    if (!fs.length) throw new Error(`no ${what} in the module`);
    return fs[0];
  };
  const fire = one(/^modlab\.gen\.W::fire$/, (t) => t.params.length === 2 && t.params.every(isI32) && t.results.length === 1 && isI32(t.results[0]), "W::fire");
  const fireI = one(/^modlab\.gen\.W::fireI$/, (t) => t.params.length === 3 && t.params.every(isI32) && t.results.length === 1 && isI32(t.results[0]), "W::fireI");
  const handleOf = one(/^modlab\.gen\.H::of$/, (t) => t.params.length === 1 && isRef(t.params[0]) && t.results.length === 1 && isI32(t.results[0]), "H::of");
  const takeCancelF = one(/^modlab\.gen\.W::takeCancel$/, (t) => t.params.length === 0 && t.results.length === 1 && isI32(t.results[0]), "W::takeCancel");
  const cancelInt = one(/^modlab\.gen\.W::cancelInt$/, (t) => t.params.length === 0 && t.results.length === 1 && isI32(t.results[0]), "W::cancelInt");
  // Handle -> object: W::obj (kept a function by its padding) or, in older builds, H::get if it survived inlining.
  const getObj = [/^modlab\.gen\.W::obj$/, /^modlab\.gen\.H::get$/]
    .map((re) => m.find(re).filter(defined).find((f) => {
      const t = m.typeOfFunc(f);
      return t.params.length === 1 && isI32(t.params[0]) && t.results.length === 1 && isRef(t.results[0]);
    }))
    .find((f) => f !== undefined);
  report.getObj = getObj === undefined ? null : m.names.get(getObj);
  // W::on(id): woven hooks no mod listens to stay in Wasm (builds from before it: every call goes to the page).
  const onF = m.find(/^modlab\.gen\.W::on$/).filter(defined).find((f) => {
    const t = m.typeOfFunc(f);
    return t.params.length === 1 && isI32(t.params[0]) && t.results.length === 1 && isI32(t.results[0]);
  });
  report.guarded = onF !== undefined;

  // TeaVM async (fibers). A method that can suspend is re-entered on resume to restore its locals (the
  // prologue runs again, before TeaVM's own resume code) and returns early through its exits while
  // suspending. Woven code is added after the link, outside TeaVM's async transformation, so it fires
  // only while the fiber runs normally: otherwise HEAD hooks fired again on every resume and exit hooks
  // during a suspension, calling the page (and the page the game) with the fiber half unwound: traps in
  // H::of, "illegal cast", then Fiber::popInt <-> aiiobe until the stack ran out (runs 48030396557,
  // 48040785592). A call site or whole method also goes straight to the original while the fiber
  // resumes (the original restores itself). TeaVM marks most game methods async (773 of 818 hooked
  // methods in run 48050685376), so call sites, whole methods and bridge members on them stay woven,
  // as compiled hooks call them from the page too; LM_WEAVE_ASYNC_STRICT=1 leaves them out (a call
  // that really suspends under the page breaks the fiber: javagen's split path).
  const asyncStrict = process.env.LM_WEAVE_ASYNC_STRICT === "1";
  report.asyncStrict = asyncStrict;
  const fiberFns = new Set(m.find(/^org\.teavm\.runtime\.Fiber::/).filter(defined));
  const asyncCache = new Map<number, boolean>();
  const isAsync = (f: number): boolean => {
    let a = asyncCache.get(f);
    if (a === undefined) {
      a = false;
      if (defined(f) && !fiberFns.has(f)) {
        const [bs, be] = m.bodies[f - m.importedFuncs];
        walkBody(m.bytes, bs, be, (_at, op, _next, imm) => {
          if ((op === 0x10 || op === 0x12) && fiberFns.has(imm)) a = true;
        });
      }
      asyncCache.set(f, a);
    }
    return a;
  };
  const fiberOne = (name: string, ok: (t: FuncType) => boolean) => [...fiberFns].find((f) => m.names.get(f) === `org.teavm.runtime.Fiber::${name}` && ok(m.typeOfFunc(f)));
  const fiberCurrent = fiberOne("current", (t) => t.params.length === 0 && t.results.length === 1 && isRef(t.results[0]));
  const fiberState = ["isResuming", "isSuspending"].map((n) => fiberOne(n, (t) => t.params.length === 1 && isRef(t.params[0]) && t.results.length === 1 && isI32(t.results[0])));
  // fiberIdle() -> 1 unless the current fiber is resuming or suspending (also 1 with no fiber at all).
  let fiberIdle: number | undefined;
  const fiberIdleFunc = (e: ReturnType<typeof newEdits>) => {
    if (fiberCurrent === undefined || fiberState.some((f) => f === undefined)) return undefined;
    const cur = m.typeOfFunc(fiberCurrent).results[0];
    // The state functions take the fiber current() gives (same heap type): otherwise leave it out.
    if (!fiberState.every((f) => m.typeOfFunc(f!).params[0].slice(1).join() === cur.slice(1).join())) return undefined;
    const st = (f: number) => [...I.localGet(0), 0xd4 /* ref.as_non_null */, ...I.call(f)];
    return addFunc(m, e, { params: [], results: [[0x7f]] }, [1, 1, ...cur], [
      ...I.call(fiberCurrent), 0x22, 0 /* local.tee 0 */, 0xd1 /* ref.is_null */,
      0x04, 0x7f, ...I.i32(1), 0x05, ...st(fiberState[0]!), ...st(fiberState[1]!), 0x72 /* i32.or */, 0x45 /* i32.eqz */, 0x0b,
      0x0b,
    ]);
  };
  report.fiber = { functions: fiberFns.size, current: fiberCurrent !== undefined, isResuming: fiberState[0] !== undefined, isSuspending: fiberState[1] !== undefined };
  const guard = (id: number, code: number[]) => {
    const idle = fiberIdle === undefined ? [] : I.call(fiberIdle);
    if (onF === undefined) return idle.length ? [...idle, ...I.ifVoid, ...code, ...I.end] : code;
    return [...I.i32(id), ...I.call(onF), ...(idle.length ? [...idle, 0x71 /* i32.and */] : []), ...I.ifVoid, ...code, ...I.end];
  };
  // W.on(id), and the fiber idle when its state is readable: an i32 condition.
  const onIdle = (id: number) => [...I.i32(id), ...I.call(onF!), ...(fiberIdle === undefined ? [] : [...I.call(fiberIdle), 0x71])];
  const asyncCount: Record<string, number> = { calls: 0, methods: 0, bridge: 0 };

  // Functions by name ("pkg.Class::name", also TeaVM's "name_<n>" overload spellings), defined only.
  const byName = new Map<string, number[]>();
  for (const [f, n] of m.names) {
    if (!defined(f) || n.includes("@")) continue;
    const k = n.replace(/_\d+$/, "");
    (byName.get(k) ?? byName.set(k, []).get(k)!).push(f);
    if (k !== n) (byName.get(n) ?? byName.set(n, []).get(n)!).push(f);
  }

  // TeaVM's virtual-call functions ("pkg.Class::name@caller", "@caller_<n>" for overloads): calling one
  // dispatches on the receiver like the game's own virtual calls.
  const byCaller = new Map<string, number[]>();
  for (const [f, n] of m.names) {
    if (!defined(f)) continue;
    const mm = /^(.*)@caller(?:_\d+)?$/.exec(n);
    if (mm) (byCaller.get(mm[1]) ?? byCaller.set(mm[1], []).get(mm[1])!).push(f);
  }
  // The class itself, then its superclasses (official class files): where a method may be declared.
  const lineage = (owner: string): string[] => {
    const out: string[] = [];
    for (let o: string | null | undefined = owner; o && out.length < 12; o = superOf.get(o)) {
      out.push(o);
      if (!superOf.has(o)) methodsOf(o);
    }
    return out;
  };

  // The Wasm value kind of a Java type: i32 / i64 / f32 / f64 / ref.
  const kind = (d: string) => (d === "J" ? "i64" : d === "F" ? "f32" : d === "D" ? "f64" : d.length === 1 ? "i32" : "ref");
  const wasmKind = (t: number[]) => (t[0] === 0x7f ? "i32" : t[0] === 0x7e ? "i64" : t[0] === 0x7d ? "f32" : t[0] === 0x7c ? "f64" : isRef(t) ? "ref" : "?");
  const sigMatches = (f: number, isStatic: boolean, desc: string) => {
    const t = m.typeOfFunc(f);
    const { params, ret } = parseMethodDesc(desc);
    const want = [...(isStatic ? [] : ["ref"]), ...params.map(kind)];
    const got = t.params.map(wasmKind);
    const wantRet = ret === "V" ? [] : [kind(ret)];
    return got.length === want.length && got.every((g, i) => g === want[i]) && t.results.map(wasmKind).join() === wantRet.join();
  };

  // Overloads with the same Wasm shape (twins): told apart by their struct types where those are classes.
  // A parameter or result of class type X is (ref null $X) in TeaVM's Wasm GC output; an interface or
  // Object is java.lang.Object's struct; an array, its array type. setTooltipForNextFrame(Font, ItemStack,
  // II) vs (Font, Component, II), KeyMapping.matches..., were "ambiguous between overloads" before: 110 live
  // weaving parts had no redirect slot (run 48547320600).
  const structNameOf = new Map<number, string>();
  for (const [n, v] of structByName) structNameOf.set(v.type, n);
  const refName = (t: number[]): string | null | undefined => {
    if (!isRef(t)) return undefined;
    const heap = t[0] === 0x63 || t[0] === 0x64 ? t.slice(1) : null;
    if (!heap || heap[0] >= 0x69) return null; // abstract heap type: tells nothing
    return structNameOf.get(readS(Uint8Array.from(heap), 0)[0]) ?? null;
  };
  /** Whether f's struct types agree with desc: each class-typed slot is exactly that class (or unknown). */
  const exactFit = (f: number, isStatic: boolean, desc: string): boolean => {
    if (!sigMatches(f, isStatic, desc)) return false;
    const t = m.typeOfFunc(f);
    const { params, ret } = parseMethodDesc(desc);
    const java = [...params, ...(ret === "V" ? [] : [ret])];
    const wasm = [...t.params.slice(isStatic ? 0 : 1), ...t.results];
    return java.every((d, i) => {
      if (!d.startsWith("L")) return true;
      const got = refName(wasm[i]);
      if (!got) return true;
      const cls = d.slice(1, -1).replace(/\//g, ".");
      return got === cls || got === "java.lang.Object";
    });
  };
  /** Whether f's struct types say it is c and none of c's twins (a class type that differs from each twin's). */
  const distinct = (f: number, isStatic: boolean, desc: string, twinDescs: string[]): boolean => {
    if (!exactFit(f, isStatic, desc)) return false;
    return twinDescs.every((td) => !exactFit(f, isStatic, td));
  };
  /** The one function for c among the name's functions when overloads share a Wasm shape; undefined if unsure. */
  const pickTwin = (all: number[], isStatic: boolean, desc: string, twinDescs: string[]): number | undefined => {
    const hit = all.filter((f) => distinct(f, isStatic, desc, twinDescs));
    return hit.length === 1 ? hit[0] : undefined;
  };
  report.twinsResolved = 0;
  /** In place: fs becomes [the one function for desc] and twins empty when struct types settle an overload tie. */
  const resolveTwins = (fs: number[], twins: { desc: string }[], isStatic: boolean, desc: string) => {
    if (!fs.length || (fs.length === 1 && !twins.length)) return;
    const f = pickTwin(fs, isStatic, desc, twins.map((o) => o.desc));
    if (f === undefined) return;
    (report.twinsResolved as number)++;
    fs.splice(0, fs.length, f);
    twins.length = 0;
  };

  // Resolve each request to (function, desc, static).
  interface Site {
    f: number;
    owner: string;
    desc: string;
    name: string;
    isStatic: boolean;
  }
  const work: { site: Site; req: Req; key: string }[] = [];
  const seen = new Set<string>();
  for (const r of reqs) {
    // "<init>*": every constructor (Mixin's wildcard).
    const { name, wantDesc } = selector(r.method);
    const tag = `${r.owner}.${r.method}@${r.at}`;
    // A constructor's end is a void function's exit (the object is built); its HEAD runs before
    // super() and static initializers run once, early: those stay out.
    if (name === "<clinit>" || (name === "<init>" && r.at === "HEAD")) {
      skip("constructor HEAD or static initializer", tag);
      continue;
    }
    const ms = methodsOf(r.owner);
    if (!ms) {
      skip("class not in the official jar", tag);
      continue;
    }
    const cands = ms.filter((x) => x.name === name && (!wantDesc || x.desc === wantDesc) && !(x.access & (ACC_ABSTRACT | ACC_NATIVE)));
    if (!cands.length) {
      skip("no such method", tag);
      continue;
    }
    for (const c of cands) {
      const key = `${r.owner}.${name}${c.desc}@${r.at}`;
      if (builtKeys.has(key) || (!wantDesc && builtNames.has(`${r.owner}.${name}@${r.at}`)) || seen.has(key)) continue;
      seen.add(key);
      const isStatic = !!(c.access & ACC_STATIC);
      // A value the page can hand back through the int channel: int-sized, or an object (as a handle).
      const ret = parseMethodDesc(c.desc).ret;
      const valueOk = ret === "V" || (kind(ret) === "i32") || (kind(ret) === "ref" && ret !== "Ljava/lang/String;" && !!getObj);
      // A HEAD cancel with a long/float/double value: the page hands it over as 32-bit halves (readValue).
      const wideHead = r.at === "HEAD" && (ret === "J" || ret === "F" || ret === "D");
      if ((r.at !== "HEAD" || r.cancellable || r.modifyReturn) && !valueOk && !wideHead) {
        skip(`changes a ${ret === "Ljava/lang/String;" ? "String" : kind(ret) === "ref" ? "object (no W::obj / H::get in the module)" : kind(ret)} return value (not woven yet)`, key);
        continue;
      }
      const fs = (byName.get(`${r.owner.replace(/\//g, ".")}::${name}`) ?? []).filter((f) => sigMatches(f, isStatic, c.desc));
      // Another overload with the same Wasm shape: can't tell them apart.
      const twins = cands.filter((o) => o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join() && kind(parseMethodDesc(o.desc).ret) === kind(parseMethodDesc(c.desc).ret));
      const allTwins = ms.filter((o) => o.name === name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join());
      if (!fs.length) {
        skip("not a separate function in the module (inlined or removed)", key);
        continue;
      }
      let f0: number | undefined = fs[0];
      if (fs.length > 1 || twins.length || allTwins.length) {
        f0 = pickTwin(fs, isStatic, c.desc, [...new Set([...twins, ...allTwins].map((o) => o.desc))]);
        if (f0 === undefined) {
          skip("ambiguous between overloads", key);
          continue;
        }
        (report.twinsResolved as number)++;
      }
      work.push({ site: { f: f0, owner: r.owner, desc: c.desc, name, isStatic }, req: r, key });
    }
  }

  // The Java value of a raw int from the page, as the method's Wasm result type (objects: handle -> cast).
  const fromRaw = (t: number[]): number[] | null => {
    if (wasmKind(t) === "i32") return [];
    if (getObj === undefined) return null;
    const got = m.typeOfFunc(getObj).results[0];
    if (got.join() === t.join()) return I.call(getObj);
    if (t[0] !== 0x63 && t[0] !== 0x64) return null; // an abstract ref type other than H::get's: leave out
    return [...I.call(getObj), ...I.refCastNull(t)];
  };
  // A handle (H::of) for a Wasm value of type t. H::of takes the Java object type; a value typed more
  // loosely (eqref, anyref: TeaVM's type for some fields and globals) goes through a checked cast, and
  // anything that isn't a Java object reads as null (handle 0). Null when no conversion validates.
  const hParam = m.typeOfFunc(handleOf).params[0];
  const refParts = (t: number[]) => (t[0] === 0x63 || t[0] === 0x64 ? { nullable: t[0] === 0x63, heap: t.slice(1) } : { nullable: true, heap: [t[0]] });
  const abstractHeap = (h: number[]) => h.length === 1 && (h[0] & 0x40) !== 0;
  const castHelpers = new WeakMap<object, Map<string, number>>();
  // e: the edits to add the checking helper to (omitted: only whether a conversion exists).
  const toHandle = (t: number[], e?: ReturnType<typeof newEdits>): number[] | null => {
    if (t.join() === hParam.join()) return I.call(handleOf);
    const src = refParts(t);
    const dst = refParts(hParam);
    if (!abstractHeap(src.heap)) return m.structs.has(readS(Uint8Array.from(src.heap), 0)[0]) || abstractHeap(dst.heap) ? I.call(handleOf) : null;
    if (![0x6e, 0x6d, 0x6b].includes(src.heap[0])) return null; // func, extern, i31, array...: not a Java object
    if (abstractHeap(dst.heap) && dst.heap[0] === src.heap[0]) return I.call(handleOf);
    if (!e) return [];
    let byType = castHelpers.get(e);
    if (!byType) castHelpers.set(e, (byType = new Map()));
    let f = byType.get(t.join());
    if (f === undefined) {
      // (t) -> handle: ref.test (ref null hParam) ? H::of(ref.cast) : 0
      const test = [0xfb, ...u(dst.nullable ? 21 : 20), ...dst.heap];
      f = addFunc(m, e, { params: [t], results: [[0x7f]] }, [0], [...I.localGet(0), ...test, 0x04, 0x7f, ...I.localGet(0), ...I.refCastNull([dst.nullable ? 0x63 : 0x64, ...dst.heap]), ...I.call(handleOf), 0x05, ...I.i32(0), 0x0b, 0x0b]);
      byType.set(t.join(), f);
    }
    return I.call(f);
  };
  // Raw int of a Wasm value of Java type d (objects as handles).
  const toRaw = (d: string, value: number[]) => (kind(d) === "ref" ? [...value, ...I.call(handleOf)] : value);

  // Code for one hook: push the arguments (locals from `base`; `self` the receiver's local), then fire.
  const S = (v: number) => I.i32(v);
  const args = (s: Site, base: number): number[] => {
    const out: number[] = [];
    const { params } = parseMethodDesc(s.desc);
    let local = base;
    const push = (argId: number, value: number[]) => out.push(...S(argId), ...S(0), ...value, ...I.call(fireI), 0x1a);
    for (const p of params) {
      const L = I.localGet(local++);
      if (p === "J") {
        push(WOVEN_ARG.LONG_LO, [...L, 0xa7]); // i32.wrap_i64
        push(WOVEN_ARG.LONG_HI, [...L, 0x42, 32, 0x88, 0xa7]); // i64.const 32, i64.shr_u, i32.wrap_i64
      } else if (p === "D") {
        push(WOVEN_ARG.DOUBLE_LO, [...L, 0xbd, 0xa7]); // i64.reinterpret_f64, wrap
        push(WOVEN_ARG.DOUBLE_HI, [...L, 0xbd, 0x42, 32, 0x88, 0xa7]);
      } else if (p === "F") push(WOVEN_ARG.FLOAT, [...L, 0xbc]); // i32.reinterpret_f32
      else if (p === "Z") push(WOVEN_ARG.BOOL, L);
      else if (p.length === 1) push(WOVEN_ARG.INT, L);
      else push(p === "Ljava/lang/String;" ? WOVEN_ARG.STRING : WOVEN_ARG.INT, [...L, ...I.call(handleOf)]);
    }
    return out;
  };
  const fireAt = (s: Site, id: number, selfLocal: number) => [...S(id), ...(s.isStatic ? S(0) : [...I.localGet(selfLocal), ...I.call(handleOf)]), ...I.call(fire)];

  // The cancel value of Wasm type t: one int (W.cancelInt), or a long/double as two 32-bit halves (low
  // first) and a float as its bits (the page splits them: src/web/page.ts redirectValue).
  const readValue = (t: number[]): number[] => {
    const half = () => [...I.call(cancelInt), 0xad]; // i64.extend_i32_u
    const wide64 = [...half(), ...half(), 0x42, 32, 0x86, 0x84]; // lo | (hi << 32)
    return t[0] === 0x7d ? [...I.call(cancelInt), 0xbe] : t[0] === 0x7e ? wide64 : t[0] === 0x7c ? [...wide64, 0xbf] : [...I.call(cancelInt), ...fromRaw(t)!];
  };
  // A HEAD hook in the method itself: args, fire; cancellable: return (void) or return the cancel value.
  const headCode = (s: Site, id: number, cancel: boolean, result: number[] | null): number[] => {
    const out = [...args(s, s.isStatic ? 0 : 1), ...fireAt(s, id, 0)];
    if (!cancel) return guard(id, [...out, 0x1a]);
    if (!result) return guard(id, [...out, ...I.ifVoid, ...I.ret, ...I.end]);
    return guard(id, [...out, ...I.ifVoid, ...readValue(result), ...I.ret, ...I.end]);
  };


  // Call sites (INVOKE): only a call that is the method's one call to its target, both in the official
  // bytecode and as a direct `call` in the Wasm (inlined, virtual or repeated calls can't be told apart).
  interface CallSite {
    f: number;
    site: Site;
    T: number;
    tOwner: string;
    tName: string;
    tDesc: string;
    tStatic: boolean;
    target: string;
  }
  const callWork: { cs: CallSite; key: string }[] = [];
  const callCount = new Map<number, Map<number, number>>();
  const callsIn = (f: number) => {
    let c = callCount.get(f);
    if (!c) {
      const counts = new Map<number, number>();
      const [bs, be] = m.bodies[f - m.importedFuncs];
      walkBody(m.bytes, bs, be, (_at, op, _next, imm) => {
        if (op === 0x10 || op === 0x12) counts.set(imm, (counts.get(imm) ?? 0) + (op === 0x12 ? 1000 : 1));
      });
      callCount.set(f, (c = counts));
    }
    return c;
  };
  const seenCalls = new Set<string>();
  for (const r of invokeReqs) {
    const { name, wantDesc } = selector(r.method);
    const tag = `${r.owner}.${r.method}@INVOKE ${r.target}`;
    if (onF === undefined) {
      skip("call site: no W::on in this build", tag);
      continue;
    }
    if (r.ldc !== undefined || r.locals) {
      skip("call site: a string constant or locals (not woven yet)", tag);
      continue;
    }
    if (builtCalls.has(`${r.owner}.${name} ${r.target} ${r.ordinal ?? 0}`)) continue;
    const tm = /^L([^;]+);([^(]+)(\(.*)$/.exec(r.target!);
    // A call inside a constructor body is woven like any other (TeaVM's Class::<init> takes `this`);
    // a call to a constructor (new) and static initializers are not.
    if (!tm || name === "<clinit>" || tm[2] === "<init>") {
      skip("call site: a constructor call or a static initializer (not woven yet)", tag);
      continue;
    }
    const [, tOwner, tName, tDesc] = tm;
    const ms = methodsOf(r.owner);
    if (!ms) {
      skip("class not in the official jar", tag);
      continue;
    }
    const cands = ms.filter((x) => x.name === name && (!wantDesc || x.desc === wantDesc) && !(x.access & (ACC_ABSTRACT | ACC_NATIVE)));
    for (const c of cands) {
      const key = `${r.owner}.${name}${c.desc}@INVOKE ${r.target} ${r.ordinal ?? 0}`;
      if (seenCalls.has(key)) continue;
      seenCalls.add(key);
      const javaCalls = c.calls.filter((x) => x.owner === tOwner && x.name === tName && x.desc === tDesc);
      if (javaCalls.length !== 1 || (r.ordinal ?? 0) !== 0) {
        if (javaCalls.length) skip("call site: the target is called more than once in the method", key);
        continue;
      }
      const tStatic = javaCalls[0].opcode === 0xb8;
      const tp = parseMethodDesc(tDesc);
      if (["J", "F", "D"].includes(tp.ret)) {
        skip("call site: a long/float/double value (not woven yet)", key);
        continue;
      }
      const isStatic = !!(c.access & ACC_STATIC);
      const fs = (byName.get(`${r.owner.replace(/\//g, ".")}::${name}`) ?? []).filter((f) => sigMatches(f, isStatic, c.desc));
      const twins = ms.filter((o) => o.name === name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join());
      resolveTwins(fs, twins, isStatic, c.desc);
      if (fs.length !== 1 || twins.length) {
        skip(fs.length ? "ambiguous between overloads" : "not a separate function in the module (inlined or removed)", key);
        continue;
      }
      // The function the Wasm calls: the method itself (a static or devirtualized call) or its
      // virtual-call function, declared on the target class or a superclass.
      const dotted = (o: string) => `${o.replace(/\//g, ".")}::${tName}`;
      const owners = tStatic ? [tOwner] : lineage(tOwner);
      const Ts = [...new Set(owners.flatMap((o) => [...(byName.get(dotted(o)) ?? []), ...(tStatic ? [] : (byCaller.get(dotted(o)) ?? []))]))].filter((f) => sigMatches(f, tStatic, tDesc));
      const called = Ts.filter((f) => (callsIn(fs[0]).get(f) ?? 0) > 0);
      if (!Ts.length) {
        skip("call site: the target isn't a function of its own (inlined or removed)", key);
        continue;
      }
      if (called.length !== 1 || callsIn(fs[0]).get(called[0]) !== 1) {
        skip("call site: not one call in the Wasm (inlined, repeated or a tail call)", key);
        continue;
      }
      callWork.push({ cs: { f: fs[0], site: { f: fs[0], owner: r.owner, desc: c.desc, name, isStatic }, T: called[0], tOwner, tName, tDesc, tStatic, target: r.target! }, key });
    }
  }


  // Whole methods (@WrapMethod, @Overwrite): the prologue asks the page while the hook is on; the
  // original is a copy of the body, exported as lmw_o<id>.
  const methodWork: { site: Site; key: string }[] = [];
  for (const r of methodReqs) {
    const { name, wantDesc } = selector(r.method);
    const tag = `${r.owner}.${r.method}@METHOD`;
    if (onF === undefined) {
      skip("whole method: no W::on in this build", tag);
      continue;
    }
    if (name === "<init>" || name === "<clinit>") {
      skip("constructor or static initializer", tag);
      continue;
    }
    const ms = methodsOf(r.owner);
    if (!ms) {
      skip("class not in the official jar", tag);
      continue;
    }
    for (const c of ms.filter((x) => x.name === name && (!wantDesc || x.desc === wantDesc) && !(x.access & (ACC_ABSTRACT | ACC_NATIVE)))) {
      const key = `${r.owner}.${name}${c.desc}@METHOD`;
      if (builtKeys.has(key) || (!wantDesc && builtNames.has(`${r.owner}.${name}@METHOD`)) || seen.has(key)) continue;
      seen.add(key);
      const p = parseMethodDesc(c.desc);
      if (["J", "F", "D"].includes(p.ret)) {
        skip("whole method: a long/float/double value (not woven yet)", key);
        continue;
      }
      const isStatic = !!(c.access & ACC_STATIC);
      const fs = (byName.get(`${r.owner.replace(/\//g, ".")}::${name}`) ?? []).filter((f) => sigMatches(f, isStatic, c.desc));
      const twins = ms.filter((o) => o.name === name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join());
      resolveTwins(fs, twins, isStatic, c.desc);
      if (fs.length !== 1 || twins.length) {
        skip(fs.length ? "ambiguous between overloads" : "not a separate function in the module (inlined or removed)", key);
        continue;
      }
      methodWork.push({ site: { f: fs[0], owner: r.owner, desc: c.desc, name, isStatic }, key });
    }
  }


  // Bridge members the mods use that the build left out: static methods, and methods of final classes
  // or final/private methods (no override can be missed by calling the function directly).
  const ACC_FINAL = 0x0010;
  const ACC_PRIVATE = 0x0002;
  const bridgeWork: { key: string; site: Site }[] = [];
  // Every official game class under the given packages (redirect slots, export-all).
  const gameClassNames = (tops: string[]): string[] => {
    const owners: string[] = [];
    const walkDir = (d: string, rel: string) => {
      for (const n of readdirSync(d)) {
        const p = join(d, n);
        if (statSync(p).isDirectory()) walkDir(p, `${rel}/${n}`);
        else if (n.endsWith(".class")) owners.push(`${rel}/${n.slice(0, -6)}`);
      }
    };
    for (const top of tops) if (existsSync(join(officialDir, top))) walkDir(join(officialDir, top), top);
    return owners.sort();
  };
  const gamePrefixes = (process.env.LM_REDIRECT_PREFIXES ?? "net/minecraft,com/mojang").split(",").filter(Boolean);
  // Export-all (live weaving B7, LM_EXPORT_ALL=1): every method and field of every game class is a bridge
  // member, so woven game code and mod code reach the whole game, not only what mods asked for.
  if (process.env.LM_EXPORT_ALL === "1" && bridge) {
    const all = (reqDecl.classes ??= {});
    let n = 0;
    for (const owner of gameClassNames(gamePrefixes)) {
      const ms = methodsOf(owner);
      if (!ms) continue;
      const list = new Set(all[owner] ?? []);
      for (const c of ms) if (c.name !== "<clinit>" && c.name !== "<init>" && !(c.access & (ACC_ABSTRACT | ACC_NATIVE)) && !list.has(c.name + c.desc)) (list.add(c.name + c.desc), n++);
      for (const f of fieldsOf.get(owner) ?? []) if (!list.has(`${f.name}:${f.desc}`)) (list.add(`${f.name}:${f.desc}`), n++);
      all[owner] = [...list];
    }
    report.exportAllRequested = n;
  }
  // Export-all: every game constructor's own body ("owner.<init>(desc)V#direct", self + arguments): a woven
  // constructor's super(...) / this(...) runs it on the object being built (live weaving B9).
  const ctorBodies: { key: string; site: Site }[] = [];
  if (process.env.LM_EXPORT_ALL === "1" && bridge) {
    for (const owner of gameClassNames(gamePrefixes)) {
      const ms = methodsOf(owner);
      for (const c of ms ?? []) {
        if (c.name !== "<init>") continue;
        const key = `${owner}.<init>${c.desc}#direct`;
        if (bridge.methods[key]) continue;
        const fs = (byName.get(`${owner.replace(/\//g, ".")}::<init>`) ?? []).filter((f) => sigMatches(f, false, c.desc));
        const twins = ms!.filter((o) => o.name === "<init>" && o !== c && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join());
        resolveTwins(fs, twins, false, c.desc);
        if (fs.length !== 1 || twins.length) {
          skip(fs.length ? "constructor body: ambiguous" : "constructor body: not a function of its own", key);
          continue;
        }
        ctorBodies.push({ key, site: { f: fs[0], owner, desc: c.desc, name: "<init>", isStatic: false } });
      }
    }
    report.ctorBodies = ctorBodies.length;
  }
  for (const [owner, members] of Object.entries(bridge ? (reqDecl.classes ?? {}) : {})) {
    for (const mem of members) {
      const paren = mem.indexOf("(");
      if (paren <= 0 || mem.startsWith("<")) continue;
      const name = mem.slice(0, paren);
      const desc = mem.slice(paren);
      const key = `${owner}.${name}${desc}`;
      if (bridge!.methods[key]) continue;
      const ms = methodsOf(owner);
      const c = ms?.find((x) => x.name === name && x.desc === desc && !(x.access & (ACC_ABSTRACT | ACC_NATIVE)));
      if (!c) continue;
      const isStatic = !!(c.access & ACC_STATIC);
      const p = parseMethodDesc(desc);
      const twins = (ms ?? []).filter((o) => o.name === name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === p.params.map(kind).join());
      const dotted = (o: string) => `${o.replace(/\//g, ".")}::${name}`;
      const direct = (byName.get(dotted(owner)) ?? []).filter((f) => sigMatches(f, isStatic, desc));
      // An instance method something may override: through its virtual-call function only.
      const overridable = !isStatic && !(c.access & (ACC_FINAL | ACC_PRIVATE)) && !((classAccess.get(owner) ?? 0) & ACC_FINAL);
      const callers = isStatic ? [] : lineage(owner).flatMap((o) => (byCaller.get(dotted(o)) ?? []).filter((f) => sigMatches(f, false, desc)));
      const pick = overridable ? callers : direct.length ? direct : callers;
      // Overloads sharing a Wasm shape: told apart by struct types, else left out (as before).
      const twinList = twins.map((o) => ({ desc: o.desc }));
      resolveTwins(pick, twinList.slice(), isStatic, desc);
      resolveTwins(direct, twinList.slice(), isStatic, desc);
      if (twins.length && (pick.length !== 1 || !distinct(pick[0], isStatic, desc, twins.map((o) => o.desc)))) {
        skip("bridge: ambiguous between overloads", key);
        continue;
      }
      // Export-all: an overridable method's own body too ("#direct"): super.m() from woven game code
      // (live weaving) must not dispatch back to the override it is called from.
      if (overridable && direct.length === 1 && process.env.LM_EXPORT_ALL === "1" && !bridge!.methods[`${key}#direct`] && (!twins.length || distinct(direct[0], isStatic, desc, twins.map((o) => o.desc)))) bridgeWork.push({ key: `${key}#direct`, site: { f: direct[0], owner, desc, name, isStatic } });
      if (pick.length !== 1) {
        skip(pick.length ? "bridge: ambiguous between functions" : overridable ? "bridge: no virtual-call function for an overridable method" : "bridge: not a function of its own in the module (inlined or removed)", key);
        continue;
      }
      bridgeWork.push({ key, site: { f: pick[0], owner, desc, name, isStatic } });
    }
  }


  // Static fields the mods read that the build left out: a getter on the field's global (its name as
  // TeaVM writes it: "pkg.Class.field" or "pkg.Class::field"), after the class's lazy initializer if any.
  const staticWork: { key: string; g: number; desc: string; init: number | undefined }[] = [];
  // Class initializers by class ("pkg.Class@initializer" / "pkg.Class::@initializer"), found once: a
  // search of every function name per field took the step from 2 minutes to over 10 with 28k fields.
  const initsByClass = new Map<string, number[]>();
  for (const f of m.find(/@initializer$/)) {
    const n = m.names.get(f) ?? m.importNames.get(f);
    if (!n) continue;
    const cls = n.replace(/(::)?@initializer$/, "");
    (initsByClass.get(cls) ?? initsByClass.set(cls, []).get(cls)!).push(f);
  }
  for (const [owner, members] of Object.entries(bridge && globalByName.size ? (reqDecl.classes ?? {}) : {})) {
    for (const mem of members) {
      const colon = mem.indexOf(":");
      if (colon <= 0 || mem.includes("(")) continue;
      const name = mem.slice(0, colon);
      const desc = mem.slice(colon + 1);
      const key = `${owner}.${name}:${desc}`;
      if (bridge!.fields?.[key]?.get) continue;
      methodsOf(owner);
      const fd = fieldsOf.get(owner)?.find((x) => x.name === name && x.desc === desc);
      if (!fd || !(fd.access & ACC_STATIC)) continue;
      const dotted = owner.replace(/\//g, ".");
      // TeaVM names a static field's global "Owner#field" (run 48454535631: none of 28,328 matched without it).
      const g = [`${dotted}#${name}`, `${dotted}.${name}`, `${dotted}::${name}`].map((n) => globalByName.get(n)).find((x) => x !== undefined);
      if (g === undefined) {
        skip("static field: no global of that name", key);
        continue;
      }
      const init = (initsByClass.get(dotted) ?? []).filter(defined).find((f) => {
        const t = m.typeOfFunc(f);
        return t.params.length === 0 && t.results.length === 0;
      });
      staticWork.push({ key, g, desc, init });
    }
  }


  // A parameter at method entry (@ModifyVariable argsOnly at HEAD): the page gets it and answers the
  // value the method then uses.
  const argWork: { site: Site; param: number; desc: string; key: string }[] = [];
  for (const r of argReqs) {
    const { name, wantDesc } = selector(r.method);
    if (onF === undefined || name === "<init>" || name === "<clinit>") continue;
    const ms = methodsOf(r.owner);
    if (!ms) continue;
    for (const c of ms.filter((x) => x.name === name && (!wantDesc || x.desc === wantDesc) && !(x.access & (ACC_ABSTRACT | ACC_NATIVE)))) {
      const params = parseMethodDesc(c.desc).params;
      const param = r.param ?? params.indexOf(r.argType ?? "");
      const key = `${r.owner}.${name}${c.desc}@ARG ${param}`;
      if (param < 0 || param >= params.length || seen.has(key) || builtKeys.has(`${r.owner}.${name}${c.desc}@ARG`)) continue;
      seen.add(key);
      const desc = params[param];
      if (desc === "Ljava/lang/String;" || ["J", "F", "D"].includes(desc)) {
        skip("parameter: a String or long/float/double (not woven yet)", key);
        continue;
      }
      const isStatic = !!(c.access & ACC_STATIC);
      const fs = (byName.get(`${r.owner.replace(/\//g, ".")}::${name}`) ?? []).filter((f) => sigMatches(f, isStatic, c.desc));
      const twins = ms.filter((o) => o.name === name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === params.map(kind).join());
      resolveTwins(fs, twins, isStatic, c.desc);
      if (fs.length !== 1 || twins.length) {
        skip(fs.length ? "ambiguous between overloads" : "not a separate function in the module (inlined or removed)", key);
        continue;
      }
      argWork.push({ site: { f: fs[0], owner: r.owner, desc: c.desc, name, isStatic }, param, desc, key });
    }
  }


  // Instance fields the mods use that the build left out: struct.get / struct.set on the class's struct
  // (declared on the class or a superclass), found by the names TeaVM gave the struct and its fields.
  const instWork: { key: string; type: number; index: number; desc: string; mutable: boolean; valType: number[] }[] = [];
  for (const [owner, members] of Object.entries(bridge && structByName.size ? (reqDecl.classes ?? {}) : {})) {
    for (const mem of members) {
      const colon = mem.indexOf(":");
      if (colon <= 0 || mem.includes("(")) continue;
      const name = mem.slice(0, colon);
      const desc = mem.slice(colon + 1);
      const key = `${owner}.${name}:${desc}`;
      if (bridge!.fields?.[key]?.get) continue;
      let found: { owner: string; access: number } | null = null;
      for (const o of lineage(owner)) {
        const fd = fieldsOf.get(o)?.find((x) => x.name === name && x.desc === desc);
        if (fd) {
          found = { owner: o, access: fd.access };
          break;
        }
      }
      if (!found || found.access & ACC_STATIC) continue;
      const dotted = found.owner.replace(/\//g, ".");
      const st = structByName.get(dotted) ?? structByName.get(found.owner);
      const entry = st ? Object.entries(st.fields).find(([, n]) => n === name || n.endsWith(`.${name}`) || n.endsWith(`#${name}`)) : undefined;
      const fields = st ? m.structs.get(st.type) : undefined;
      if (!st || !entry || !fields) {
        skip("instance field: no struct field of that name", key);
        continue;
      }
      const index = Number(entry[0]);
      const f = fields[index];
      const k = kind(desc);
      const wk = f.type[0] === 0x78 || f.type[0] === 0x77 ? "i32" : wasmKind(f.type);
      if (!f || wk !== k) {
        skip("instance field: the struct field's type doesn't match", key);
        continue;
      }
      instWork.push({ key, type: st.type, index, desc, mutable: f.mutable, valType: f.type });
    }
  }

  // values = false: only what the first weaving did (HEAD hooks, void RETURN/TAIL), the fallback.
  (report.fiber as Record<string, unknown>).asyncHooked = work.filter((w) => isAsync(w.site.f)).length;
  (report.fiber as Record<string, unknown>).asyncSample = work.filter((w) => isAsync(w.site.f)).slice(0, 8).map((w) => w.key);
  // Redirect slots (live weaving B5, docs/TASKS-90.md; LM_REDIRECT=1): every game method that is one
  // function of its own gets a prologue that, while its flag is on (W.on) and the fiber is idle, hands
  // the call to the page and returns its answer: the page runs the method's woven copy (mods' mixins
  // applied to its bytecode). No copy of the body is kept (the woven copy replaces the whole method).
  const redirWork: { site: Site; key: string; suspends: boolean }[] = [];
  /** Hooked game methods with no function in the client ("owner.name(desc)"): see the redirect loop. */
  const notInClient: string[] = [];
  const wantedEarly = new Set(allReqs.map((r) => `${r.owner}.${selector(r.method).name}`));
  // A hooked method's body is name$vanilla<index> (hookgen): live weaving redirects that one, so it counts
  // as the method the mods want.
  const bodyName = (n: string) => n.replace(/\$vanilla\d*$/, "");
  let redirOn = true;
  if (process.env.LM_REDIRECT === "1" && onF !== undefined) {
    const owners = gameClassNames(gamePrefixes);
    const redirKeys = new Set<string>();
    for (const owner of owners.sort()) {
      const ms = methodsOf(owner);
      if (!ms) continue;
      for (const c of ms) {
        // Constructors too (live weaving B9): a constructor's body is a function of its own taking the
        // object the game allocated; the woven copy runs it, its super(...) through "#direct".
        if (c.name === "<clinit>" || c.access & (ACC_ABSTRACT | ACC_NATIVE)) continue;
        const key = `${owner}.${c.name}${c.desc}`;
        if (redirKeys.has(key)) continue;
        // LM_WEAVE_SKIP_OWNER leaves a method's redirect slot out too (run 49189541564: Entity.setPosRaw).
        if (skipOwner.some((p) => key.startsWith(p))) continue;
        const isStatic = !!(c.access & ACC_STATIC);
        const fs = (byName.get(`${owner.replace(/\//g, ".")}::${c.name}`) ?? []).filter((f) => sigMatches(f, isStatic, c.desc));
        const twins = ms.filter((o) => o.name === c.name && o !== c && !!(o.access & ACC_STATIC) === isStatic && parseMethodDesc(o.desc).params.map(kind).join() === parseMethodDesc(c.desc).params.map(kind).join());
        let f0: number | undefined = fs.length === 1 && !twins.length ? fs[0] : undefined;
        if (f0 === undefined && fs.length) {
          f0 = pickTwin(fs, isStatic, c.desc, twins.map((o) => o.desc));
          if (f0 !== undefined) (report.twinsResolved as number)++;
        }
        if (f0 === undefined) {
          // No function at all for a method the mods hook (the hooked methods stay out of the inliner):
          // the client never runs it (integrated-server code TeaVM left out, run in the server worker).
          if (!fs.length && wantedEarly.has(`${owner}.${c.name}`) && !(byName.get(`${owner.replace(/\//g, ".")}::${c.name}`) ?? []).length) notInClient.push(key);
          continue;
        }
        redirKeys.add(key);
        redirWork.push({ site: { f: f0, owner, desc: c.desc, name: c.name, isStatic }, key, suspends: isAsync(f0) });
      }
    }
    report.notInClient = notInClient.length;
    // W.ON (javagen) holds the flags of ids WOVEN_FIRST_ID .. +65,535: a slot past it could never be
    // switched on. The methods the mods' hook lists name get theirs first; the rest in class order.
    const wanted = wantedEarly;
    const isWanted = (w: { site: { owner: string; name: string } }) => wanted.has(`${w.site.owner}.${bodyName(w.site.name)}`);
    redirWork.sort((a, b) => Number(isWanted(b)) - Number(isWanted(a)));
    report.redirectCandidates = redirWork.length;
    report.redirectWanted = redirWork.filter(isWanted).length;
  }
  // The build's W.ON size (javagen): 1 << 18 since the B6 build; older cached builds have 1 << 16.
  const ON_LIMIT = WOVEN_FIRST_ID + Number(process.env.LM_WOVEN_FLAGS || 65536);
  const firstId = nextId;
  const build = (values: boolean, bridgeOn = values, statics = values, calls = values) => {
    const e = newEdits();
    let id0 = firstId;
    e.exits = new Map();
    fiberIdle = fiberIdleFunc(e);
    for (const k of Object.keys(asyncCount)) asyncCount[k] = 0;
    // Without TeaVM's fiber state, no hook in a method that can suspend (they'd fire on resume / suspend).
    const asyncOff = (f: number, what: string) => {
      if (fiberIdle !== undefined || !isAsync(f)) return false;
      skip("can suspend (TeaVM async) and the fiber state isn't readable here", what);
      return true;
    };
    const added: Record<string, unknown>[] = [];
    const heads = new Map<number, number[]>();
    // Value methods with RETURN/TAIL hooks: the hooks' ids, in order (woven as one wrapper per method).
    const wraps = new Map<number, { site: Site; ids: number[] }>();
    for (const { site, req } of work) {
      const t = m.typeOfFunc(site.f);
      const isVoid = site.desc.endsWith(")V");
      const result = isVoid ? null : t.results[0];
      const valueHook = !isVoid && (req.at !== "HEAD" || !!req.cancellable);
      if (valueHook && !values) continue;
      if (asyncOff(site.f, `${site.owner}.${site.name}${site.desc}@${req.at}`)) continue;
      if (valueHook && fromRaw(result!) === null) {
        if (values) skip("changes an object return value of an abstract Wasm type (not woven yet)", `${site.owner}.${site.name}${site.desc}@${req.at}`);
        continue;
      }
      const id = id0++;
      const cancel = req.at === "HEAD" && !!req.cancellable;
      if (req.at === "HEAD") heads.set(site.f, [...(heads.get(site.f) ?? []), ...headCode(site, id, cancel, result)]);
      else if (!isVoid) (wraps.get(site.f) ?? wraps.set(site.f, { site, ids: [] }).get(site.f)!).ids.push(id);
      else {
        const bytes = guard(id, [...args(site, site.isStatic ? 0 : 1), ...fireAt(site, id, 0), 0x1a]);
        const x = e.exits.get(site.f) ?? e.exits.set(site.f, { returns: [], tail: [] }).get(site.f)!;
        if (req.at === "RETURN") x.returns.push(...bytes);
        else x.tail.push(...bytes);
      }
      added.push({ id, owner: site.owner, method: site.name + site.desc, at: isVoid || req.at === "HEAD" ? req.at : "RETURN", ...(cancel ? { cancellable: true } : {}), ...(site.isStatic ? { static: true } : {}), woven: true });
    }
    // Call sites (with value hooks only: they are new too): f's call to T goes to g(T's params..., f's
    // params...), which runs T itself when the hook is off and otherwise asks the page (fireCall, the
    // original through the export lmw_o<id>); after the call, a cancel returns from f.
    const exportsAdded: { name: string; func: number }[] = [];
    for (const { cs } of calls ? callWork : []) {
      if (skipCall.some((p) => `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`.startsWith(p))) {
        skip("call site: left out (LM_WEAVE_SKIP_CALL)", `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`);
        continue;
      }
      if (isAsync(cs.T) && (asyncCount.calls++, asyncStrict)) {
        skip("call site: the call can suspend (TeaVM async), so it can't run under the page", `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`);
        continue;
      }
      if (asyncOff(cs.f, `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`)) continue;
      const tt = m.typeOfFunc(cs.T);
      const ft = m.typeOfFunc(cs.f);
      const tp = parseMethodDesc(cs.tDesc);
      const fRet = parseMethodDesc(cs.site.desc).ret;
      const tRes = tt.results[0];
      if ((tRes && (fromRaw(tRes) === null || (wasmKind(tRes) === "ref" && !toHandle(tRes)))) || tt.params.some((p, i) => wasmKind(p) === "ref" && (i > 0 || cs.tStatic) && fromRaw(p) === null) || (!cs.tStatic && fromRaw(tt.params[0]) === null)) {
        skip("call site: an object of an abstract Wasm type (not woven yet)", `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`);
        continue;
      }
      if (fRet !== "V" && fromRaw(ft.results[0]) === null) {
        skip("call site: the method's object value is of an abstract Wasm type (not woven yet)", `${cs.site.owner}.${cs.site.name}@INVOKE ${cs.target}`);
        continue;
      }
      const id = id0++;
      const nT = tt.params.length;
      const plain = [...tt.params.flatMap((_, i) => I.localGet(i)), ...I.call(cs.T)];
      const tSite: Site = { f: cs.T, owner: cs.tOwner, desc: cs.tDesc, name: cs.tName, isStatic: cs.tStatic };
      const hooked = [
        ...args(cs.site, nT + (cs.site.isStatic ? 0 : 1)),
        ...[...S(cs.tStatic ? WOVEN_ARG.CALL_STATIC : WOVEN_ARG.CALL), ...S(0), ...S(0), ...I.call(fireI), 0x1a],
        ...(cs.tStatic ? [] : [...S(WOVEN_ARG.INT), ...S(0), ...I.localGet(0), ...I.call(handleOf), ...I.call(fireI), 0x1a]),
        ...args(tSite, cs.tStatic ? 0 : 1),
        ...fireAt(cs.site, id, nT),
        ...(tRes ? fromRaw(tRes)! : [0x1a]),
        ...I.ret,
      ];
      const g = addFunc(m, e, { params: [...tt.params, ...ft.params], results: tt.results }, [0], [...onIdle(id), ...I.ifVoid, ...hooked, ...I.end, ...plain, 0x0b]);
      // The original for the page: (receiver handle, raw arguments) -> raw value (objects as handles).
      const rawOf = (t: number[]) => (wasmKind(t) === "ref" ? [0x7f] : t);
      const exParams = [[0x7f], ...tp.params.map((_, i) => rawOf(tt.params[i + (cs.tStatic ? 0 : 1)]))];
      const exBody = [
        ...(cs.tStatic ? [] : [...I.localGet(0), ...fromRaw(tt.params[0])!]),
        ...tp.params.flatMap((_, i) => {
          const t = tt.params[i + (cs.tStatic ? 0 : 1)];
          return wasmKind(t) === "ref" ? [...I.localGet(i + 1), ...fromRaw(t)!] : I.localGet(i + 1);
        }),
        ...I.call(cs.T),
        ...(tRes && wasmKind(tRes) === "ref" ? toHandle(tRes, e)! : []),
        0x0b,
      ];
      const ex = addFunc(m, e, { params: exParams, results: tRes ? [rawOf(tRes)] : [] }, [0], exBody);
      exportsAdded.push({ name: `lmw_o${id}`, func: ex });
      const cancelCode = fRet === "V" ? I.ret : [...I.call(cancelInt), ...fromRaw(ft.results[0])!, ...I.ret];
      e.redirects.push({
        f: cs.f,
        target: cs.T,
        ordinal: 0,
        newTarget: g,
        prefix: ft.params.flatMap((_, i) => I.localGet(i)),
        suffix: [...onIdle(id), ...I.ifVoid, ...I.call(takeCancelF), ...I.ifVoid, ...cancelCode, ...I.end, ...I.end],
      });
      added.push({ id, owner: cs.site.owner, method: cs.site.name + cs.site.desc, at: "INVOKE", target: cs.target, ordinal: 0, cancellable: true, ...(cs.tStatic ? { targetStatic: true } : {}), ...(cs.site.isStatic ? { static: true } : {}), woven: true });
    }
    // The wrappers (after the call sites: a copy carries f's redirected calls): f's prologue runs its HEAD hooks, calls the copy of f, then post(value, params...).
    for (const [f, { site, ids }] of wraps) {
      const t = m.typeOfFunc(f);
      const ret = parseMethodDesc(site.desc).ret;
      const copy = addCopy(m, e, f);
      const post: number[] = [];
      for (const id of ids) {
        post.push(
          ...guard(id, [
            ...args(site, site.isStatic ? 1 : 2),
            ...[...S(WOVEN_ARG.VALUE), ...S(0), ...toRaw(ret, I.localGet(0)), ...I.call(fireI), 0x1a],
            ...[...fireAt(site, id, 1), ...fromRaw(t.results[0])!, ...I.localSet(0)],
          ]),
        );
      }
      const postF = addFunc(m, e, { params: [t.results[0], ...t.params], results: [t.results[0]] }, [0], [...post, ...I.localGet(0), 0x0b]);
      const params = t.params.flatMap((_, i) => I.localGet(i));
      heads.set(f, [...(heads.get(f) ?? []), ...params, ...I.call(copy), ...params, ...I.call(postF), ...I.ret]);
    }
    // Parameters at entry: after whole methods, before the HEAD injects.
    const argHeads = new Map<number, number[]>();
    for (const { site, param, desc } of values ? argWork : []) {
      const t = m.typeOfFunc(site.f);
      const local = (site.isStatic ? 0 : 1) + param;
      const pt = t.params[local];
      if (wasmKind(pt) === "ref" && fromRaw(pt) === null) continue;
      if (asyncOff(site.f, `${site.owner}.${site.name}${site.desc}@ARG ${param}`)) continue;
      const id = id0++;
      const code = [
        ...args(site, site.isStatic ? 0 : 1),
        ...[...S(WOVEN_ARG.ARG), ...S(0), ...S(0), ...I.call(fireI), 0x1a],
        ...[...S(WOVEN_ARG.VALUE), ...S(0), ...toRaw(desc, I.localGet(local)), ...I.call(fireI), 0x1a],
        ...fireAt(site, id, 0),
        ...fromRaw(pt)!,
        ...I.localSet(local),
      ];
      argHeads.set(site.f, [...(argHeads.get(site.f) ?? []), ...guard(id, code)]);
      added.push({ id, owner: site.owner, method: site.name + site.desc, at: "ARG", param, argType: desc, ...(site.isStatic ? { static: true } : {}), woven: true });
    }
    for (const [f, code] of argHeads) heads.set(f, [...code, ...(heads.get(f) ?? [])]);
    // Whole methods: first in the prologue (they wrap the method's other hooks, as compiled METHOD hooks do).
    const methodHeads = new Map<number, number[]>();
    for (const { site } of calls ? methodWork : []) {
      if (isAsync(site.f) && (asyncCount.methods++, asyncStrict)) {
        skip("whole method: it can suspend (TeaVM async), so it can't run under the page", `${site.owner}.${site.name}${site.desc}@METHOD`);
        continue;
      }
      const t = m.typeOfFunc(site.f);
      const res = t.results[0];
      const objOk = (x: number[]) => wasmKind(x) !== "ref" || fromRaw(x) !== null;
      if ((res && wasmKind(res) === "ref" && !toHandle(res)) || !t.params.every(objOk)) {
        skip("whole method: an object of an abstract Wasm type (not woven yet)", `${site.owner}.${site.name}${site.desc}@METHOD`);
        continue;
      }
      const id = id0++;
      const copy = addCopy(m, e, site.f);
      const rawOf = (x: number[]) => (wasmKind(x) === "ref" ? [0x7f] : x);
      // The original for the page: (self handle, raw arguments) -> raw value.
      const javaParams = site.isStatic ? t.params : t.params.slice(1);
      const exBody = [
        ...(site.isStatic ? [] : [...I.localGet(0), ...fromRaw(t.params[0])!]),
        ...javaParams.flatMap((x, i) => (wasmKind(x) === "ref" ? [...I.localGet(i + 1), ...fromRaw(x)!] : I.localGet(i + 1))),
        ...I.call(copy),
        ...(res && wasmKind(res) === "ref" ? toHandle(res, e)! : []),
        0x0b,
      ];
      const ex = addFunc(m, e, { params: [[0x7f], ...javaParams.map(rawOf)], results: res ? [rawOf(res)] : [] }, [0], exBody);
      exportsAdded.push({ name: `lmw_o${id}`, func: ex });
      const code = [
        ...args(site, site.isStatic ? 0 : 1),
        ...[...S(WOVEN_ARG.METHOD), ...S(0), ...S(0), ...I.call(fireI), 0x1a],
        ...fireAt(site, id, 0),
        ...(res ? fromRaw(res)! : [0x1a]),
        ...I.ret,
      ];
      methodHeads.set(site.f, [...(methodHeads.get(site.f) ?? []), ...onIdle(id), ...I.ifVoid, ...code, ...I.end]);
      added.push({ id, owner: site.owner, method: site.name + site.desc, at: "METHOD", ...(site.isStatic ? { static: true } : {}), woven: true });
    }
    for (const [f, code] of methodHeads) heads.set(f, [...code, ...(heads.get(f) ?? [])]);
    // Redirect slots: first in the prologue (the woven copy replaces the whole method, its hooks included).
    const redirHeads = new Map<number, number[]>();
    let redirectNoFlag = 0;
    for (const { site, suspends } of calls && redirOn ? redirWork : []) {
      if (id0 >= ON_LIMIT) {
        redirectNoFlag++;
        continue;
      }
      const t = m.typeOfFunc(site.f);
      const res = t.results[0];
      const objOk = (x: number[]) => wasmKind(x) !== "ref" || fromRaw(x) !== null;
      if ((res && !objOk(res)) || !t.params.every(objOk)) continue;
      const id = id0++;
      // The page answers "handled" (1: the woven copy ran; its value is read as a cancel value is) or 0:
      // nothing woven, or the woven copy failed, and the game's own body runs.
      // Values wider than an int come as 32-bit halves, low first (a float as its bits).
      const half = () => [...I.call(cancelInt), 0xad]; // i64.extend_i32_u
      const wide64 = [...half(), ...half(), 0x42, 32, 0x86, 0x84]; // lo | (hi << 32)
      const value = !res ? [] : res[0] === 0x7d ? [...I.call(cancelInt), 0xbe] : res[0] === 0x7e ? wide64 : res[0] === 0x7c ? [...wide64, 0xbf] : [...I.call(cancelInt), ...fromRaw(res)!];
      const code = [
        ...args(site, site.isStatic ? 0 : 1),
        ...[...S(WOVEN_ARG.REDIRECT), ...S(0), ...S(0), ...I.call(fireI), 0x1a],
        ...fireAt(site, id, 0),
        ...I.ifVoid,
        ...value,
        ...I.ret,
        ...I.end,
      ];
      // Short-circuit: a flag that's off costs one call and a branch (every game method has this prologue).
      const idleCheck = fiberIdle === undefined ? [] : [...I.call(fiberIdle), ...I.ifVoid];
      redirHeads.set(site.f, [...I.i32(id), ...I.call(onF!), ...I.ifVoid, ...idleCheck, ...code, ...(idleCheck.length ? I.end : []), ...I.end]);
      added.push({ id, owner: site.owner, method: site.name + site.desc, at: "REDIRECT", ...(site.isStatic ? { static: true } : {}), ...(suspends ? { suspends: true } : {}), woven: true });
    }
    for (const [f, code] of redirHeads) heads.set(f, [...code, ...(heads.get(f) ?? [])]);
    report.redirectSlots = redirHeads.size;
    report.redirectNoFlag = redirectNoFlag;
    // Bridge exports: (self handle, raw arguments) -> raw value, the function called directly.
    const bridgeAdded: Record<string, string> = {};
    for (const { key, site } of bridgeOn ? [...bridgeWork, ...ctorBodies] : []) {
      if (isAsync(site.f) && (asyncCount.bridge++, asyncStrict)) {
        skip("bridge: it can suspend (TeaVM async), so it can't run under the page", key);
        continue;
      }
      const t = m.typeOfFunc(site.f);
      const res = t.results[0];
      const objOk = (x: number[]) => wasmKind(x) !== "ref" || fromRaw(x) !== null;
      if ((res && wasmKind(res) === "ref" && !toHandle(res)) || !t.params.every(objOk)) {
        skip("bridge: an object of an abstract Wasm type (not woven yet)", key);
        continue;
      }
      const rawOf = (x: number[]) => (wasmKind(x) === "ref" ? [0x7f] : x);
      const javaParams = site.isStatic ? t.params : t.params.slice(1);
      const body = [
        ...(site.isStatic ? [] : [...I.localGet(0), ...fromRaw(t.params[0])!]),
        ...javaParams.flatMap((x, i) => (wasmKind(x) === "ref" ? [...I.localGet(i + 1), ...fromRaw(x)!] : I.localGet(i + 1))),
        ...I.call(site.f),
        ...(res && wasmKind(res) === "ref" ? toHandle(res, e)! : []),
        0x0b,
      ];
      const ex = addFunc(m, e, { params: [[0x7f], ...javaParams.map(rawOf)], results: res ? [rawOf(res)] : [] }, [0], body);
      const name = `lmw_b${Object.keys(bridgeAdded).length}`;
      exportsAdded.push({ name, func: ex });
      bridgeAdded[key] = name;
    }
    // Static field getters: (self) -> raw value.
    const fieldsAdded: Record<string, string> = {};
    for (const { key, g, desc, init } of statics ? staticWork : []) {
      const k = kind(desc);
      const res = k === "ref" ? [0x7f] : k === "i64" ? [0x7e] : k === "f32" ? [0x7d] : k === "f64" ? [0x7c] : [0x7f];
      const gt = m.globalTypes[g];
      const conv = k === "ref" ? (gt ? toHandle(gt, e) : I.call(handleOf)) : [];
      if (!conv) {
        skip("static field: its global isn't a Java object type", key);
        continue;
      }
      const body = [...(init !== undefined ? I.call(init) : []), 0x23, ...u(g), ...conv, 0x0b];
      const ex = addFunc(m, e, { params: [[0x7f]], results: [res] }, [0], body);
      const name = `lmw_g${Object.keys(fieldsAdded).length}`;
      exportsAdded.push({ name, func: ex });
      fieldsAdded[key] = name;
    }
    // Instance field getters (self) -> raw, setters (self, raw) on mutable fields.
    const instAdded: Record<string, { get: string; set?: string }> = {};
    for (const { key, type, index, desc, mutable, valType } of statics ? instWork : []) {
      const k = kind(desc);
      const packed = valType[0] === 0x78 || valType[0] === 0x77;
      const self = [...I.localGet(0), ...I.call(getObj!), ...I.refCastNull([0x63, ...sleb(type)])];
      const get = [0xfb, ...u(packed ? (desc === "C" || desc === "Z" ? 4 : 3) : 2), ...u(type), ...u(index)];
      const raw = k === "ref" ? [0x7f] : k === "i64" ? [0x7e] : k === "f32" ? [0x7d] : k === "f64" ? [0x7c] : [0x7f];
      const toH = k === "ref" ? toHandle(valType, e) : [];
      if (!toH) {
        skip("instance field: its struct field isn't a Java object type", key);
        continue;
      }
      const g = addFunc(m, e, { params: [[0x7f]], results: [raw] }, [0], [...self, ...get, ...toH, 0x0b]);
      const gName = `lmw_f${Object.keys(instAdded).length}`;
      exportsAdded.push({ name: gName, func: g });
      instAdded[key] = { get: gName };
      const conv = k === "ref" ? fromRaw(valType) : [];
      if (mutable && conv !== null && getObj !== undefined) {
        const sf = addFunc(m, e, { params: [[0x7f], raw], results: [] }, [0], [...self, ...I.localGet(1), ...conv, 0xfb, ...u(5), ...u(type), ...u(index), 0x0b]);
        exportsAdded.push({ name: `${gName}s`, func: sf });
        instAdded[key].set = `${gName}s`;
      }
    }
    e.newExports.push(...exportsAdded);
    for (const [f, code] of heads) e.prologue.set(f, code);
    return { e, added, wrapped: wraps.size, bridgeAdded, fieldsAdded, instAdded };
  };

  report.requests = reqs.length;
  let woven: Uint8Array | null = null;
  // Most first; each try leaves out the newest kind of weaving if the module doesn't validate.
  // [name, values, bridge, statics, calls, redirect slots]. Redirect slots go last of the new kinds: each
  // other kind is dropped first with them on, then everything is tried again without them.
  type Level = [string, boolean, boolean, boolean, boolean, boolean];
  const kinds: Level[] = [
    ["everything", true, true, true, true, true],
    ["without static fields", true, true, false, true, true],
    ["without bridge members", true, false, false, true, true],
  ];
  const levels: Level[] = [
    ...(redirWork.length ? [...kinds, ...kinds.map(([w, ...o]) => [w === "everything" ? "everything but redirect slots" : `${w}, no redirect slots`, ...o.slice(0, 4), false] as Level)] : kinds.map(([w, ...o]) => [w, ...o.slice(0, 4), false] as Level)),
    ["without call sites and whole methods", true, false, false, false, false],
    ["HEAD and void RETURN/TAIL only", false, false, false, false, false],
  ];
  redirOn = levels[0][5];
  let built = build(...(levels[0].slice(1, 5) as [boolean, boolean, boolean, boolean]));
  if (built.added.length || Object.keys(built.bridgeAdded).length || Object.keys(built.fieldsAdded).length || Object.keys(built.instAdded).length) {
    for (const [i, [what, ...opts]] of levels.entries()) {
      if (i) {
        redirOn = opts[4];
        built = build(...(opts.slice(0, 4) as [boolean, boolean, boolean, boolean]));
      }
      try {
        const bytes = applyEdits(m, built.e);
        new WebAssembly.Module(bytes as Uint8Array<ArrayBuffer>);
        woven = bytes;
        report.level = what;
        break;
      } catch (err) {
        ((report.errors ??= []) as string[]).push(`${what}: ${String(err).slice(0, 400)}`);
        console.log(`weave-hooks: ${what}: the woven module doesn't validate: ${String(err).slice(0, 300)}`);
      }
    }
  }
  Object.assign(report.fiber as Record<string, unknown>, { idleGuard: fiberIdle !== undefined, asyncWoven: asyncCount });
  const added = woven ? built.added : [];
  report.wrapped = woven ? built.wrapped : 0;
  report.woven = added.length;
  report.byAt = Object.fromEntries(["HEAD", "RETURN", "TAIL", "INVOKE", "METHOD", "ARG", "REDIRECT"].map((a) => [a, added.filter((x) => x.at === a).length]));
  report.valueHooks = added.filter((x) => !String(x.method).endsWith(")V") && (x.at !== "HEAD" || x.cancellable)).length;
  report.skipped = Object.fromEntries(Object.entries(skipped).map(([k, v]) => [k, { count: v.length, sample: v.slice(0, 12) }]));
  report.bridgeMembers = woven ? Object.keys(built.bridgeAdded).length : 0;
  report.staticFields = woven ? Object.keys(built.fieldsAdded).length : 0;
  report.instanceFields = woven ? Object.keys(built.instAdded).length : 0;
  report.bridgeSample = woven ? Object.keys(built.bridgeAdded).slice(0, 20) : [];
  // Targets that don't exist in this game version (no class, or no method of that name): real Fabric
  // skips an optional injection into them silently, so the runtime doesn't count those as parts off
  // (src/runtime/runtime.ts, table.absent). Keys "owner.name" and "owner.*".
  const absent = new Set<string>();
  for (const r of allReqs) {
    if (r.owner.startsWith("net/minecraft/server/")) continue;
    const ms = methodsOf(r.owner);
    if (!ms) absent.add(`${r.owner}.*`);
    else {
      const { name } = selector(r.method);
      if (!name.includes("*") && !ms.some((x) => x.name === name)) absent.add(`${r.owner}.${name}`);
    }
  }
  report.absent = absent.size;
  report.absentSample = [...absent].slice(0, 20);
  (table as Record<string, unknown>).absent = [...absent].sort();
  // Every skip, not only samples: what each mod still misses (docs/PLAN-80.md).
  if (reportPath) writeFileSync(reportPath.replace(/\.json$/, "") + ".skipped.json", JSON.stringify(skipped, null, 1));
  if (!woven) writeFileSync(tablePath, JSON.stringify(table));
  if (woven) {
    writeFileSync(wasmPath, woven);
    table.hooks.push(...(added as unknown as (Built & Record<string, unknown>)[]));
    if (notInClient.length) (table as Record<string, unknown>).notInClient = notInClient;
    writeFileSync(tablePath, JSON.stringify(table));
    if (bridge && (Object.keys(built.bridgeAdded).length || Object.keys(built.fieldsAdded).length || Object.keys(built.instAdded).length)) {
      Object.assign(bridge.methods, built.bridgeAdded);
      const fields = (bridge.fields ??= {});
      for (const [k, getter] of Object.entries(built.fieldsAdded)) fields[k] = { ...fields[k], get: getter };
      for (const [k, gs] of Object.entries(built.instAdded)) fields[k] = { ...fields[k], ...gs };
      // Virtual calls the build has no function for (an overridable method TeaVM dispatches inline): the
      // page dispatches them itself, from the receiver's class up to the first class declaring the method,
      // and runs that class's own body ("#direct"). It needs the superclasses and who declares what.
      const directTails = new Set(Object.keys(bridge.methods).filter((k) => k.endsWith("#direct") && !k.includes(".<init>")).map((k) => k.slice(k.lastIndexOf(".", k.indexOf("(")) + 1, -"#direct".length)));
      if (directTails.size) {
        const declarers: Record<string, string[]> = {};
        const supers: Record<string, string> = {};
        for (const o of gameClassNames(gamePrefixes)) {
          for (const c of methodsOf(o) ?? []) {
            const tail = c.name + c.desc;
            if (!directTails.has(tail) || c.access & (ACC_STATIC | ACC_PRIVATE)) continue;
            (declarers[tail] ??= []).push(o);
          }
          const sup = superOf.get(o);
          if (sup) supers[o] = sup;
        }
        Object.assign(bridge as Record<string, unknown>, { declarers, supers });
        report.virtualDispatch = { methods: directTails.size, classes: Object.keys(supers).length };
      }
      writeFileSync(bridgePath, JSON.stringify(bridge));
    }
    report.bytes = { before: m.bytes.length, after: woven.length };
  } else if (built.added.length || Object.keys(built.bridgeAdded).length || Object.keys(built.fieldsAdded).length) report.error = "no woven module validated; classes.wasm left as built";
  report.ms = Date.now() - t0;
  report.sample = added.slice(0, 20);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`weave-hooks: woven ${added.length} hooks (${JSON.stringify(report.byAt)}) of ${reqs.length} HEAD/RETURN/TAIL requests in ${report.ms} ms; skipped: ${Object.entries(skipped).map(([k, v]) => `${k} ${v.length}`).join(", ")}`);
}

if (process.argv[1]?.endsWith("weave-hooks.ts")) main();
