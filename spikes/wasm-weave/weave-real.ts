/**
 * A woven hook on the REAL client, for the in-game test: Minecraft::tick gets a prologue that calls one
 * of the build's existing no-argument hook natives (modlab.gen.N::v<k>, "(int id, int self)") with a
 * hook id no build ever had (WOVEN_ID), through the build's handle function (modlab.gen.H::of). The page's
 * fireVoid then sees WOVEN_ID every game tick: a hook that exists only because the bytes were woven at load.
 *
 *   npx tsx spikes/wasm-weave/weave-real.ts <classes.wasm> <classes.names.json> <out dir>
 * Writes <out dir>/classes.wasm and <out dir>/weave.json (what was woven, or why not).
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { I, WasmModule, applyEdits, newEdits } from "./weave.ts";

export const WOVEN_ID = 90000;

const [wasmPath, namesPath, outDir] = process.argv.slice(2);
mkdirSync(outDir, { recursive: true });
const info: Record<string, unknown> = { wovenId: WOVEN_ID };
try {
  const m = new WasmModule(new Uint8Array(readFileSync(wasmPath)));
  if (!m.names.size) for (const [k, v] of Object.entries(JSON.parse(readFileSync(namesPath, "utf8")) as Record<string, string>)) m.names.set(Number(k), v);
  const isI32 = (t: number[]) => t.length === 1 && t[0] === 0x7f;
  const isRef = (t: number[]) => t[0] === 0x63 || t[0] === 0x64 || (t[0] >= 0x69 && t[0] <= 0x74);
  const defined = (f: number) => f >= m.importedFuncs;
  // The build's generic woven call (modlab.gen.W::fire, javagen wovenSource), else a no-argument
  // fireVoid native: (i32 id, i32 self) -> i32
  const natives = [...m.find(/^modlab\.gen\.W::fire$/), ...m.find(/^modlab\.gen\.N::v\d+$/)].filter((f) => {
    const t = m.typeOfFunc(f);
    return t.params.length === 2 && t.params.every(isI32) && t.results.length === 1 && isI32(t.results[0]);
  });
  const handle = m.find(/^modlab\.gen\.H::of$/).filter((f) => {
    const t = m.typeOfFunc(f);
    return t.params.length === 1 && isRef(t.params[0]) && t.results.length === 1 && isI32(t.results[0]);
  });
  const tick = m.find(/^net\.minecraft\.client\.Minecraft::tick$/).filter(defined).filter((f) => {
    const t = m.typeOfFunc(f);
    return t.params.length === 1 && isRef(t.params[0]) && t.results.length === 0;
  });
  info.candidates = { natives: natives.slice(0, 5).map((f) => m.names.get(f)), handle: handle.map((f) => m.names.get(f)), tick: tick.map((f) => m.names.get(f)) };
  if (!natives.length || !handle.length || !tick.length) throw new Error("missing a native, H::of or Minecraft::tick as a callable function");
  const e = newEdits();
  e.prologue.set(tick[0], [...I.i32(WOVEN_ID), ...I.localGet(0), ...I.call(handle[0]), ...I.call(natives[0]), 0x1a]);
  const woven = applyEdits(m, e);
  writeFileSync(join(outDir, "classes.wasm"), woven);
  info.woven = { target: m.names.get(tick[0]), native: m.names.get(natives[0]), handle: m.names.get(handle[0]), bytes: woven.length };
} catch (err) {
  info.error = String(err);
}
writeFileSync(join(outDir, "weave.json"), JSON.stringify(info, null, 2));
console.log(JSON.stringify(info));
