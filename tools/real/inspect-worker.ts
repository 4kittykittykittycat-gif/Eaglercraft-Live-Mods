/**
 * What the integrated-server worker is made of, for running mod mixins there (TASKS-90 D2).
 * Prints names and counts only (no game or kit code):
 *   npx tsx tools/real/inspect-worker.ts <server-worker.wasm> [worker-bootstrap.js] [classes.wasm]
 *
 * - imports by module (and the field names of any modlab import: the page glue compiled hooks call),
 * - whether the module has a name section, and how many functions are named per package,
 * - whether the javagen hooks (modlab.gen.*) and the woven-hook globals are in it,
 * - which identifiers the bootstrap's import object passes, and how it gets the module.
 */
import { readFileSync, existsSync } from "node:fs";
import { WasmModule } from "../../spikes/wasm-weave/weave.ts";

const [wasmPath, bootPath, clientPath] = process.argv.slice(2);

function inspect(label: string, path: string) {
  const bytes = new Uint8Array(readFileSync(path));
  const m = new WasmModule(bytes);
  console.log(`== ${label}: ${path} (${bytes.length} bytes)`);
  const byModule = new Map<string, string[]>();
  for (const [, n] of m.importNames) {
    const dot = n.indexOf(".");
    const mod = n.slice(0, dot);
    (byModule.get(mod) ?? byModule.set(mod, []).get(mod)!).push(n.slice(dot + 1));
  }
  for (const [mod, fields] of byModule) {
    const show = mod === "modlab" || fields.length <= 12 ? fields.join(", ") : `${fields.slice(0, 12).join(", ")}, ...`;
    console.log(`  imports ${mod}: ${fields.length} (${show})`);
  }
  console.log(`  name section: ${m.names.size} function names`);
  const pkgs = new Map<string, number>();
  for (const [, n] of m.names) {
    const cls = n.split("::")[0];
    const pkg = cls.split(".").slice(0, 3).join(".");
    pkgs.set(pkg, (pkgs.get(pkg) ?? 0) + 1);
  }
  for (const [p, c] of [...pkgs].sort((a, b) => b[1] - a[1]).slice(0, 15)) console.log(`    ${c}\t${p}`);
  const hooks = [...m.names.values()].filter((n) => n.startsWith("modlab.")).length;
  console.log(`  modlab.* functions (compiled hooks and their glue): ${hooks}`);
  for (const probe of ["net.minecraft.client.server.IntegratedServer::initServer", "net.minecraft.world.level.biome.MultiNoiseBiomeSource::getNoiseBiome", "net.minecraft.server.MinecraftServer::tickServer", "net.minecraft.server.level.ServerLevel::tick", "net.minecraft.commands.Commands::performCommand"]) {
    console.log(`  ${probe}: ${m.find(new RegExp(`^${probe.replace(/[.$]/g, "\\$&")}$`)).length} function(s)`);
  }
  return m;
}

inspect("server worker", wasmPath);
if (clientPath && existsSync(clientPath)) inspect("client", clientPath);
if (bootPath && existsSync(bootPath)) {
  const js = readFileSync(bootPath, "utf8");
  console.log(`== bootstrap ${bootPath} (${js.length} chars)`);
  // Identifiers only: how the module is fetched and instantiated, and the import object's keys.
  const ids = new Set<string>();
  for (const m of js.matchAll(/\b(fetch|importScripts|instantiate(?:Streaming)?|compile(?:Streaming)?|postMessage|onmessage|addEventListener)\b/g)) ids.add(m[1]);
  console.log(`  calls: ${[...ids].join(", ")}`);
  const files = new Set<string>();
  for (const m of js.matchAll(/["'`]([\w./-]+\.(?:wasm|js|epk))["'`?]/g)) files.add(m[1]);
  console.log(`  files named: ${[...files].join(", ")}`);
  const keys = new Set<string>();
  for (const m of js.matchAll(/\b(modlab|teavm|imports?|env)\b/g)) keys.add(m[1]);
  console.log(`  import-object words: ${[...keys].join(", ")}`);
}
