/**
 * CI runner: loads the TeaVM Wasm-GC build of the toy game in Node, runs the end-to-end scenario
 * against it (and against the JS toy game for comparison), and writes results.json.
 *
 *   npx tsx spikes/wasm-hooks/run-wasm.ts <gradle build dir> <out dir>
 *
 * Everything that could go wrong is recorded in the results rather than hidden, so a failed run is
 * still informative (exports seen, loader shape, first error).
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL, fileURLToPath } from "node:url";
import type { BridgeSpec, HookGlue, Originals } from "../../src/runtime/handles.ts";
import type { BridgeJson } from "../../src/hookgen/hookgen.ts";
import type { HookTable } from "../../src/runtime/hooktable.ts";
import { JsToyGame, type GameApi } from "./game.ts";
import { runScenario, type ScenarioReport } from "./scenario.ts";

const [buildDir = "spikes/wasm-hooks/java/build", outDir = "spike-out", hookedDir = "spikes/wasm-hooks/build/hooked"] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const here = (p: string) => fileURLToPath(new URL(p, import.meta.url));
const notes: string[] = [];
const results: Record<string, unknown> = { startedAt: new Date().toISOString(), node: process.version, notes };

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

async function loadTeaVM(runtimePath: string): Promise<(src: unknown, opts?: unknown) => Promise<{ exports: Record<string, (...a: unknown[]) => unknown> }>> {
  const text = readFileSync(runtimePath, "utf8");
  results.runtimeHead = text.slice(0, 400);
  const g = globalThis as Record<string, unknown> & { TeaVM?: { wasmGC?: { load?: unknown } } };
  const tmp = join(tmpdir(), `teavm-${Date.now()}`);
  mkdirSync(tmp, { recursive: true });
  try {
    const mjs = join(tmp, "runtime.mjs");
    writeFileSync(mjs, text);
    const mod = (await import(pathToFileURL(mjs).href)) as Record<string, unknown> & { default?: Record<string, unknown> };
    const load = mod.load ?? mod.default?.load ?? (mod.default as { wasmGC?: { load?: unknown } } | undefined)?.wasmGC?.load ?? g.TeaVM?.wasmGC?.load;
    if (typeof load === "function") {
      notes.push("runtime loaded as ES module");
      return load as never;
    }
    notes.push(`ES module import gave keys: ${Object.keys(mod).join(",")}`);
  } catch (err) {
    notes.push(`ES module import failed: ${(err as Error).message}`);
  }
  const cjs = join(tmp, "runtime.cjs");
  writeFileSync(cjs, text);
  createRequire(import.meta.url)(cjs);
  const load = g.TeaVM?.wasmGC?.load;
  if (typeof load !== "function") throw new Error("could not find TeaVM.wasmGC.load in the runtime script");
  notes.push("runtime loaded as a classic script (global TeaVM)");
  return load as never;
}

/** GameApi over the hook-GENERATED build: bridge and originals come from hookgen's bridge.json / hooktable.json. */
function wasmGame(x: Record<string, (...a: unknown[]) => unknown>, holder: { glue: HookGlue | null }, bridge: BridgeJson, table: HookTable, installed?: Record<string, (...a: unknown[]) => unknown>): GameApi {
  // Harness functions (frame, title, ...) are always exports; game functions come from the
  // self-installed modlab.game when `installed` is given (the path real clients use).
  const harness = (name: string) => {
    const f = x[name];
    if (typeof f !== "function") throw new Error(`export ${name} missing from the Wasm module`);
    return f;
  };
  const fn = (name: string) => {
    const f = installed ? installed[name] : x[name];
    if (typeof f !== "function") throw new Error(`${installed ? "installed function" : "export"} ${name} missing`);
    return f;
  };
  const methods: BridgeSpec["methods"] = {};
  for (const [key, name] of Object.entries(bridge.methods)) methods[key] = (self, args) => fn(name)(self, ...args);
  const fields: NonNullable<BridgeSpec["fields"]> = {};
  for (const [key, f] of Object.entries(bridge.fields)) fields[key] = { get: (self) => fn(f.get)(self), set: f.set ? (self, v) => void fn(f.set!)(self, v) : undefined };
  const originals: Originals = {};
  for (const h of table.hooks) if (h.at === "INVOKE" || h.at === "METHOD") originals[h.id] = (handle, args) => fn(`o${h.id}`)(handle, ...args);
  return {
    name: installed ? "teavm-wasm-gc (hook-generated, self-installed functions)" : "teavm-wasm-gc (hook-generated)",
    bridgeSpec: { methods, fields },
    originals,
    title: (xx) => void harness("title")(xx),
    version: () => String(harness("version")()),
    attach: (glue) => void (holder.glue = glue),
    setHook: (id, on) => void fn("setHook")(id, on ? 1 : 0),
    frame: (pt) => harness("frame")(pt) as number,
    getFps: () => harness("getFps")() as number,
    ticks: () => harness("ticks")() as number,
    drainDraws: () => String(harness("drainDraws")()).split("\n").filter(Boolean),
    bench: (mode, n) => harness("bench")(mode, n) as number,
  };
}

async function main(): Promise<boolean> {
  const jsTable = JSON.parse(readFileSync(here("./hooktable.json"), "utf8")) as HookTable;
  // The Wasm build uses what hookgen generated, not hand-written tables.
  const table = JSON.parse(readFileSync(join(hookedDir, "hooktable.json"), "utf8")) as HookTable;
  const bridge = JSON.parse(readFileSync(join(hookedDir, "bridge.json"), "utf8")) as BridgeJson;
  results.hookgenReport = readFileSync(join(hookedDir, "report.txt"), "utf8").trim().split("\n");
  const jarDir = here("../../test/fixtures/jars/");
  const jars = Object.fromEntries(
    ["good", "hud", "duck", "constant", "expr", "arg", "redirect", "wrap", "args", "condition", "invoke", "method", "overwrite", "badwrap", "redirect2", "cancel", "loop", "throwing", "flood", "escape", "advanced", "evil"].map((n) => [n, new Uint8Array(readFileSync(join(jarDir, `${n}.jar`)))]),
  );

  // Reference run on the JS toy game.
  const js = await runScenario(new JsToyGame(), jsTable, jars, { bench: true });
  results.js = js;

  const files = walk(buildDir).filter((f) => /wasm/.test(f));
  results.buildFiles = files.map((f) => `${f} (${statSync(f).size} bytes)`);
  const wasmPath = files.find((f) => f.endsWith(".wasm"));
  const runtimePath = files.find((f) => f.endsWith("wasm-runtime.js"));
  if (!wasmPath || !runtimePath) throw new Error(`TeaVM output not found under ${buildDir}`);

  const holder: { glue: HookGlue | null } = { glue: null };
  (globalThis as Record<string, unknown>).modlab = {
    cancelValue: () => holder.glue!.cancelValue(),
    fireVoid: (id: number, self: number, ...args: unknown[]) => holder.glue!.fireVoid(id, self, ...args),
    fireValue: (id: number, self: number, value: unknown, ...args: unknown[]) => holder.glue!.fireValue(id, self, value, ...args),
    fireCall: (id: number, self: number, recv: number, args: unknown[], enc: unknown[]) => holder.glue!.fireCall(id, self, recv, args, enc),
    fireConst: (id: number, self: number, v: unknown, enc: unknown[]) => holder.glue!.fireConst(id, self, v, enc),
    fireArg: (id: number, self: number, v: unknown, enc: unknown[]) => holder.glue!.fireArg(id, self, v, enc),
    fireMethod: (id: number, self: number, args: unknown[]) => holder.glue!.fireMethod(id, self, args),
    takeCancel: () => holder.glue!.takeCancel(),
  };

  const load = await loadTeaVM(runtimePath);
  const t0 = performance.now();
  let teavm;
  try {
    teavm = await load(new Uint8Array(readFileSync(wasmPath)));
    notes.push("loaded wasm from bytes");
  } catch (err) {
    notes.push(`load(bytes) failed: ${(err as Error).message}; retrying with a path`);
    teavm = await load(wasmPath, { nodejs: true });
  }
  results.wasmLoadMs = Math.round(performance.now() - t0);
  results.exports = Object.keys(teavm.exports).sort();

  const wasm: ScenarioReport = await runScenario(wasmGame(teavm.exports, holder, bridge, table), table, jars, { bench: true });
  results.wasm = wasm;

  // Pass 2, a fresh instance: everything the runtime calls goes through the functions the build
  // self-installs into globalThis.modlab.game (TeaVM @JSFunctor), as in the real client.
  const ml = (globalThis as Record<string, unknown>).modlab as Record<string, unknown>;
  ml.game = {};
  let readyCalls = 0;
  ml.gameReady = () => void readyCalls++;
  const teavm2 = await load(new Uint8Array(readFileSync(wasmPath)));
  teavm2.exports.setHook(0, 0); // first touch of Hooks -> Install.run()
  const game2 = ml.game as Record<string, (...a: unknown[]) => unknown>;
  results.installed = { functions: Object.keys(game2).sort(), readyCalls };
  const viaInstall: ScenarioReport = await runScenario(wasmGame(teavm2.exports, holder, bridge, table, game2), table, jars, { bench: false });
  viaInstall.checks.unshift({ name: "self-install registered functions and called gameReady once", ok: readyCalls === 1 && typeof game2.setHook === "function", detail: `ready=${readyCalls} fns=${Object.keys(game2).length}` });
  viaInstall.ok = viaInstall.checks.every((c) => c.ok);
  results.wasmInstalled = viaInstall;
  return wasm.ok && viaInstall.ok;
}

let ok = false;
try {
  ok = await main();
} catch (err) {
  results.error = (err as Error).stack ?? String(err);
}
results.ok = ok;
writeFileSync(join(outDir, "results.json"), JSON.stringify(results, null, 2));

const w = results.wasm as ScenarioReport | undefined;
const wi = results.wasmInstalled as ScenarioReport | undefined;
console.log(`wasm scenario: ${ok ? "PASS" : "FAIL"}`);
if (w) for (const c of w.checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` -- ${c.detail}`}`);
if (wi) console.log(`wasm scenario via self-installed functions: ${wi.ok ? "PASS" : "FAIL"} (${wi.checks.filter((c) => c.ok).length}/${wi.checks.length})`);
if (wi) for (const c of wi.checks) if (!c.ok) console.log(`  FAIL ${c.name} -- ${c.detail}`);
if (w?.bench) console.log("  wasm hook cost (ns/call):", w.bench);
if ((results.js as ScenarioReport | undefined)?.bench) console.log("  js   hook cost (ns/call):", (results.js as ScenarioReport).bench);
if (results.error) console.log(results.error);
process.exit(ok ? 0 : 1);
