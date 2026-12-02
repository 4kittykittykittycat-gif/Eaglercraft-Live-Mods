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
import type { HookGlue } from "../../src/runtime/handles.ts";
import type { HookTable } from "../../src/runtime/hooktable.ts";
import { JsToyGame, type GameApi } from "./game.ts";
import { runScenario, type ScenarioReport } from "./scenario.ts";

const [buildDir = "spikes/wasm-hooks/java/build", outDir = "spike-out"] = process.argv.slice(2);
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

function wasmGame(x: Record<string, (...a: unknown[]) => unknown>, holder: { glue: HookGlue | null }): GameApi {
  return {
    name: "teavm-wasm-gc",
    bridgeSpec: {
      methods: {
        "net/minecraft/client/gui/GuiGraphics.drawString(Ljava/lang/String;III)V": (self, [s, a, b, c]) => x.GuiGraphics_drawString(self, s, a, b, c),
        "net/minecraft/client/Minecraft.getInstance()Lnet/minecraft/client/Minecraft;": () => x.Minecraft_getInstance(),
        "net/minecraft/client/Minecraft.getFps()I": (self) => x.Minecraft_getFps(self),
        "net/minecraft/client/Minecraft.tick()V": (self) => x.Minecraft_tick(self),
        "net/minecraft/client/gui/Gui.render(Lnet/minecraft/client/gui/GuiGraphics;F)V": (self, [g, pt]) => x.Gui_render(self, g, pt),
        "net/minecraft/client/Minecraft.getLaunchedVersion()Ljava/lang/String;": (self) => x.Minecraft_getLaunchedVersion(self),
        "net/minecraft/client/gui/Gui.renderTitle(Lnet/minecraft/client/gui/GuiGraphics;I)V": (self, [g, xx]) => x.Gui_renderTitle(self, g, xx),
      },
      fields: {
        "net/minecraft/client/Minecraft.fps:I": { get: (self) => x.Minecraft_get_fps(self), set: (self, v) => void x.Minecraft_set_fps(self, v) },
      },
    },
    originals: {
      4: (recv, [s, a, b, c]) => x.Hook4_original(recv, s, a, b, c),
      6: (recv) => x.Hook6_original(recv),
      8: (self) => x.Hook8_original(self),
    },
    title: (xx) => void x.title(xx),
    version: () => String(x.version()),
    attach: (glue) => void (holder.glue = glue),
    setHook: (id, on) => void x.setHook(id, on ? 1 : 0),
    frame: (pt) => x.frame(pt) as number,
    getFps: () => x.getFps() as number,
    ticks: () => x.ticks() as number,
    drainDraws: () => String(x.drainDraws()).split("\n").filter(Boolean),
    bench: (mode, n) => x.bench(mode, n) as number,
  };
}

async function main(): Promise<boolean> {
  const table = JSON.parse(readFileSync(here("./hooktable.json"), "utf8")) as HookTable;
  const jarDir = here("../../test/fixtures/jars/");
  const jars = Object.fromEntries(
    ["good", "hud", "duck", "constant", "expr", "arg", "redirect", "wrap", "args", "condition", "invoke", "method", "overwrite", "badwrap", "redirect2", "cancel", "loop", "throwing", "flood", "escape", "advanced", "evil"].map((n) => [n, new Uint8Array(readFileSync(join(jarDir, `${n}.jar`)))]),
  );

  // Reference run on the JS toy game.
  const js = await runScenario(new JsToyGame(), table, jars, { bench: true });
  results.js = js;

  const files = walk(buildDir).filter((f) => /wasm/.test(f));
  results.buildFiles = files.map((f) => `${f} (${statSync(f).size} bytes)`);
  const wasmPath = files.find((f) => f.endsWith(".wasm"));
  const runtimePath = files.find((f) => f.endsWith("wasm-runtime.js"));
  if (!wasmPath || !runtimePath) throw new Error(`TeaVM output not found under ${buildDir}`);

  const holder: { glue: HookGlue | null } = { glue: null };
  (globalThis as Record<string, unknown>).modlab = {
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

  const wasm: ScenarioReport = await runScenario(wasmGame(teavm.exports, holder), table, jars, { bench: true });
  results.wasm = wasm;
  return wasm.ok;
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
console.log(`wasm scenario: ${ok ? "PASS" : "FAIL"}`);
if (w) for (const c of w.checks) console.log(`  ${c.ok ? "ok  " : "FAIL"} ${c.name}${c.ok ? "" : ` -- ${c.detail}`}`);
if (w?.bench) console.log("  wasm hook cost (ns/call):", w.bench);
if ((results.js as ScenarioReport | undefined)?.bench) console.log("  js   hook cost (ns/call):", (results.js as ScenarioReport).bench);
if (results.error) console.log(results.error);
process.exit(ok ? 0 : 1);
