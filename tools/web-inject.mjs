// Adds live mods to a built web client folder:
//   node tools/web-inject.mjs <web dir> <hookgen out dir> [index.html] [--inline]
// Writes modlab-config.js (hook table + bridge names from hookgen) and modlab-page.js (the page
// runtime bundle), and puts both <script> tags at the top of <head>, before the game's own scripts.
import { build } from "esbuild";
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const inline = process.argv.includes("--inline"); // embed both scripts (single-file HTML builds)
const [webDir, hookedDir, htmlName = "index.html"] = process.argv.slice(2).filter((a) => a !== "--inline");
if (!webDir || !hookedDir) {
  console.error("usage: node tools/web-inject.mjs <web dir> <hookgen out dir> [index.html]");
  process.exit(2);
}
const table = JSON.parse(readFileSync(join(hookedDir, "hooktable.json"), "utf8"));
const bridge = JSON.parse(readFileSync(join(hookedDir, "bridge.json"), "utf8"));
writeFileSync(join(webDir, "modlab-config.js"), `globalThis.modlabConfig = ${JSON.stringify({ table, bridge, minecraftVersion: table.minecraftVersion ?? "26.2" })};\n`);
await build({ entryPoints: [new URL("../src/web/entry.ts", import.meta.url).pathname], bundle: true, format: "iife", target: "es2022", outfile: join(webDir, "modlab-page.js"), logLevel: "warning" });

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
