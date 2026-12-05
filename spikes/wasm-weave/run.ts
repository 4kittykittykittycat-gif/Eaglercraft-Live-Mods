/**
 * CI runner for the load-time weaving spike: takes TeaVM's Wasm-GC build of the vanilla toy game,
 * weaves three edits into the bytes, loads both versions and compares. Writes results.json.
 *
 *   npx tsx spikes/wasm-weave/run.ts <dir with game.wasm + runtime js> <out dir>
 *
 * Questions it answers: does TeaVM's output keep Java method names; are the targets still functions
 * (not inlined away); do a HEAD hook with cancel, a call-site redirect and a new exported bridge
 * function work in TeaVM's module; how long does weaving take.
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { I, WasmModule, applyEdits, decodeAll, newEdits, walkBody } from "./weave.ts";

const [dir = "spikes/wasm-weave/java/build/generated/teavm/wasm-gc", outDir = "weave-out"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const R: Record<string, unknown> = { startedAt: new Date().toISOString(), node: process.version, checks: [] as unknown[] };
const checks = R.checks as { name: string; ok: boolean; detail?: unknown }[];
const check = (name: string, ok: boolean, detail?: unknown) => {
  checks.push({ name, ok, detail });
  console.log(`${ok ? "PASS" : "FAIL"} ${name}${detail === undefined ? "" : ` — ${JSON.stringify(detail)}`}`);
};
const walk = (d: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));

async function main() {
  const files = walk(dir);
  R.files = files.map((f) => `${f} ${statSync(f).size}`);
  const wasmPath = files.find((f) => f.endsWith(".wasm"))!;
  const all = walk(join(dir, "..", "..", "..", ".."));
  R.jsFiles = all.filter((f) => f.endsWith(".js") || f.endsWith(".mjs"));
  const runtimePath = (R.jsFiles as string[]).find((f) => /wasm-runtime|runtime/.test(f)) ?? (R.jsFiles as string[])[0];
  const bytes = new Uint8Array(readFileSync(wasmPath));

  let t = performance.now();
  const m = new WasmModule(bytes);
  R.parseMs = +(performance.now() - t).toFixed(2);
  R.module = { bytes: bytes.length, functions: m.funcTypeOf.length, imported: m.importedFuncs, types: m.types.length, named: m.names.size, sections: m.sections.map((x) => x.name ?? x.id) };
  t = performance.now();
  R.decodeAll = decodeAll(m);
  R.decodeAllMs = +(performance.now() - t).toFixed(2);
  R.decodeMsPerMB = +((R.decodeAllMs as number) / (bytes.length / 1e6)).toFixed(1);
  R.namesSample = [...m.names.values()].filter((n) => /Minecraft|Gui|LM|Exports|Main/.test(n)).slice(0, 120);
  check("TeaVM's module keeps Java method names (name section)", m.names.size > 0, { named: m.names.size });
  check("every function body decodes (needed to weave any of them)", (R.decodeAll as { failed: number }).failed === 0, R.decodeAll);

  const one = (re: RegExp, label: string) => {
    const hits = m.find(re);
    R[`find:${label}`] = hits.map((h) => `${h} ${m.names.get(h)}`);
    return hits.length === 1 ? hits[0] : hits.length > 1 ? hits.sort((a, b) => m.names.get(a)!.length - m.names.get(b)!.length)[0] : -1;
  };
  R.importNames = [...m.importNames.values()];
  const fFps = one(/^net\.minecraft\.client\.Minecraft::getFps$/, "Minecraft.getFps");
  const fVer = one(/^net\.minecraft\.client\.Minecraft::getLaunchedVersion$/, "Minecraft.getLaunchedVersion");
  const fTitle = one(/^net\.minecraft\.client\.gui\.Gui::renderTitle$/, "Gui.renderTitle");
  const fPut = one(/^weave\.LM::put$/, "LM.put");
  const fGet = one(/^weave\.LM::get$/, "LM.get");
  const fEnter = one(/^weave\.LM::callEnter$/, "LM.callEnter");
  const fRetI = one(/^weave\.LM::callRetI$/, "LM.callRetI");
  const fRetS = one(/^weave\.LM::callRetS$/, "LM.callRetS");
  // Inlining census of the vanilla build: which game methods survive as functions
  R.gameFunctions = [...m.names.values()].filter((n) => n.startsWith("net.minecraft.")).sort();
  const found = { fFps, fVer, fTitle, fPut, fGet, fEnter, fRetI, fRetS };
  R.found = found;
  check("the functions to weave and the generic natives are all in the module by name", Object.values(found).every((x) => x >= 0), found);

  // How many call sites does each target still have (inlining check)?
  const callers = (target: number) => {
    let n = 0;
    for (const [bs, be] of m.bodies) walkBody(bytes, bs, be, (_a, op, _n, imm) => op === 0x10 && imm === target && n++);
    return n;
  };
  if (fFps >= 0) R.callsToGetFps = callers(fFps);
  if (fVer >= 0) R.callsToGetLaunchedVersion = callers(fVer);
  if (fVer >= 0 && fTitle >= 0) {
    let n = 0;
    const [bs, be] = m.bodies[fTitle - m.importedFuncs];
    walkBody(bytes, bs, be, (_a, op, _n, imm) => op === 0x10 && imm === fVer && n++);
    R.renderTitleCallsGetLaunchedVersion = n;
  }
  if (fFps >= 0) R.getFpsType = m.typeOfFunc(fFps);
  if (fVer >= 0) R.getVerType = m.typeOfFunc(fVer);
  if (fPut >= 0) R.putType = m.typeOfFunc(fPut);
  if (fGet >= 0) R.getType = m.typeOfFunc(fGet);

  // ---- load: vanilla ----
  const load = await loadRuntime(runtimePath);
  const lmCalls: [number, number][] = [];
  let cancelFps = true;
  (globalThis as Record<string, unknown>).lm = {
    keep: 0,
    enter(self: number, id: number) {
      lmCalls.push([self, id]);
      if (id === 1) return cancelFps ? 1 : 0;
      if (id === 2) return 1;
      return 0;
    },
    retI: () => 99,
    retS: () => "LIVE",
  };
  const v = (await load(bytes)).exports;
  const vanilla = { fps: v.getFps(), title: (v.title(5), v.drainDraws()) };
  R.vanilla = vanilla;
  check("vanilla module loads and runs", vanilla.fps === 1234 && /Minecraft 26\.2/.test(String(vanilla.title)), vanilla);

  if (!Object.values(found).every((x) => x >= 0)) return;

  // ---- weave ----
  t = performance.now();
  const e = newEdits();
  // 1. HEAD hook with cancel on Minecraft.getFps(): enter(put(this), 1) != 0 -> return retI()
  e.prologue.set(fFps, [...I.localGet(0), ...I.call(fPut), ...I.i32(1), ...I.call(fEnter), ...I.ifVoid, ...I.call(fRetI), ...I.ret, ...I.end]);
  // 2. Call-site hook: Gui.renderTitle's call to getLaunchedVersion goes through a new wrapper
  const verType = m.funcTypeOf[fVer];
  const wrapper = m.funcTypeOf.length + e.newFuncs.length;
  e.newFuncs.push({ type: verType, locals: [0], expr: [...I.localGet(0), ...I.call(fPut), ...I.i32(2), ...I.call(fEnter), ...I.ifVoid, ...I.call(fRetS), ...I.ret, ...I.end, ...I.localGet(0), ...I.call(fVer), ...I.end] });
  e.redirects.push({ f: fTitle, target: fVer, ordinal: 0, newTarget: wrapper });
  // 3. Bridge without a build: export woven_getFps(handle) = ((Minecraft) LM.get(h)).getFps()
  const tI32 = m.types.length + e.newTypes.length;
  e.newTypes.push({ params: [[0x7f]], results: [[0x7f]] });
  const thisType = m.typeOfFunc(fFps).params[0];
  const bridgeFn = m.funcTypeOf.length + e.newFuncs.length;
  e.newFuncs.push({ type: tI32, locals: [0], expr: [...I.localGet(0), ...I.call(fGet), ...I.refCastNull(thisType), ...I.call(fFps), ...I.end] });
  e.newExports.push({ name: "woven_getFps", func: bridgeFn });
  let woven: Uint8Array;
  try {
    woven = applyEdits(m, e);
  } catch (err) {
    check("weaving applies", false, String(err));
    return;
  }
  R.weaveMs = +(performance.now() - t).toFixed(2);
  R.wovenBytes = woven.length;
  writeFileSync(join(outDir, "woven.wasm"), woven);
  let valid = true;
  try {
    await WebAssembly.compile(woven as Uint8Array<ArrayBuffer>);
  } catch (err) {
    valid = false;
    R.compileError = String(err);
  }
  check("the woven module validates and compiles", valid, R.compileError);
  if (!valid) return;

  const w = (await load(woven)).exports as Record<string, (...a: unknown[]) => unknown>;
  const fps = w.getFps();
  const enterAfterFps = lmCalls.slice();
  check("HEAD hook woven in at load: Minecraft.getFps() cancelled, returns the hook's value", fps === 99, { fps, calls: enterAfterFps });
  w.title(5);
  const draws = String(w.drainDraws());
  check("call-site hook woven in at load: Gui.renderTitle's getLaunchedVersion() call redirected", /Minecraft LIVE/.test(draws), { draws });
  const self = enterAfterFps.find((c) => c[1] === 1)?.[0] ?? 0;
  cancelFps = false;
  const viaBridge = (() => {
    try {
      const f = (w as Record<string, unknown>).woven_getFps ?? (w as { instance?: { exports?: Record<string, unknown> } }).instance?.exports?.woven_getFps;
      return typeof f === "function" ? (f as (h: number) => number)(self) : `no export (exports: ${Object.keys(w).join(",")})`;
    } catch (err) {
      return String(err);
    }
  })();
  check("bridge function added at load (no build): woven_getFps(handle) calls the game's getFps", viaBridge === 1234, { self, viaBridge });
  check("vanilla instance unaffected", v.getFps() === 1234);
}

async function loadRuntime(runtimePath: string): Promise<(b: Uint8Array) => Promise<{ exports: Record<string, (...a: unknown[]) => any> }>> {
  const text = readFileSync(runtimePath, "utf8");
  const tmp = join(tmpdir(), `teavm-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  const mjs = join(tmp, "runtime.mjs");
  writeFileSync(mjs, text);
  const mod = (await import(pathToFileURL(mjs).href)) as Record<string, any>;
  const load = mod.load ?? mod.default?.load ?? mod.default?.wasmGC?.load ?? (globalThis as any).TeaVM?.wasmGC?.load;
  if (typeof load !== "function") throw new Error(`no load() in runtime (keys ${Object.keys(mod)})`);
  // TeaVM's loader returns only its @JSExport functions; the raw instance (with exports the weaver
  // added) is taken where the page would take it: WebAssembly.instantiate.
  const W = WebAssembly as unknown as Record<string, (...a: any[]) => any>;
  const orig = W.instantiate;
  return async (b) => {
    let raw: Record<string, unknown> | undefined;
    W.instantiate = async (...a: any[]) => {
      const r = await orig.apply(WebAssembly, a);
      raw = (r.instance ?? r).exports;
      return r;
    };
    try {
      const r = await load(b);
      const ex = r.exports ?? r;
      return { exports: new Proxy(ex, { get: (t, k) => (k in t ? t[k] : raw?.[k as string]) }) };
    } finally {
      W.instantiate = orig;
    }
  };
}

main()
  .catch((err) => {
    R.error = String(err?.stack ?? err);
    console.error(err);
  })
  .finally(() => {
    R.ok = checks.length > 0 && checks.every((c) => c.ok) && !R.error;
    writeFileSync(join(outDir, "results.json"), JSON.stringify(R, null, 2));
    console.log(`weave spike: ${R.ok ? "OK" : "NOT OK"} (${checks.filter((c) => c.ok).length}/${checks.length})`);
  });
