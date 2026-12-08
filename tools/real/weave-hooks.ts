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
 * What gets woven: @Inject-style hooks at HEAD (any method; cancellable only when it returns void) and at
 * RETURN / TAIL of void methods, not modifying a return value. The woven code calls the build's generic
 * modlab.gen.W::fireI once per argument (ids WOVEN_ARG_*, the page stacks them) and W::fire for the hook
 * itself; objects go through modlab.gen.H::of (a handle), longs and doubles as two 32-bit halves.
 * The game method is found by name in the module ("pkg.Class::name", TeaVM's names) and told apart from
 * its overloads by the official class file's descriptors and the Wasm parameter types; anything
 * ambiguous is left out and listed in the report.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { parseClass } from "../../src/classfile.ts";
import { parseMethodDesc } from "../../src/runtime/values.ts";
import { I, WasmModule, applyEdits, newEdits, type FuncType } from "../../spikes/wasm-weave/weave.ts";

/** Argument pushes (W.fireI(id, 0, x)); the page (src/web/page.ts wovenArg) rebuilds the values. */
export const WOVEN_ARG = { INT: 99990, LONG_LO: 99991, LONG_HI: 99992, FLOAT: 99993, DOUBLE_LO: 99994, DOUBLE_HI: 99995, STRING: 99996, BOOL: 99997 } as const;
export const WOVEN_FIRST_ID = 100000;

interface Req {
  owner: string;
  method: string;
  at: string;
  cancellable?: boolean;
  modifyReturn?: boolean;
  static?: boolean;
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

function main(): void {
  const [wasmPath, namesPath, tablePath, reqPath, officialDir, reportPath] = process.argv.slice(2);
  const report: Record<string, unknown> = {};
  const skipped: Record<string, string[]> = {};
  const skip = (why: string, what: string) => (skipped[why] ??= []).push(what);
  const t0 = Date.now();

  const table = JSON.parse(readFileSync(tablePath, "utf8")) as { hooks: (Built & Record<string, unknown>)[] };
  const builtKeys = new Set(table.hooks.map((h) => `${h.owner}.${h.method}@${h.at}`));
  const builtNames = new Set(table.hooks.map((h) => `${h.owner}.${h.method.split("(")[0]}@${h.at}`));
  let nextId = Math.max(WOVEN_FIRST_ID, ...table.hooks.map((h) => h.id + 1));
  const reqs = (JSON.parse(readFileSync(reqPath, "utf8")) as { hooks: Req[] }).hooks.filter((h) => h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL");

  // Official class methods, on demand.
  const classes = new Map<string, { name: string; desc: string; access: number }[] | null>();
  const methodsOf = (owner: string) => {
    if (!classes.has(owner)) {
      const f = join(officialDir, `${owner}.class`);
      try {
        classes.set(owner, existsSync(f) ? parseClass(new Uint8Array(readFileSync(f))).methods.map((m) => ({ name: m.name, desc: m.desc, access: m.access })) : null);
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

  // Functions by name ("pkg.Class::name", also TeaVM's "name_<n>" overload spellings), defined only.
  const byName = new Map<string, number[]>();
  for (const [f, n] of m.names) {
    if (!defined(f) || n.includes("@")) continue;
    const k = n.replace(/_\d+$/, "");
    (byName.get(k) ?? byName.set(k, []).get(k)!).push(f);
    if (k !== n) (byName.get(n) ?? byName.set(n, []).get(n)!).push(f);
  }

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
    const name = r.method.split("(")[0];
    const wantDesc = r.method.includes("(") ? r.method.slice(name.length) : null;
    const tag = `${r.owner}.${r.method}@${r.at}`;
    if (r.modifyReturn) {
      skip("changes the return value", tag);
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
      if (r.at !== "HEAD" && !c.desc.endsWith(")V")) {
        skip("RETURN/TAIL of a method that returns a value", key);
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
      if (fs.length > 1 || twins.length || allTwins.length) {
        skip("ambiguous between overloads", key);
        continue;
      }
      work.push({ site: { f: fs[0], owner: r.owner, desc: c.desc, name, isStatic }, req: r, key });
    }
  }

  // Code for one hook: push the arguments, fire, cancel or drop.
  const S = (v: number) => I.i32(v);
  const code = (s: Site, id: number, cancel: boolean): number[] => {
    const out: number[] = [];
    const { params } = parseMethodDesc(s.desc);
    let local = s.isStatic ? 0 : 1;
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
    out.push(...S(id), ...(s.isStatic ? S(0) : [...I.localGet(0), ...I.call(handleOf)]), ...I.call(fire));
    if (cancel) out.push(...I.ifVoid, ...I.ret, ...I.end);
    else out.push(0x1a);
    return out;
  };

  const e = newEdits();
  e.exits = new Map();
  const added: Record<string, unknown>[] = [];
  for (const { site, req } of work) {
    const id = nextId++;
    const isVoid = site.desc.endsWith(")V");
    const cancel = req.at === "HEAD" && isVoid && !!req.cancellable;
    const bytes = code(site, id, cancel);
    if (req.at === "HEAD") e.prologue.set(site.f, [...(e.prologue.get(site.f) ?? []), ...bytes]);
    else {
      const x = e.exits.get(site.f) ?? e.exits.set(site.f, { returns: [], tail: [] }).get(site.f)!;
      if (req.at === "RETURN") x.returns.push(...bytes);
      else x.tail.push(...bytes);
    }
    added.push({ id, owner: site.owner, method: site.name + site.desc, at: req.at, ...(cancel ? { cancellable: true } : {}), ...(site.isStatic ? { static: true } : {}), woven: true });
  }

  report.requests = reqs.length;
  report.woven = added.length;
  report.byAt = Object.fromEntries(["HEAD", "RETURN", "TAIL"].map((a) => [a, added.filter((x) => x.at === a).length]));
  report.skipped = Object.fromEntries(Object.entries(skipped).map(([k, v]) => [k, { count: v.length, sample: v.slice(0, 12) }]));
  if (added.length) {
    const woven = applyEdits(m, e);
    // Only a module the engine accepts replaces the built one.
    try {
      new WebAssembly.Module(woven as Uint8Array<ArrayBuffer>);
    } catch (err) {
      report.error = `woven module doesn't validate: ${String(err).slice(0, 400)}`;
      writeFileSync(reportPath, JSON.stringify(report, null, 2));
      console.log(`weave-hooks: ${report.error}; classes.wasm left as built`);
      return;
    }
    writeFileSync(wasmPath, woven);
    table.hooks.push(...(added as unknown as (Built & Record<string, unknown>)[]));
    writeFileSync(tablePath, JSON.stringify(table));
    report.bytes = { before: m.bytes.length, after: woven.length };
  }
  report.ms = Date.now() - t0;
  report.sample = added.slice(0, 20);
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`weave-hooks: woven ${added.length} hooks (${JSON.stringify(report.byAt)}) of ${reqs.length} HEAD/RETURN/TAIL requests in ${report.ms} ms; skipped: ${Object.entries(skipped).map(([k, v]) => `${k} ${v.length}`).join(", ")}`);
}

main();
