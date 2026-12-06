/**
 * Weaving probe on the REAL client's classes.wasm (Eaglercraft's TeaVM 0.13.1 patch, ~134 MB), run in
 * the real-client workflow on the cached build. Answers, with numbers:
 *   - does the module keep Java method names, and in what form;
 *   - does every function body decode with weave.ts (TeaVM 0.13.1 opcodes);
 *   - of the methods real mods target (census.csv), how many are still functions (not inlined away);
 *   - a woven module (a prologue in a few real game functions, a new exported function) validates
 *     and compiles, and how long parse / weave / compile take at this size.
 *
 *   npx tsx spikes/wasm-weave/probe-real.ts <classes.wasm> <out.json> [census.csv] [classes.names.json]
 *
 * Names come from the module's name section, or from the map names.ts wrote when the build moved them out.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { I, WasmModule, applyEdits, decodeAll, newEdits } from "./weave.ts";

const [wasmPath, outPath = "weave-probe.json", censusPath, namesPath] = process.argv.slice(2);
const R: Record<string, unknown> = { startedAt: new Date().toISOString(), node: process.version };
const ms = (t: number) => +(performance.now() - t).toFixed(1);

async function main() {
  const bytes = new Uint8Array(readFileSync(wasmPath));
  let t = performance.now();
  const m = new WasmModule(bytes);
  R.parseMs = ms(t);
  if (!m.names.size && namesPath && existsSync(namesPath)) {
    t = performance.now();
    for (const [k, v] of Object.entries(JSON.parse(readFileSync(namesPath, "utf8")) as Record<string, string>)) m.names.set(Number(k), v);
    R.namesFrom = { map: namesPath, ms: ms(t) };
  }
  R.module = { bytes: bytes.length, functions: m.funcTypeOf.length, imported: m.importedFuncs, types: m.types.length, named: m.names.size, sections: m.sections.map((x) => `${x.name ?? x.id}:${x.end - x.start}`) };
  const names = [...m.names.values()];
  R.nameSample = names.filter((_, i) => i % Math.max(1, Math.floor(names.length / 40)) === 0).slice(0, 40);
  R.gameNamed = names.filter((n) => n.startsWith("net.minecraft.")).length;
  R.modlabNamed = names.filter((n) => n.startsWith("modlab.")).length;
  // What woven code could call: the build's generic hook natives (modlab.gen.N::v<id>), handles
  // (modlab.gen.H::of/get), with their Wasm types; and the import names (how TeaVM 0.13 binds natives).
  const sig = (f: number) => {
    try {
      const ty = m.typeOfFunc(f);
      return `(${ty.params.map((p) => p.map((b) => b.toString(16)).join("")).join(",")})->(${ty.results.map((p) => p.map((b) => b.toString(16)).join("")).join(",")})`;
    } catch {
      return "?";
    }
  };
  R.hookNatives = m.find(/^modlab\.gen\.N::/).slice(0, 30).map((f) => `${f} ${m.names.get(f)} ${sig(f)}`);
  R.hookNativeCount = m.find(/^modlab\.gen\.N::/).length;
  R.handles = m.find(/^modlab\.gen\.H::/).map((f) => `${f} ${m.names.get(f)} ${sig(f)}`).slice(0, 40);
  R.importNamesSample = [...m.importNames.values()].slice(0, 60);
  R.suffixes = Object.fromEntries(
    Object.entries(
      names.reduce((a: Record<string, number>, n) => {
        const k = /@\w+|\$vanilla\d*|_\d+$|\$\d+$/.exec(n)?.[0].replace(/\d+/g, "N") ?? "(none)";
        a[k] = (a[k] ?? 0) + 1;
        return a;
      }, {}),
    ).sort((x, y) => y[1] - x[1]),
  );
  t = performance.now();
  R.decodeAll = decodeAll(m);
  R.decodeAllMs = ms(t);

  // Census targets still present as functions (by "class::method", any overload).
  if (censusPath) {
    const byName = new Set(names.map((n) => n.replace(/\(.*$/, "")));
    const rows = readFileSync(censusPath, "utf8").split("\n").slice(1).filter(Boolean);
    const want = new Set<string>();
    for (const r of rows) {
      const cols = r.match(/("([^"]|"")*"|[^,]*)(,|$)/g)!.map((c) => c.replace(/,$/, "").replace(/^"|"$/g, ""));
      const [, , , targetClass, targetMethod, kind] = cols;
      if (!targetClass?.startsWith("net/minecraft/") || !targetMethod || targetMethod.startsWith("<") || ["accessor", "invoker", "interface", "unique", "shadow"].includes(kind)) continue;
      want.add(`${targetClass.replace(/\//g, ".")}::${targetMethod.replace(/\(.*$/, "")}`);
    }
    const present = [...want].filter((w) => byName.has(w));
    R.censusTargets = { methods: want.size, presentAsFunctions: present.length, missingSample: [...want].filter((w) => !byName.has(w)).slice(0, 40) };
  }

  // Weave: a no-op prologue (i32.const 0; drop) in a few named game functions + a new exported function.
  const pick = (re: RegExp) => m.find(re).filter((f) => f >= m.importedFuncs);
  const targets = [...pick(/^net\.minecraft\.client\.Minecraft::tick$/), ...pick(/^net\.minecraft\.client\.gui\.screens\.TitleScreen::/).slice(0, 2), ...pick(/^net\.minecraft\./).slice(0, 3)].slice(0, 6);
  R.wovenTargets = targets.map((f) => `${f} ${m.names.get(f)}`);
  const e = newEdits();
  for (const f of targets) e.prologue.set(f, [...I.i32(0), 0x1a]);
  const tI = m.types.length;
  e.newTypes.push({ params: [[0x7f]], results: [[0x7f]] });
  e.newFuncs.push({ type: tI, locals: [0], expr: [...I.localGet(0), ...I.i32(1), 0x6a, ...I.end] }); // x + 1
  e.newExports.push({ name: "woven_probe", func: m.funcTypeOf.length });
  t = performance.now();
  const woven = applyEdits(m, e);
  R.weaveMs = ms(t);
  R.wovenBytes = woven.length;
  t = performance.now();
  try {
    await WebAssembly.compile(woven as Uint8Array<ArrayBuffer>);
    R.compile = "ok";
  } catch (err) {
    R.compile = String(err).slice(0, 400);
  }
  R.compileMs = ms(t);
  t = performance.now();
  try {
    await WebAssembly.compile(bytes as Uint8Array<ArrayBuffer>);
    R.compileVanilla = "ok";
  } catch (err) {
    R.compileVanilla = String(err).slice(0, 400);
  }
  R.compileVanillaMs = ms(t);
}

main()
  .catch((err) => (R.error = String(err?.stack ?? err)))
  .finally(() => {
    writeFileSync(outPath, JSON.stringify(R, null, 2));
    console.log(JSON.stringify({ ...R, nameSample: undefined }, null, 1).slice(0, 3000));
  });
