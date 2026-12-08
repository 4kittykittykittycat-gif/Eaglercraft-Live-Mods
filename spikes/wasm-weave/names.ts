/**
 * Moves a Wasm module's function names out of the module: writes them as a map (function index ->
 * name, JSON) and rewrites the module without its "name" section, so the file players download stays
 * as lean as before while the weaver can still find game methods by name.
 *
 *   npx tsx spikes/wasm-weave/names.ts <classes.wasm> <classes.names.json>
 */
import { readFileSync, writeFileSync } from "node:fs";
import { WasmModule } from "./weave.ts";

/** The module's bytes without its "name" custom section (every other section byte for byte). */
export function stripNames(m: WasmModule): Uint8Array {
  const keep = m.sections.filter((s) => !(s.id === 0 && s.name === "name"));
  const size = 8 + keep.reduce((a, s) => a + (s.end - s.head), 0);
  const out = new Uint8Array(size);
  out.set(m.bytes.subarray(0, 8), 0);
  let o = 8;
  for (const s of keep) {
    out.set(m.bytes.subarray(s.head, s.end), o);
    o += s.end - s.head;
  }
  return out;
}

/** Function names as a JSON map ("index": "pkg.Class::method"). */
export function namesJson(m: WasmModule): string {
  return JSON.stringify(Object.fromEntries(m.names));
}

if (process.argv[1]?.endsWith("names.ts")) {
  const [wasmPath, mapPath] = process.argv.slice(2);
  const m = new WasmModule(new Uint8Array(readFileSync(wasmPath)));
  if (!m.names.size) {
    console.log(`names: ${wasmPath} has no function names; nothing to do`);
  } else {
    writeFileSync(mapPath, namesJson(m));
    // Global names too (static fields), for weaving bridge getters: <map>.globals.json.
    if (m.globalNames.size) writeFileSync(mapPath.replace(/(\.names)?\.json$/, ".globals.json"), JSON.stringify(Object.fromEntries(m.globalNames)));
    // Struct type names and their field names (instance fields, for weaving bridge getters): <map>.fields.json.
    if (m.typeNames.size && m.fieldNames.size) {
      const out: Record<string, { type: number; fields: Record<string, string> }> = {};
      for (const [t, name] of m.typeNames) {
        const fm = m.fieldNames.get(t);
        if (fm && m.structs.has(t)) out[name] = { type: t, fields: Object.fromEntries(fm) };
      }
      writeFileSync(mapPath.replace(/(\.names)?\.json$/, ".fields.json"), JSON.stringify(out));
    }
    const lean = stripNames(m);
    writeFileSync(wasmPath, lean);
    console.log(`names: ${m.names.size} function names, ${m.globalNames.size} global names -> ${mapPath}; ${wasmPath} ${m.bytes.length} -> ${lean.length} bytes; globals sample: ${[...m.globalNames.values()].slice(0, 5).join(" | ")}; ${m.typeNames.size} type names, ${m.fieldNames.size} with field names (sample: ${[...m.typeNames.values()].slice(0, 3).join(" | ")}; ${[...m.fieldNames.values()].slice(0, 1).flatMap((x) => [...x.values()].slice(0, 4)).join(" | ")})`);
  }
}
