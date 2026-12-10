// Adds live mods to a built web client folder:
//   node tools/web-inject.mjs <web dir> <hookgen out dir> [index.html] [--inline] [--launcher-origin=<origin>]
// Writes modlab-config.js (hook table + bridge names from hookgen) and modlab-page.js (the page
// runtime bundle), and puts both <script> tags at the top of <head>, before the game's own scripts.
import { build } from "esbuild";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { workerStub } from "./worker-stub.mjs";

const inline = process.argv.includes("--inline"); // embed both scripts (single-file HTML builds)
// Sandbox phase 1 (docs/SANDBOX.md): the one launcher origin allowed to hand this game jars by
// postMessage. A build-time value, never taken from the page's URL (any site could frame it).
const launcherArg = process.argv.find((a) => a.startsWith("--launcher-origin="));
const launcherOrigin = launcherArg ? launcherArg.slice("--launcher-origin=".length) : undefined;
if (launcherOrigin !== undefined && !/^https?:\/\/[a-z0-9.-]+(:\d{1,5})?$/i.test(launcherOrigin)) {
  console.error(`web-inject: --launcher-origin must be an origin like https://play.example (got ${launcherOrigin})`);
  process.exit(2);
}
const [webDir, hookedDir, htmlName = "index.html"] = process.argv.slice(2).filter((a) => a !== "--inline" && !a.startsWith("--launcher-origin="));
if (!webDir || !hookedDir) {
  console.error("usage: node tools/web-inject.mjs <web dir> <hookgen out dir> [index.html]");
  process.exit(2);
}
const table = JSON.parse(readFileSync(join(hookedDir, "hooktable.json"), "utf8"));
const bridge = JSON.parse(readFileSync(join(hookedDir, "bridge.json"), "utf8"));
writeFileSync(join(webDir, "modlab-config.js"), `globalThis.modlabConfig = ${JSON.stringify({ table, bridge, minecraftVersion: table.minecraftVersion ?? "26.2", ...(launcherOrigin ? { launcherOrigin } : {}) })};\n`);
await build({ entryPoints: [new URL("../src/web/entry.ts", import.meta.url).pathname], bundle: true, format: "iife", target: "es2022", outfile: join(webDir, "modlab-page.js"), logLevel: "warning" });

// Server mixins (TASKS-90 D2): when the build wove the integrated server's module (server-hooktable.json),
// the worker gets its own config and bundle, loaded by a stub at the top of worker-bootstrap.js when the
// server module's Install first calls modlab.gameReady() (the mesh workers never do: nothing loads there).
const serverTable = join(webDir, "server-hooktable.json");
const bootPath = join(webDir, "worker-bootstrap.js");
if (existsSync(serverTable) && existsSync(bootPath) && process.env.LM_SERVER_MODS !== "0") {
  const sTable = JSON.parse(readFileSync(serverTable, "utf8"));
  const sBridgePath = join(webDir, "server-bridge.json");
  const sBridge = existsSync(sBridgePath) ? JSON.parse(readFileSync(sBridgePath, "utf8")) : bridge;
  writeFileSync(join(webDir, "modlab-config-server.js"), `globalThis.modlabConfig = ${JSON.stringify({ table: sTable, bridge: sBridge, minecraftVersion: sTable.minecraftVersion ?? "26.2", side: "server" })};\n`);
  await build({ entryPoints: [new URL("../src/web/worker-entry.ts", import.meta.url).pathname], bundle: true, format: "iife", target: "es2022", outfile: join(webDir, "modlab-worker.js"), logLevel: "warning" });
  let boot = readFileSync(bootPath, "utf8");
  if (!boot.includes("/* modlab-worker */")) {
    const stub = workerStub();
    writeFileSync(bootPath, stub + boot);
    console.log(`web-inject: server mods runtime stub added to ${bootPath} (${sTable.hooks.length} server hooks)`);
  }
}

const htmlPath = join(webDir, htmlName);
if (existsSync(htmlPath)) {
  let html = readFileSync(htmlPath, "utf8");
  if (!html.includes("modlab-page.js")) {
    const embed = (f) => `<script>${readFileSync(join(webDir, f), "utf8").replaceAll("</script", "<\\/script")}</script>`;
    // modlab-page.js marker comment keeps the "already injected" check working for inline builds.
    const tags = inline ? `<!-- modlab-page.js -->${embed("modlab-config.js")}${embed("modlab-page.js")}` : `<script src="modlab-config.js"></script><script src="modlab-page.js"></script>`;
    const at = html.search(/<head[^>]*>/i);
    if (at >= 0) {
      const end = html.indexOf(">", at) + 1;
      html = html.slice(0, end) + tags + html.slice(end); // (string concat: tags may contain "$&")
    } else html = tags + html;
    writeFileSync(htmlPath, html);
    console.log(`web-inject: added scripts to ${htmlPath}`);
  } else console.log(`web-inject: ${htmlPath} already has the scripts`);
} else console.log(`web-inject: no ${htmlPath}; include modlab-config.js and modlab-page.js yourself`);
console.log(`web-inject: ${table.hooks.length} hooks, ${Object.keys(bridge.methods).length} bridge methods, ${Object.keys(bridge.fields).length} bridge fields`);
