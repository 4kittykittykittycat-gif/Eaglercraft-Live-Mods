// CI: the hook-generated toy game in real headless Chromium, with the page runtime (src/web) injected
// exactly as a real client would get it (tools/web-inject.mjs). Mods are loaded through
// modlab.loadJar and reach the game only through the functions the Wasm build self-installed.
//
//   node spikes/wasm-hooks/browser-run.mjs <teavm wasm-gc dir> <hookgen out dir> <out dir>
import { chromium } from "playwright";
import { createServer } from "node:http";
import { cpSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, extname } from "node:path";

const [wasmDir, hookedDir, outDir = "spike-out"] = process.argv.slice(2);
const web = join(outDir, "web");
mkdirSync(web, { recursive: true });
for (const f of readdirSync(wasmDir)) cpSync(join(wasmDir, f), join(web, f));
const wasm = readdirSync(web).find((f) => f.endsWith(".wasm"));
const rt = readdirSync(web).find((f) => f.endsWith("wasm-runtime.js"));
writeFileSync(
  join(web, "index.html"),
  `<!doctype html><html><head><meta charset="utf-8"><title>toy</title></head><body>
<script src="${rt}"></script>
<script>
(async () => {
  const t = await TeaVM.wasmGC.load("${wasm}");
  window.toy = t.exports;
  t.exports.frame(0); // first hooked call: the game self-installs into modlab.game
  window.toyLoaded = true;
})().catch((e) => { window.toyError = String(e && e.stack || e); });
</script></body></html>`,
);
execFileSync("node", [new URL("../../tools/web-inject.mjs", import.meta.url).pathname, web, hookedDir], { stdio: "inherit" });

const types = { ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };
const server = createServer((req, res) => {
  try {
    const p = join(web, decodeURIComponent(new URL(req.url, "http://x").pathname).replace(/^\/+/, "") || "index.html");
    const body = readFileSync(p);
    res.writeHead(200, { "content-type": types[extname(p)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404).end();
  }
}).listen(0);
const port = server.address().port;

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok, detail: String(detail) });
  console.log(`  ${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
};
const consoleLines = [];
const browser = await chromium.launch();
let ok = false;
try {
  const page = await browser.newPage();
  page.on("console", (m) => consoleLines.push(m.text()));
  page.on("pageerror", (e) => consoleLines.push(`pageerror: ${e.message}`));
  await page.goto(`http://127.0.0.1:${port}/index.html`);
  await page.waitForFunction(() => window.toyLoaded || window.toyError, null, { timeout: 30000 });
  const err = await page.evaluate(() => window.toyError);
  check("toy wasm loads in Chromium", !err, err);
  check("game self-installed and called gameReady", await page.evaluate(() => window.modlab?.ready === true), consoleLines.filter((l) => l.includes("modlab")).join(" | "));
  check("drop panel is on the page", await page.evaluate(() => !!document.getElementById("modlab-panel")));

  const jar = (n) => readFileSync(new URL(`../../test/fixtures/jars/${n}.jar`, import.meta.url)).toString("base64");
  const load = (n) =>
    page.evaluate(async ([n, b64]) => {
      const info = await window.modlab.loadJar(Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)), `${n}.jar`);
      return { id: info.id, verdict: info.verdict, status: info.status, hooks: info.hooks, log: info.log };
    }, [n, jar(n)]);

  const good = await load("good");
  check("goodmod WORKS and active in the browser", good.verdict === "WORKS" && good.status === "active", JSON.stringify(good));
  const r = await page.evaluate(() => {
    window.toy.drainDraws();
    const t0 = performance.now();
    for (let i = 0; i < 100; i++) window.toy.frame(i * 0.25);
    const ms = performance.now() - t0;
    return { draws: String(window.toy.drainDraws()).split("\n").filter(Boolean), ms, fps: window.toy.getFps() };
  });
  check("goodmod draws its frame counter in the browser", r.draws.at(-1)?.startsWith("frames "), r.draws.at(-1));
  check("goodmod's @ModifyReturnValue caps getFps at 999", r.fps === 999, r.fps);

  const title = await load("redirect");
  check("call-site mod (redirect) is active", title.status === "active", JSON.stringify(title));
  const t = await page.evaluate(() => {
    window.toy.drainDraws();
    window.toy.title(4);
    return String(window.toy.drainDraws()).split("\n").filter(Boolean).join(" | ");
  });
  check("@Redirect replaces a call inside the Wasm game", t === "Minecraft R4@4,2#aaaaaa", t);

  const bad = await load("throwing");
  await page.evaluate(() => { for (let i = 0; i < 10; i++) window.toy.frame(0); });
  const status = await page.evaluate((id) => window.modlab.list().find((x) => x.id === id)?.status, bad.id);
  check("a throwing mod is disabled, game keeps rendering", status === "disabled", status);
  const hud = await page.evaluate(() => String(window.toy.drainDraws()).split("\n").filter((d) => d.startsWith("hud@")).length);
  check("game still renders after the strike-out", hud === 10, hud);
  writeFileSync(join(outDir, "browser-100-frames-ms.txt"), String(r.ms));
  ok = checks.every((c) => c.ok);
} catch (e) {
  check("browser run finished", false, e.stack ?? e);
} finally {
  await browser.close();
  server.close();
}
writeFileSync(join(outDir, "browser.json"), JSON.stringify({ ok, checks, console: consoleLines.slice(-200) }, null, 2));
console.log(`browser run: ${ok ? "PASS" : "FAIL"}`);
process.exit(ok ? 0 : 1);
