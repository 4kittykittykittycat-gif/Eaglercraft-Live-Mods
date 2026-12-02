// Verifies the scanner runs in a real browser: bundles src/ with esbuild and scans the fixture jars in headless Chromium.
// Run: node tools/browser-check.mjs   (needs esbuild + playwright with Chromium installed)
import { build } from "esbuild";
import { chromium } from "playwright";
import { readFileSync } from "node:fs";

const { outputFiles } = await build({ entryPoints: ["src/index.ts"], bundle: true, format: "iife", globalName: "ModLab", write: false });
const bundle = outputFiles[0].text;
const browser = await chromium.launch();
const page = await browser.newPage();
await page.setContent("<!doctype html><title>modlab</title>");
await page.addScriptTag({ content: bundle });
const results = {};
for (const name of ["good", "advanced", "evil", "outer", "bomb"]) {
  const b64 = readFileSync(`test/fixtures/jars/${name}.jar`).toString("base64");
  results[name] = await page.evaluate(async ([name, b64]) => {
    const bytes = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
    const env = { minecraftVersion: "26.2", caps: ModLab.CAPS_STAGE1, providedMods: new Map([["fabricloader", "0.19.3"], ["java", "25"], ["fabric-api", "0.140.0"]]) };
    const r = await ModLab.scanBytes(bytes, name + ".jar", env);
    return `${r.verdict} in ${r.timingMs}ms`;
  }, [name, b64]);
}
console.log(await page.evaluate(() => navigator.userAgent));
console.log(results);
await browser.close();
const expected = { good: "WORKS", advanced: "NEEDS_CATALOG_BUILD", evil: "NOT_SUPPORTED", outer: "WORKS", bomb: "NOT_SUPPORTED" };
for (const [k, v] of Object.entries(expected)) if (!results[k].startsWith(v)) { console.error(`FAIL ${k}: ${results[k]}`); process.exit(1); }
console.log("browser check passed");
