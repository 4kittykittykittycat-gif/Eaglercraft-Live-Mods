/**
 * Hook generator CLI: compiled game classes + hook declarations -> hooked classes + generated Java.
 *
 *   npx tsx tools/hookgen.ts --classes <dir> --decl <hooks.decl.json> --out <dir> [--backend teavm|jvm] [--entry pkg/Main]
 *
 * Writes <out>/classes (full classpath: every input class, hooked ones rewritten), <out>/src (generated
 * Java), <out>/hooktable.json (resolved, for the runtime and scanner), <out>/bridge.json, <out>/report.txt.
 * With --in-place, only the changed classes are written, back into --classes, and <out>/classes is skipped
 * (for real game builds with thousands of classes).
 */
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { generateHooks } from "../src/hookgen/hookgen.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";

const arg = (name: string, def?: string) => {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0) return process.argv[i + 1];
  if (def === undefined) {
    console.error(`missing --${name}`);
    process.exit(2);
  }
  return def;
};
const classesDir = arg("classes");
const decl = JSON.parse(readFileSync(arg("decl"), "utf8")) as HookTable;
const out = arg("out");
const backend = arg("backend", "teavm") as "teavm" | "jvm";
const entry = arg("entry", "") || undefined;
const inPlace = process.argv.includes("--in-place");
const jsExports = !process.argv.includes("--no-js-exports");
const lenient = process.argv.includes("--lenient");
const excludeFile = arg("exclude-bridge", "");
const excludeBridge = new Set(excludeFile ? readFileSync(excludeFile, "utf8").split("\n").map((l) => l.trim()).filter(Boolean) : []);

const input = new Map<string, Uint8Array>();
const walk = (d: string) => {
  for (const n of readdirSync(d)) {
    const p = join(d, n);
    if (statSync(p).isDirectory()) walk(p);
    else if (n.endsWith(".class")) input.set(relative(classesDir, p).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(p)));
  }
};
walk(classesDir);

const r = generateHooks(input, decl, { backend, entry, jsExports, lenient, excludeBridge });
const write = (p: string, data: string | Uint8Array) => {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, data);
};
let changed = 0;
for (const [name, bytes] of r.classes) {
  if (inPlace) {
    if (bytes === input.get(name)) continue;
    write(join(classesDir, `${name}.class`), bytes);
    changed++;
  } else write(join(out, "classes", `${name}.class`), bytes);
}
if (inPlace) r.report.push(`in place: ${changed} classes rewritten in ${classesDir}`);
for (const [path, text] of r.sources) write(join(out, "src", path), text);
write(join(out, "hooktable.json"), JSON.stringify(r.table, null, 2) + "\n");
write(join(out, "bridge.json"), JSON.stringify(r.bridge, null, 2) + "\n");
// Which bridge member each generated export calls (to exclude ones Java can't compile).
write(join(out, "bridge-members.txt"), [...Object.entries(r.bridge.methods).map(([k, v]) => `${v} ${k}`), ...Object.entries(r.bridge.fields).flatMap(([k, v]) => [`${v.get} ${k}`, ...(v.set ? [`${v.set} ${k}`] : [])])].join("\n") + "\n");
write(join(out, "report.txt"), r.report.join("\n") + "\n");
console.log(r.report.join("\n"));
console.log(`hookgen: ${input.size} classes in, ${r.table.hooks.length} hooks, ${Object.keys(r.bridge.methods).length + Object.keys(r.bridge.fields).length} bridge members, backend ${backend}`);
