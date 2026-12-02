/**
 * CLI: scan every .jar in a folder, print verdicts, write reports + census.
 *   npm run scan -- <folder-of-jars> [out-dir]
 * Writes <out>/reports/<jar>.json, <out>/census.csv, <out>/summary.csv.
 * Jars are read as data only; nothing from them is executed.
 */
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { CAPS_STAGE1, scanBytes, type ScanEnv } from "../src/scan.ts";

const [dir, out = "scan-out"] = process.argv.slice(2);
if (!dir) {
  console.error("usage: npm run scan -- <folder-of-jars> [out-dir]");
  process.exit(2);
}

const env: ScanEnv = {
  minecraftVersion: "26.2",
  caps: CAPS_STAGE1,
  // Edit to match what the client actually provides. UNVERIFIED defaults.
  providedMods: new Map([
    ["fabricloader", "0.19.3"],
    ["java", "25"],
    ["fabric-api", "0"],
  ]),
};

const csv = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
mkdirSync(join(out, "reports"), { recursive: true });
const census: string[] = ["jar,modId,mixinClass,targetClass,targetMethod,kind,position,cancellable"];
const summary: string[] = ["jar,modId,verdict,summary,ms"];
const counts: Record<string, number> = {};

for (const f of readdirSync(dir).filter((n) => n.endsWith(".jar")).sort()) {
  const bytes = new Uint8Array(readFileSync(join(dir, f)));
  const r = await scanBytes(bytes, f, env);
  counts[r.verdict] = (counts[r.verdict] ?? 0) + 1;
  writeFileSync(join(out, "reports", basename(f) + ".json"), JSON.stringify(r, null, 2));
  summary.push([f, r.mod?.id, r.verdict, r.summary, r.timingMs].map(csv).join(","));
  for (const c of r.census) {
    census.push([f, c.modId, c.mixinClass, c.targetClass, c.targetMethod, c.kind, c.position, c.cancellable].map(csv).join(","));
  }
  console.log(`${r.verdict.padEnd(20)} ${String(r.timingMs).padStart(5)}ms  ${f}  ${r.summary}`);
}
writeFileSync(join(out, "census.csv"), census.join("\n") + "\n");
writeFileSync(join(out, "summary.csv"), summary.join("\n") + "\n");
console.log("\n", counts, `\nwrote ${out}/`);
