// The first real test: the hooked 26.2 client in headless Chromium, our two test mods dropped in live.
//
//   node tools/real/ingame-test.mjs <web dir> <hookgen out dir> <mods dir> <out dir> [index.html] [--inline]
//
// Passes when: the game registers with the page runtime, both jars load as active, the tick mod logs
// from inside Minecraft.tick, the title mod logs from inside TitleScreen.render, and the top-left
// corner of the screen changes after the title mod loads.
// Published evidence is deliberately small: a crop of the corner the mod draws in and 192 px thumbnails.
import { chromium } from "playwright";
import { createServer } from "node:http";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync, existsSync, statSync } from "node:fs";
import { join, extname, resolve } from "node:path";

const inline = process.argv.includes("--inline");
const [webDir, hookedDir, modsDir, outDir, htmlName = "index.html"] = process.argv.slice(2).filter((a) => a !== "--inline");
mkdirSync(outDir, { recursive: true });
const T0 = Date.now();
const secs = () => Math.round((Date.now() - T0) / 1000);
// Sandbox phase 1 (docs/SANDBOX.md §2): a launcher on its own origin (another port) frames the game
// and hands it a jar by postMessage. Its server starts first: the game build needs its origin.
const launcherDir = join(outDir, "..", "launcher-harness");
mkdirSync(launcherDir, { recursive: true });
const launcherServer = createServer((req, res) => {
  const path = new URL(req.url, "http://x").pathname;
  // The launcher page and the one jar it hands over (our hello test mod); nothing else.
  if (path === "/launcher.html") return res.writeHead(200, { "content-type": "text/html", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp" }).end(readFileSync(join(launcherDir, "launcher.html")));
  if (path === "/jar/hello.jar" && existsSync(join(modsDir, "hello.jar"))) return res.writeHead(200, { "content-type": "application/java-archive" }).end(readFileSync(join(modsDir, "hello.jar")));
  res.writeHead(404).end();
}).listen(0);
const launcherOrigin = `http://127.0.0.1:${launcherServer.address().port}`;
execFileSync("node", [new URL("../web-inject.mjs", import.meta.url).pathname, webDir, hookedDir, htmlName, ...(inline ? ["--inline"] : []), `--launcher-origin=${launcherOrigin}`], { stdio: "inherit" });

// Candidate CSP for the game's own origin (docs/SANDBOX.md), report-only: it never blocks anything
// here; the console's "[Report Only]" lines (summed up in csp.json) show what the client still needs.
// Phase 2 candidate: phase 0's policy plus what runs 47328598759 and 47451603696 showed the client needs
// ('unsafe-eval': TeaVM's runtime evaluates strings; the page's own inline scripts by hash, computed
// per HTML file below) and the launcher origin as the only other frame ancestor. What is still reported
// is new evidence.
const CSP_BASE = `default-src 'self'; worker-src 'self' blob:; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' ${launcherOrigin}`;
const CSP = `script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval' <inline script hashes>; ${CSP_BASE}`;
/** sha256 hashes of an HTML file's inline scripts, as CSP sources. */
const inlineHashes = (html) => [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi)].map((m) => `'sha256-${createHash("sha256").update(m[1], "utf8").digest("base64")}'`);
const cspFor = (file, body) => `script-src 'self' 'wasm-unsafe-eval' 'unsafe-eval'${extname(file) === ".html" ? ` ${[...new Set(inlineHashes(body.toString("utf8")))].join(" ")}` : ""}; ${CSP_BASE}`;
const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript", ".wasm": "application/wasm", ".json": "application/json", ".css": "text/css", ".png": "image/png" };
const root = resolve(webDir);
const server = createServer((req, res) => {
  const p = resolve(root, "." + decodeURIComponent(new URL(req.url, "http://x").pathname));
  const file = p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, "index.html") : p;
  if (!file.startsWith(root) || !existsSync(file)) return res.writeHead(404).end();
  // Cross-origin isolation, in case the client uses SharedArrayBuffer / workers.
  const body = readFileSync(file);
  // CORP cross-origin: the launcher (another origin, cross-origin isolated) may frame the game.
  res.writeHead(200, { "content-type": types[extname(file)] ?? "application/octet-stream", "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "cross-origin", "content-security-policy-report-only": cspFor(file, body) });
  res.end(body);
}).listen(0);
const url = `http://127.0.0.1:${server.address().port}/${htmlName}`;

const checks = [];
const check = (name, ok, detail = "") => {
  checks.push({ name, ok: !!ok, detail: String(detail).slice(0, 2000), at: secs() });
  console.log(`  ${ok ? "ok  " : "FAIL"} [${secs()}s] ${name}${ok ? "" : ` -- ${String(detail).slice(0, 500)}`}`);
};
const lines = [];
// Diagnostic only (LM_JS_STACK, KB): a bigger V8 stack. The integrated-server worker overflowed its
// stack right after the player joined, with no mods too (run 47407398521): is it stack depth?
const jsStack = Number(process.env.LM_JS_STACK || 0);
const browser = await chromium.launch({
  args: ["--use-angle=swiftshader", "--enable-unsafe-swiftshader", "--ignore-gpu-blocklist", "--autoplay-policy=no-user-gesture-required", ...(jsStack > 0 ? [`--js-flags=--stack-size=${jsStack}`] : [])],
});
if (jsStack > 0) console.log(`  (diagnostic) V8 stack size ${jsStack} KB`);
const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
const page = await ctx.newPage();
page.on("console", (m) => lines.push(`[${secs()}s] ${m.type()}: ${m.text()}`));
// The integrated server runs in a worker: its console and errors are where a stuck world load shows.
const workerLines = [];
page.on("worker", (w) => {
  workerLines.push(`[${secs()}s] worker started: ${w.url().slice(0, 120)}`);
  w.on("console", (m) => workerLines.push(`[${secs()}s] ${m.type()}: ${m.text()}`));
  w.on("close", () => workerLines.push(`[${secs()}s] worker closed`));
});
// Page errors with their stack, wasm frames named from TeaVM's names file when it is served (a trap
// such as "illegal cast" says nothing on its own).
let wasmNames = null;
const nameFrames = (stack) => {
  if (wasmNames === null) {
    const f = join(root, "classes.names.json");
    try { wasmNames = existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : {}; } catch { wasmNames = {}; }
  }
  return stack.replace(/wasm-function\[(\d+)\]/g, (all, n) => (wasmNames[n] ? `${all} ${wasmNames[n]}` : all));
};
const errorLine = (e) => {
  const stack = String(e.stack ?? "").split("\n").slice(1, 16).map((l) => l.replace(/https?:\/\/[^ )]*\//g, "")).join("\n");
  return `[${secs()}s] pageerror: ${e.message}${stack ? `\n${nameFrames(stack)}` : ""}`;
};
page.on("pageerror", (e) => lines.push(errorLine(e)));
page.on("crash", () => lines.push(`[${secs()}s] PAGE CRASHED`));

const thumbs = [];
async function thumb(label) {
  try {
    const png = await page.screenshot();
    const t = await ctx.newPage();
    await t.setContent(`<img id=i style="width:192px;display:block" src="data:image/png;base64,${png.toString("base64")}">`);
    await t.waitForFunction(() => document.getElementById("i").complete);
    const small = await t.locator("#i").screenshot();
    await t.close();
    // Artifact paths can't hold ?, :, * ... (run 47323582485 lost its report to a "?" state in a label).
    const name = `thumb-${String(thumbs.length).padStart(2, "0")}-${String(label).replace(/[^\w.-]/g, "_")}.png`;
    writeFileSync(join(outDir, name), small);
    thumbs.push(name);
  } catch (e) {
    lines.push(`thumb failed: ${e.message}`);
  }
}
// The mod draws yellow (#FFFF55) text at GUI (4,4); at any GUI scale that lands in this strip.
const corner = () => page.screenshot({ clip: { x: 0, y: 0, width: 800, height: 60 } });
/** Pixels close to the mod's text colour (#FFFF55). The panorama behind the text moves, so a plain diff is not proof. */
async function yellowCount(png) {
  const t = await ctx.newPage();
  const n = await t.evaluate(async (s) => {
    const i = new Image(); i.src = "data:image/png;base64," + s; await i.decode();
    const c = new OffscreenCanvas(i.width, i.height); const g = c.getContext("2d"); g.drawImage(i, 0, 0);
    const d = g.getImageData(0, 0, i.width, i.height).data;
    let n = 0;
    for (let k = 0; k < d.length; k += 4) if (d[k] > 220 && d[k + 1] > 220 && d[k + 2] > 40 && d[k + 2] < 130) n++;
    return n;
  }, png.toString("base64"));
  await t.close();
  return n;
}
async function diffCount(a, b) {
  const t = await ctx.newPage();
  const n = await t.evaluate(async ([a, b]) => {
    const load = async (s) => { const i = new Image(); i.src = "data:image/png;base64," + s; await i.decode(); const c = new OffscreenCanvas(i.width, i.height); const g = c.getContext("2d"); g.drawImage(i, 0, 0); return g.getImageData(0, 0, i.width, i.height).data; };
    const x = await load(a), y = await load(b);
    let d = 0;
    for (let i = 0; i < x.length; i += 4) if (Math.abs(x[i] - y[i]) + Math.abs(x[i + 1] - y[i + 1]) + Math.abs(x[i + 2] - y[i + 2]) > 60) d++;
    return d;
  }, [a.toString("base64"), b.toString("base64")]);
  await t.close();
  return n;
}
const waitLog = async (re, ms) => {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    if (lines.some((l) => re.test(l))) return true;
    await page.waitForTimeout(500);
  }
  return false;
};

class WorldFirstDone extends Error {}
let ok = false;
try {
  await page.goto(url, { waitUntil: "load", timeout: 120000 });
  check("client page loads", true, url);
  check("page runtime installed before the game", await page.evaluate(() => typeof window.modlab === "object"));
  // Some builds wait for a click (audio / fullscreen). Click the top-left corner (nothing clickable
  // there on the title screen; the middle is the Multiplayer button) only until the game is ready.
  let ready = false;
  for (let i = 0; i < 60 && !ready; i++) {
    if (i % 6 === 0) await thumb(`wait${i * 5}s`);
    if (i % 4 === 1) await page.mouse.click(20, 20).catch(() => {});
    ready = await page.evaluate(() => window.modlab?.ready === true).catch(() => false);
    if (!ready) await page.waitForTimeout(5000);
  }
  check("game registered with the page runtime (first hooked call ran)", ready, lines.filter((l) => /modlab|error|Error/.test(l)).slice(-15).join("\n"));
  if (!ready) throw new Error("game never became ready");
  // Bisecting (workflow_dispatch input hook_off): hook ids kept off for this run (page.ts __lmHookOff).
  if (process.env.LM_HOOK_OFF) {
    const off = process.env.LM_HOOK_OFF.split(",").map(Number).filter((n) => Number.isInteger(n));
    await page.evaluate((ids) => { window.__lmHookOff = ids; }, off);
    console.log(`  hooks kept off: ${off.join(",")}`);
  }
  // CSP canary: an image from another origin must show up as a report-only img-src violation, or the
  // report in csp.json (empty in run 47319732138) proves nothing.
  await page.evaluate(() => { const i = new Image(); i.src = "https://csp-canary.invalid/x.png"; }).catch(() => {});
  await page.waitForTimeout(3000);

  // Into a singleplayer world, by clicking through the menus (1280x720, GUI scale 3): real mods'
  // in-world features (HUD, tooltips) need one. The built-in UI reports where the game is.
  // (A failing state() is reported, not fatal: run 47158665721 stopped on one after a mod screen.)
  const state = () =>
    page.evaluate(() => {
      try {
        return window.modlab.ui.state ? window.modlab.ui.state() : "?";
      } catch (e) {
        return `error: ${e && e.message}`;
      }
    });
  const waitState = async (want, ms) => {
    const t0 = Date.now();
    while (Date.now() - t0 < ms) {
      const s = await state();
      if (want.includes(s)) return s;
      await page.waitForTimeout(500);
    }
    return state();
  };
  // A screenshot that times out (the page stalled for 27-38 s at a time in the world on the CI runner,
  // run 47573483174) is noted and skipped: it must not end the test before the remaining checks.
  const shot = async (file) => {
    try {
      await shotOnce(file);
    } catch (e) {
      console.log(`  (screenshot ${file} skipped: ${String(e).split("\n")[0]})`);
    }
  };
  const shotOnce = async (file) => {
    const png = await page.screenshot({ timeout: 90_000 });
    const t = await ctx.newPage();
    await t.setContent(`<img id=i style="width:640px;display:block" src="data:image/png;base64,${png.toString("base64")}">`);
    await t.waitForFunction(() => document.getElementById("i").complete);
    writeFileSync(join(outDir, file), await t.locator("#i").screenshot());
    await t.close();
  };
  // Back to the title screen. Escape first; a mod's settings screen that ignores Escape (run 47718914843
  // shard 3: Collective's screen threw in every render, so the world test began on "modscreen") is
  // replaced by our Mods screen, whose parent is the title menu, and one Escape closes that.
  async function backToTitle() {
    for (let i = 0; i < 4 && (await state()) !== "title"; i++) {
      await page.keyboard.press("Escape");
      await page.waitForTimeout(900);
    }
    if ((await state()) === "title") return "title";
    await page.evaluate(() => window.modlab.ui.openMods?.()).catch(() => {});
    await waitState(["mods"], 5000);
    await page.keyboard.press("Escape");
    const s = await waitState(["title"], 5000);
    console.log(`  back to title through the Mods screen: ${s}`);
    return s;
  }
  /**
   * Into a singleplayer world by clicking through the menus. While it waits, a thumbnail every
   * minute and the worker's log show where a stuck load stops (HANDOFF §8.2).
   */
  async function enterWorld(waitMs) {
    const trail = [];
    let st = await state();
    trail.push(st);
    if (st === "title") {
      await page.mouse.click(640, 354); // Singleplayer
      st = await waitState(["selectWorld", "createWorld", "screen"], 10000);
      trail.push(st);
      // A mod can move or cover the title buttons (run 47743724133 shard 3: the click left the title
      // screen up, "title > title > title"): click once more, then the keyboard (Tab focuses the first
      // button, Singleplayer; Enter presses it), which doesn't depend on where the button is drawn.
      if (st === "title") {
        await shot("world-title-stuck.png");
        await page.mouse.click(640, 354);
        st = await waitState(["selectWorld", "createWorld", "screen"], 8000);
        trail.push(`again:${st}`);
      }
      if (st === "title") {
        await page.keyboard.press("Tab");
        await page.waitForTimeout(400);
        await page.keyboard.press("Enter");
        st = await waitState(["selectWorld", "createWorld", "screen"], 10000);
        trail.push(`keys:${st}`);
      }
      await shot("world-1.png");
      // Eaglercraft first shows "Starting Integrated Server…" while its server worker boots, then, with
      // no saved world, a "What would you like to do?" screen (Create New World / import / LAN / Cancel).
      // Runs before 47325615244 waited there for 8 minutes: it was never a hang (thumb-12 of 47319732138).
      if (st === "screen") {
        const booted = await waitLog(/Worker thread reported boot OK|server-worker:booted/, 180000);
        trail.push(booted ? "worker-booted" : "worker-not-booted");
        await page.waitForTimeout(4000);
        await shot("world-choice.png");
        await page.mouse.click(640, 280); // Create New World (top button: y 128-152 of 360 in world-choice.png of run 47325799350)
        st = await waitState(["selectWorld", "createWorld", "loading", "world"], 15000);
        trail.push(`choice:${st}`);
        await shot("world-choice-after.png");
      }
      if (st === "selectWorld") {
        await page.mouse.click(876, 594); // Create New World
        st = await waitState(["createWorld", "screen"], 10000);
        trail.push(st);
        await shot("world-2.png");
      }
      if (st === "createWorld") {
        for (const [x, y] of [[402, 651], [402, 684], [402, 636], [480, 690]]) {
          await page.mouse.click(x, y); // Create New World (footer)
          st = await waitState(["loading", "world", "world+screen", "screen"], 8000);
          trail.push(`${x},${y}:${st}`);
          if (st !== "createWorld") break;
        }
        await shot("world-3.png");
      }
      const t0 = Date.now();
      while (Date.now() - t0 < waitMs) {
        st = await waitState(["world"], 60000);
        if (st === "world") break;
        await thumb(`world-wait-${Math.round((Date.now() - t0) / 1000)}s`);
        // In the world with a screen over it for a minute (lab run 48068642023 shard 8: "world+screen"
        // until the timeout): a mod's screen opened on joining. Close it, as a player would.
        if (st === "world+screen") {
          trail.push("world+screen:Escape");
          await page.keyboard.press("Escape").catch(() => {});
        }
        // The game's pause menu (an Escape above opened it, or the page lost focus): back to the game,
        // as a player would (run 48561021877 shards 2 and 8 sat in a loaded world's pause menu).
        if (st === "pause") {
          trail.push("pause:Escape");
          await page.keyboard.press("Escape").catch(() => {});
        }
        workerLines.push(`[${secs()}s] (test) still not in a world: state=${st}; worker lines so far: ${workerLines.length}`);
      }
      trail.push(st);
    }
    return { st, trail };
  }

  // Diagnostic mode (workflow_dispatch input world_first): try a world before any mod is imported,
  // then stop. Tells a stuck integrated server in CI apart from one our mods break (HANDOFF §8.2).
  if (process.env.LM_WORLD_FIRST === "true") {
    // First launch shows Eaglercraft's profile screens before the title: the same clicks as below.
    let t = await waitState(["title"], 20000);
    for (const step of [() => page.keyboard.press("Escape"), () => page.mouse.click(640, 613), () => page.mouse.click(640, 570), () => page.keyboard.press("Escape")]) {
      if (t === "title") break;
      await thumb(`wf-not-title-${t}`);
      await step().catch(() => {});
      t = await waitState(["title"], 15000);
    }
    const { st, trail } = await enterWorld(300000);
    check("vanilla (no mods imported): a singleplayer world loads", st === "world", trail.join(" > "));
    if (st === "world") await shot("in-world-vanilla.png");
    throw new WorldFirstDone();
  }

  await thumb("ready");
  const before = await corner();
  writeFileSync(join(outDir, "corner-before.png"), before);

  // Import like a player: saved to the browser library, then loaded (same path as drop / Import Mods).
  const load = (name, dir = modsDir) =>
    page.evaluate(async ([name, b64]) => {
      const ml = window.modlab;
      await ml.importFiles([{ name, bytes: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) }]);
      const rows = Array.from({ length: ml.ui.count() }, (_, i) => Object.fromEntries(["key", "id", "verdict", "status", "reason", "fileName"].map((f) => [f, ml.ui.get(i, f)])));
      const row = rows.find((r) => r.fileName === name) ?? {};
      const info = ml.runtime.list().find((m) => m.id === row.id) ?? {};
      return { key: row.key, id: row.id, verdict: row.verdict, status: row.status, reason: row.reason, hooks: info.hooks ?? [] };
    }, [name, readFileSync(join(dir, name)).toString("base64")]);
  const hello = await load("hello.jar");
  check("hello.jar loads live: WORKS, active", hello.verdict === "WORKS" && hello.status === "active", JSON.stringify(hello));
  check("tick mod runs inside Minecraft.tick", await waitLog(/\[hello\] client ticks: 40/, 120000), lines.filter((l) => l.includes("hello")).slice(-5).join("\n"));

  let title = null;
  if (existsSync(join(modsDir, "hello-title.jar"))) {
    title = await load("hello-title.jar");
    check("hello-title.jar loads live: active", title.status === "active", JSON.stringify(title));
    let drew = await waitLog(/\[hello-title\] drew on the title screen/, 15000);
    // First launch opens Eaglercraft's Edit Profile screen instead of the title screen: try Escape,
    // then its Done button (bottom centre at 1280x720).
    if (!drew) {
      await thumb("not-title-1");
      await page.keyboard.press("Escape").catch(() => {});
      drew = await waitLog(/\[hello-title\] drew on the title screen/, 15000);
    }
    if (!drew) {
      await thumb("not-title-2");
      await page.mouse.click(640, 613).catch(() => {});
      drew = await waitLog(/\[hello-title\] drew on the title screen/, 20000);
    }
    // Then Eaglercraft may ask about the auto-generated username: "Continue Anyway" (middle button).
    if (!drew) {
      await thumb("not-title-3");
      await page.mouse.click(640, 570).catch(() => {});
      drew = await waitLog(/\[hello-title\] drew on the title screen/, 20000);
    }
    if (!drew) {
      await thumb("not-title-4");
      await page.keyboard.press("Escape").catch(() => {});
      drew = await waitLog(/\[hello-title\] drew on the title screen/, 15000);
    }
    check("title mod runs inside TitleScreen.extractRenderState", drew, lines.filter((l) => l.includes("hello-title")).slice(-5).join("\n"));
    // Proof on screen: the same corner with the mod switched off and back on, live.
    await page.waitForTimeout(2000);
    await page.evaluate((key) => window.modlab.ui.setEnabled(key, false), title.key);
    await page.waitForTimeout(1500);
    const off = await corner();
    await page.evaluate((key) => window.modlab.ui.setEnabled(key, true), title.key);
    await page.waitForTimeout(1500);
    const on = await corner();
    writeFileSync(join(outDir, "corner-off.png"), off);
    writeFileSync(join(outDir, "corner-on.png"), on);
    const yOff = await yellowCount(off), yOn = await yellowCount(on);
    check("the mod's yellow text is on screen, and goes away when the mod is switched off", yOn > 80 && yOn > 4 * yOff, `yellow pixels on=${yOn} off=${yOff} (before any mod: ${await yellowCount(before)})`);
  } else check("hello-title.jar was built", false, "missing (compile failed against the real jar; see build log)");
  await thumb("with-mods");

  // Mod assets: a jar with a language file. The game reloads resources and its Language now has our key.
  if (existsSync(join(modsDir, "hello-assets.jar"))) {
    const a = await load("hello-assets.jar");
    check("hello-assets.jar loads live: active", a.status === "active", JSON.stringify(a));
    const translated = await waitLog(/\[hello-assets\] lang: Live Mods translation works/, 90000);
    check("mod assets load: the game translates the mod's key from its lang file (built-in resource pack)", translated, lines.filter((l) => /hello-assets|assets/.test(l)).slice(-6).join("\n"));
  }

  // Real mods from Modrinth (tools/real/mods.txt), imported live one by one. Each is reported; the run
  // fails only if the game itself stops (ticks stop or page errors).
  const realDir = process.env.REAL_MODS_DIR;
  const realResults = [];
  if (realDir && existsSync(realDir)) {
    const { readdirSync } = await import("node:fs");
    const realJars = readdirSync(realDir).filter((n) => n.endsWith(".jar")).sort();
    // One import of all of them, as a player selecting many files (and as Fabric starts): every mod is
    // in before any entrypoint runs, so optional integrations (AppleSkin -> Cloth Config) see each other.
    await page.evaluate(() => (window.__lmBatch = []));
    for (const f of realJars)
      await page.evaluate(([name, b64]) => window.__lmBatch.push({ name, bytes: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) }), [f, readFileSync(join(realDir, f)).toString("base64")]);
    const batchErr = await page.evaluate(async () => {
      try {
        await window.modlab.importFiles(window.__lmBatch);
        return null;
      } catch (e) {
        return String(e);
      } finally {
        window.__lmBatch = [];
      }
    });
    if (batchErr) console.log(`  real mods batch import threw: ${batchErr}`);
    await page.waitForTimeout(3000);
    const rowOf = (name) =>
      page.evaluate((name) => {
        const ml = window.modlab;
        const rows = Array.from({ length: ml.ui.count() }, (_, i) => Object.fromEntries(["key", "id", "verdict", "status", "reason", "fileName"].map((f) => [f, ml.ui.get(i, f)])));
        const row = rows.find((r) => r.fileName === name) ?? {};
        return { key: row.key, id: row.id, verdict: row.verdict, status: row.status, reason: row.reason };
      }, name);
    for (const f of realJars) {
      const r = await rowOf(f).catch((e) => ({ error: String(e) }));
      const info = await page.evaluate((id) => {
        const m = window.modlab.runtime.list().find((x) => x.id === id);
        return m ? { status: m.status, strikes: m.strikes, errors: m.errors.map((e) => `${e.code} ${e.where}: ${e.message}`).slice(-3), log: m.log.slice(-5), hooks: m.hooks } : null;
      }, r.id ?? "");
      realResults.push({ jar: f, ...r, ...info });
      console.log(`  real mod ${f}: ${r.verdict ?? "?"} ${info?.status ?? r.status ?? r.error} strikes=${info?.strikes ?? "-"} hooks=[${(info?.hooks ?? []).join(",")}]${r.reason ? ` (${r.reason})` : ""}`);
    }
    writeFileSync(join(outDir, "real-mods.json"), JSON.stringify(realResults, null, 2));
    const before = lines.filter((l) => l.includes("[hello] client ticks")).length;
    await page.waitForTimeout(3000);
    const after = lines.filter((l) => l.includes("[hello] client ticks")).length;
    const live = realResults.filter((r) => r.status === "active").length;
    check(`real mods imported live (${live}/${realResults.length} running); the game keeps ticking`, after > before && !lines.some((l) => l.includes("pageerror")), realResults.map((r) => `${r.jar}: ${r.verdict}/${r.status}`).join(", "));
  }

  // Built-in Mods menu (compiled into the client): the title screen's Java hook registered it.
  check("built-in Mods menu is in the game (title screen hook ran)", await page.evaluate(() => typeof window.modlab.ui.openMods === "function"), lines.filter((l) => /livemods|built-in/.test(l)).slice(-5).join("\n"));
  if (await page.evaluate(() => typeof window.modlab.ui.openMods === "function")) {
    await page.evaluate(() => window.modlab.ui.openMods());
    await page.waitForTimeout(2500);
    await shot("mods-screen.png");
    await page.evaluate(() => window.modlab.ui.openImport && window.modlab.ui.openImport());
    await page.waitForTimeout(2500);
    await shot("import-screen.png");
    await page.keyboard.press("Escape");
    await page.waitForTimeout(800);
    await page.keyboard.press("Escape");
    await page.waitForTimeout(1500);
    await shot("back-to-title.png");
    check("Mods screens open and close without errors", !lines.some((l) => /built-in hook .* failed|pageerror/.test(l)), lines.filter((l) => /failed|pageerror/.test(l)).slice(-5).join("\n"));
  }


  // Live weaving, phase 1 (docs/TASKS-90.md B1): the game's classes come with the client and read lazily.
  const gc = await page.evaluate(async () => {
    const g = await window.modlab.gameClasses?.();
    if (!g) return null;
    const b = await g.get("net/minecraft/client/Minecraft");
    return { n: g.names().length, minecraft: b ? b.length : 0, magic: b ? Array.from(b.slice(0, 4)).map((x) => x.toString(16)).join("") : "" };
  }).catch((e) => ({ error: String(e) }));
  console.log(`  game classes: ${JSON.stringify(gc)}`);
  if (gc && !gc.error) check(`the game's classes load for live weaving (${gc.n} classes)`, gc.n > 1000 && gc.magic === "cafebabe", JSON.stringify(gc));

  // Mods' built-in resource packs (ModPacks.java; Impact Frames' frame packs, Simple Voice Chat's
  // icon packs): the page finds them in the jars, the game's Resource Packs list offers each one.
  const packs = await page.evaluate(() => {
    const u = window.modlab.ui;
    const n = u.packCount ? u.packCount() : 0;
    return { n, ids: Array.from({ length: n }, (_, i) => u.packId(i)), offered: u.packsOffered ? u.packsOffered() : -1 };
  });
  writeFileSync(join(outDir, "mod-packs.json"), JSON.stringify(packs, null, 2));
  console.log(`  mod resource packs: ${JSON.stringify(packs)}`);
  if (packs.n) check(`mods' built-in resource packs are in the Resource Packs list (${packs.offered}/${packs.n})`, packs.offered === packs.n, JSON.stringify(packs));

  // Mods' own settings screens (their Mod Menu integration): mod classes extending Screen, made live
  // through the client's peers. Each one is opened from the title screen, shown, and closed.
  const cfgLineStart = lines.length;
  const configurable = await page.evaluate((keys) => keys.filter((k) => window.modlab.ui.hasConfig?.(k)), realResults.filter((r) => r.status === "active" && r.key).map((r) => r.key));
  const cfgResults = [];
  for (const key of configurable.slice(0, 8)) {
    const r = realResults.find((x) => x.key === key);
    // A trap in the game while a screen opens (run 48017414837 shard 9: "illegal cast", an options save
    // suspended under a page frame) made page.evaluate throw and ended the whole test before the world:
    // stop here and let the crash reload below bring the mods back.
    try {
      // A page that stops answering (run 49134420851 shard 8: the game had stopped, and this waited 43
      // minutes for the job timeout): give up on it after a minute and reload below, as for a crash.
      const answer = (p) => Promise.race([p, new Promise((_, no) => setTimeout(() => no(new Error("the page stopped answering")), 60_000))]);
      await answer(page.evaluate((k) => window.modlab.ui.openConfigScreen?.(k), key));
      const s = await waitState(["modscreen"], 6000);
      await page.waitForTimeout(1500);
      const file = `config-${String(r.id ?? "mod").replace(/[^a-z0-9_-]/gi, "")}.png`;
      await shot(file);
      const info = await answer(page.evaluate((id) => {
        const m = window.modlab.runtime.list().find((x) => x.id === id);
        return m ? { status: m.status, strikes: m.strikes, errors: m.errors.slice(-3).map((e) => `${e.code} ${e.where}: ${e.message}`) } : null;
      }, r.id));
      cfgResults.push({ id: r.id, state: s, ...info, file });
      console.log(`  config screen ${r.id}: ${s} ${JSON.stringify(info)}`);
      await answer(backToTitle());
    } catch (e) {
      lines.push(`[${secs()}s] PAGE CRASHED in ${r.id}'s settings screen: ${String(e && e.message).slice(0, 200)}`);
      console.log(`  config screen ${r.id}: the game trapped (${String(e && e.message).slice(0, 160)})`);
      cfgResults.push({ id: r.id, state: "crashed" });
      break;
    }
  }
  writeFileSync(join(outDir, "config-screens.json"), JSON.stringify({ configurable: configurable.length, opened: cfgResults }, null, 2));
  if (configurable.length) check(`mods' own settings screens open live (${cfgResults.filter((c) => c.state === "modscreen").length}/${cfgResults.length} shown)`, cfgResults.some((c) => c.state === "modscreen"), JSON.stringify(cfgResults));
  await backToTitle().catch(() => {});

  // The feature test mod (tools/real/features-mod.ts): each beta feature logs "[features] ok <name>".
  const feat = await page.evaluate(() => {
    const m = window.modlab.runtime.list().find((x) => x.id === "livemods_features");
    return m ? { status: m.status, strikes: m.strikes, hooks: m.hooks, reason: m.reason, errors: m.errors.map((e) => `${e.code} ${e.where}: ${e.message}`).slice(-5), log: m.log.filter((l) => l.startsWith("[features]")) } : null;
  });
  if (feat) {
    const want = (feat.log.find((l) => l.startsWith("[features] expect ")) ?? "").slice(18).split(",").filter(Boolean);
    const bonus = (feat.log.find((l) => l.startsWith("[features] bonus ")) ?? "").slice(17).split(",").filter(Boolean);
    const done = new Set(feat.log.filter((l) => l.startsWith("[features] ok ")).map((l) => l.slice(14)));
    const missing = want.filter((w) => !done.has(w));
    writeFileSync(join(outDir, "features.json"), JSON.stringify({ ...feat, want, bonus, done: [...done], missing }, null, 2));
    console.log(`  features: ${feat.status} strikes=${feat.strikes} done=[${[...done].join(",")}] missing=[${missing.join(",")}] bonus=[${bonus.filter((b) => done.has(b)).join(",")}]`);
    check(`feature test mod: ${want.length - missing.length}/${want.length} beta features work live (${want.join(", ")})`, feat.status === "active" && feat.strikes === 0 && missing.length === 0, JSON.stringify({ missing, errors: feat.errors, reason: feat.reason }));
  }

  // A mod's settings screen can crash the game (run 47797052994: shard 3, Controlify's screen, "Can
  // only blur once per frame"; shard 0, a stack overflow on the way back to the title screen). The
  // page still answers "title" then, so the world test clicked at a crash screen and every mod of the
  // shard went uncounted. Crashed: reload; the saved, enabled mods start again by themselves.
  // Also the game stopping itself ("Stopping!": run 49134420851 shard 8, after an error reached the page).
  const crashedAt = lines.findIndex((l, i) => i >= cfgLineStart && /game crashed, the crash report is on the crash screen|Maximum call stack size exceeded|PAGE CRASHED|pageerror: (illegal cast|unreachable)|\]: Stopping!$/.test(l));
  if (crashedAt >= 0) {
    console.log(`  the game crashed after the settings screens (${lines[crashedAt].slice(0, 160)}): reloading with the saved mods`);
    await page.goto(url, { waitUntil: "load", timeout: 120000 });
    let again = false;
    for (let i = 0; i < 60 && !again; i++) {
      if (i % 4 === 1) await page.mouse.click(20, 20).catch(() => {});
      again = await page.evaluate(() => window.modlab?.ready === true).catch(() => false);
      if (!again) await page.waitForTimeout(5000);
    }
    // A reload opens Eaglercraft's Edit Profile screen again (run 47835564290: stuck there, state "?"):
    // the same way past it as at first launch, Escape, Done, then "Continue Anyway".
    let back = await waitState(["title"], 30000);
    for (const step of [() => page.keyboard.press("Escape"), () => page.mouse.click(640, 613), () => page.mouse.click(640, 570), () => page.keyboard.press("Escape")]) {
      if (back === "title") break;
      await step().catch(() => {});
      back = await waitState(["title"], 20000);
    }
    // Saved mods load in the background after the game is ready: wait until none is still loading.
    for (let i = 0; i < 60; i++) {
      const loading = await page.evaluate(() => window.modlab.list().filter((x) => x.status === "loading").length).catch(() => -1);
      if (loading === 0) break;
      await page.waitForTimeout(5000);
    }
    // Mods that didn't come back by themselves (lab/eighty 48131667394 shard 3: 18 of 53 loaded after
    // the reload): import the whole set again, as a player would; the library keeps one copy of each
    // and mods already running stay as they are.
    if (realDir && existsSync(realDir)) {
      const { readdirSync } = await import("node:fs");
      await page.evaluate(() => (window.__lmBatch = [])).catch(() => {});
      for (const f of readdirSync(realDir).filter((n) => n.endsWith(".jar")).sort())
        await page.evaluate(([name, b64]) => window.__lmBatch.push({ name, bytes: Uint8Array.from(atob(b64), (c) => c.charCodeAt(0)) }), [f, readFileSync(join(realDir, f)).toString("base64")]).catch(() => {});
      const err = await page.evaluate(async () => {
        try {
          await window.modlab.importFiles(window.__lmBatch);
          return null;
        } catch (e) {
          return String(e);
        } finally {
          window.__lmBatch = [];
        }
      }).catch((e) => String(e));
      if (err) console.log(`  re-import after the reload threw: ${err}`);
      await page.waitForTimeout(3000);
    }
    const running = await page.evaluate(() => window.modlab.runtime.list().filter((x) => x.status === "active").length).catch(() => -1);
    console.log(`  reloaded: ready=${again} state=${back} active mods=${running}`);
    await thumb("reloaded-after-crash");
  }

  const worldLineStart = crashedAt >= 0 ? lines.length : 0;
  const callsBefore = await page.evaluate(() => Object.fromEntries(window.modlab.runtime.list().map((m) => [m.id, m.calls]))).catch(() => ({}));
  const { st, trail } = await enterWorld(480000); // the integrated server boots in a worker; world generation is slow in CI
  check("a singleplayer world loads (clicked through the menus)", st === "world", trail.join(" > "));
  if (st === "world") {
    const t0 = lines.filter((l) => l.includes("[hello] client ticks")).length;
    await page.waitForTimeout(8000);
    await shot("in-world.png");
    const t1 = lines.filter((l) => l.includes("[hello] client ticks")).length;
    // Server mixins (TASKS-90 D2): the integrated server's worker loads the saved mods into its own module
    // and reports them; a mod's server-side parts count by that report (modlab.list() merges it).
    if (existsSync(join(webDir, "server-hooktable.json"))) {
      let n = 0;
      for (let i = 0; i < 36 && !(n > 0); i++) {
        n = await page.evaluate(() => (window.modlab.serverModCount ? window.modlab.serverModCount() : -1)).catch(() => -1);
        if (!(n > 0)) await page.waitForTimeout(5000);
      }
      check("the integrated server's worker loads the mods (server mixins)", n > 0, `server worker reported ${n} mod(s)`);
    }
    const mods = await page.evaluate(() =>
      (window.modlab.list ? window.modlab.list() : window.modlab.runtime.list()).map((m) => ({ id: m.id, status: m.status, verdict: m.verdict, strikes: m.strikes, calls: m.calls, hooks: m.hooks, reason: m.reason, partsOff: m.partsOff ?? [], errors: m.errors.slice(-4).map((e) => `${e.code} ${e.where}: ${e.message}`), log: m.log.slice(-8) })),
    );
    writeFileSync(join(outDir, "in-world.json"), JSON.stringify(mods, null, 2));
    for (const m of mods) console.log(`  in world: ${m.id} ${m.status} strikes=${m.strikes} calls=${m.calls} partsOff=${m.partsOff.length}${m.partsOff.length ? ` [${m.partsOff.slice(0, 4).join("; ")}]` : ""}${m.errors.length ? ` errors: ${m.errors.join(" | ")}` : ""}`);
    // The count the owner asked for: real mods running in the world, all of it vs with parts off.
    const real = mods.filter((m) => !["livemods_features", "hello"].includes(m.id) && !m.id.startsWith("livemods"));
    const full = real.filter((m) => m.status === "active" && m.strikes === 0 && !m.partsOff.length);
    const part = real.filter((m) => m.status === "active" && (m.strikes > 0 || m.partsOff.length));
    console.log(`  WORLD COUNT: ${full.length + part.length} real mods running in the world (${full.length} fully, ${part.length} with parts off or strikes) of ${real.length} loaded`);
    // In-world features: mods whose hooks only run in a world (AppleSkin's HUD) must have been called.
    const apple = mods.find((m) => m.id === "appleskin");
    if (apple && apple.status === "active") check("AppleSkin's hooks run in the world (HUD)", apple.calls > (callsBefore.appleskin ?? 0), `calls before the world ${callsBefore.appleskin ?? 0}, in the world ${apple.calls}`);
    const moved = mods.filter((m) => m.status === "active" && m.calls > (callsBefore[m.id] ?? 0)).map((m) => `${m.id} +${m.calls - (callsBefore[m.id] ?? 0)}`);
    // Tooltips in the world: the feature test mod asks the HUD for a diamond sword's tooltip
    // (features-mod.ts WorldMixin); tooltip mods' hooks must run and nothing may be struck for it.
    const fw = await page.evaluate(() => {
      const m = window.modlab.runtime.list().find((x) => x.id === "livemods_features");
      return m ? { want: (m.log.find((l) => l.startsWith("[features] world ")) ?? "").slice(17).split(",").filter(Boolean), done: m.log.filter((l) => l.startsWith("[features] ok ")).map((l) => l.slice(14)), strikes: m.strikes, errors: m.errors.slice(-3).map((e) => `${e.code} ${e.where}: ${e.message}`) } : null;
    }).catch(() => null);
    if (fw && fw.want.includes("world-tooltip")) {
      await shot("in-world-tooltip.png");
      check("a tooltip is asked for in the world (feature test mod) without strikes", fw.done.includes("world-tooltip") && fw.strikes === 0, JSON.stringify(fw));
      const tipMods = ["iceberg", "appleskin", "durabilitytooltip", "legendarytooltips", "enchdesc"];
      const tipMoved = mods.filter((m) => tipMods.includes(m.id) && m.status === "active").map((m) => `${m.id} ${m.calls - (callsBefore[m.id] ?? 0) > 0 ? `+${m.calls - (callsBefore[m.id] ?? 0)}` : "not called"} strikes=${m.strikes}`);
      console.log(`  tooltip mods in the world: ${tipMoved.join(", ") || "none active"}`);
      const ice = mods.find((m) => m.id === "iceberg");
      if (ice && ice.status === "active") check("Iceberg's tooltip hooks run in the world", ice.calls > (callsBefore.iceberg ?? 0), tipMoved.join(", "));
    }
    console.log(`  mods called in the world: ${moved.join(", ") || "none"}`);
    // Client commands (Fabric v2), in the world: the dispatcher is made on first use, and Fabric hands the
    // mods the world's CommandBuildContext (run 47869559074: made at the title screen it had none, and
    // Capes' Kotlin callback struck on the null; a player can only type commands in a world). The mods register into a dispatcher of their own; a typed command
    // whose first word is theirs runs here. (Out of a world, commands needing the player report an error.)
    const cmd = await page.evaluate(() => {
      const ui = window.modlab.ui;
      let names = "";
      try {
        names = ui.commandNames ? ui.commandNames() : "";
      } catch (e) {
        return { has: true, names: "", error: `commandNames threw ${e && e.message}`, mods: window.modlab.runtime.list().filter((m) => m.errors.length).map((m) => `${m.id}: ${m.errors.slice(-2).map((x) => x.message).join(" | ")}`).slice(0, 6) };
      }
      const list = names.split(",").filter(Boolean);
      const first = list.includes("livemods") ? "livemods" : list[0];
      let handled = null;
      try {
        handled = first && ui.runCommand ? ui.runCommand(first) : null;
      } catch (e) {
        handled = `threw ${e.message}`;
      }
      return { has: !!(ui.hasClientCommands && ui.hasClientCommands()), names, first, handled, unknown: ui.runCommand ? ui.runCommand("livemods_no_such_command") : null };
    });
    writeFileSync(join(outDir, "client-commands.json"), JSON.stringify(cmd, null, 2));
    console.log(`  client commands: ${JSON.stringify(cmd)}`);
    if (cmd.has) check(`client commands register and run (${cmd.names || "none"})`, !!cmd.names && cmd.handled === true && cmd.unknown === false, JSON.stringify(cmd));
    // Page errors from before a crash reload (the crashed session) don't count against the world.
    check("the game keeps running in the world with the mods loaded", t1 > t0 && !lines.some((l, i) => i >= worldLineStart && l.includes("pageerror")), `ticks logged ${t0} -> ${t1}; running: ${mods.filter((m) => m.status === "active").map((m) => m.id).join(", ")}`);
  }

  // Every mod's final state (mods that waited for a library load later), with its last errors.
  const finalMods = await page.evaluate(() => window.modlab.runtime.list().map((m) => ({ id: m.id, status: m.status, verdict: m.verdict, strikes: m.strikes, calls: m.calls, reason: m.reason, errors: m.errors.slice(-4).map((e) => `${e.code} ${e.where}: ${e.message}`) })));
  writeFileSync(join(outDir, "final-mods.json"), JSON.stringify(finalMods, null, 2));
  console.log(`  final: ${finalMods.filter((m) => m.status === "active").length} active of ${finalMods.length}`);

  // Our own test mods must never be struck; real mods' strikes are reported (they are disabled safely).
  const strikes = await page.evaluate(() => window.modlab.list().map((m) => `${m.id}:${m.status}:${m.strikes}:${m.calls}`));
  check("no strikes on our test mods", strikes.filter((s) => s.startsWith("livemods_")).every((s) => s.split(":")[2] === "0"), strikes.join(" "));

  // LM_REAL_ONLY (shards 2.. of the real mods, tools/real/shard-mods.mjs): the sandbox and weaving
  // experiments ran in shard 1; here only the real mods' world count matters.
  if (process.env.LM_REAL_ONLY !== "1") {
  // Sandbox phase 1 (docs/SANDBOX.md §2): the launcher on its own origin frames the game, waits for
  // "lm-ready", hands it hello.jar as a transferred ArrayBuffer, and reads back "lm-state". A fresh
  // browser context: the game origin's saved mods from the run above stay out of it. The main page is
  // closed first (two clients at once would compete for the runner).
  await page.close().catch(() => {});
  const lctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const lpage = await lctx.newPage();
  const llines = [];
  lpage.on("console", (m) => llines.push(`[${secs()}s] ${m.type()}: ${m.text()}`));
  lpage.on("pageerror", (e) => llines.push(`[${secs()}s] pageerror: ${e.message}`));
  writeFileSync(
    join(launcherDir, "launcher.html"),
    `<!doctype html><meta charset="utf-8"><title>Launcher harness (sandbox phase 1)</title>
<iframe id="g" allow="cross-origin-isolated; fullscreen; pointer-lock" sandbox="allow-scripts allow-same-origin allow-pointer-lock" style="width:1280px;height:720px;border:0"></iframe>
<script>
const GAME = new URL(location.href).searchParams.get("game");
const gameOrigin = new URL(GAME).origin;
const frame = document.getElementById("g");
window.__lm = { ready: false, sent: false, states: [], dropped: 0 };
addEventListener("message", async (e) => {
  if (e.origin !== gameOrigin || e.source !== frame.contentWindow) { __lm.dropped++; return; }
  const d = e.data;
  if (d && d.type === "lm-ready" && !__lm.sent) {
    __lm.ready = true;
    __lm.sent = true;
    const buf = await (await fetch("/jar/hello.jar")).arrayBuffer();
    frame.contentWindow.postMessage({ type: "lm-jars", jars: [{ name: "hello.jar", bytes: buf }] }, gameOrigin, [buf]);
  } else if (d && d.type === "lm-state") __lm.states.push(d);
});
frame.src = GAME;
</script>
`,
  );
  const gameUrl = url; // another port: another origin than the launcher's
  let lm = null;
  try {
    await lpage.goto(`${launcherOrigin}/launcher.html?game=${encodeURIComponent(gameUrl)}`, { waitUntil: "domcontentloaded" });
    const until = Date.now() + 300_000;
    while (Date.now() < until) {
      lm = await lpage.evaluate(() => window.__lm).catch(() => null);
      if (lm?.states.some((st) => st.mods.some((x) => x.id === "livemods_hello"))) break;
      await lpage.waitForTimeout(3000);
    }
  } catch (e) {
    llines.push(`[${secs()}s] (test) ${e}`);
  }
  const hello2 = lm?.states.flatMap((st) => st.mods).find((x) => x.id === "livemods_hello");
  check("sandbox phase 1: a jar handed over by the launcher's origin runs in the framed game (postMessage)", lm?.ready && hello2?.status === "active", JSON.stringify({ lm, tail: llines.slice(-12) }));
  writeFileSync(join(outDir, "launcher-harness.json"), JSON.stringify({ launcherOrigin, game: gameUrl, lm, console: llines.slice(-300) }, null, 2));
  await lctx.close().catch(() => {});

  // Load-time weaving on the real client (docs/HANDOFF.md §0.9; spikes/wasm-weave/weave-real.ts): the same
  // game with classes.wasm woven before the browser compiles it — Minecraft::tick calls the page with a hook
  // id no build ever had. An experiment: reported in weave-ingame.json and the log, never fails the run.
  const wovenWasm = process.env.LM_WOVEN_WASM;
  if (wovenWasm && existsSync(wovenWasm)) {
    // Served by a second plain HTTP server (run 47593024832: handing 134 MB to the page through
    // Playwright's route interception closed the page): classes.wasm is the woven copy, its compressed
    // variants answer 404 so the loader takes the plain file; every requested path is recorded.
    const wbytes = readFileSync(wovenWasm);
    const wreqs = [];
    const wserver = createServer((req, res) => {
      const path = decodeURIComponent(new URL(req.url, "http://x").pathname);
      wreqs.push(path);
      if (/\/classes\.wasm\.[a-z0-9.]+$/.test(path)) return res.writeHead(404).end();
      const p = resolve(root, "." + path);
      const file = path.endsWith("/classes.wasm") ? null : p.startsWith(root) && existsSync(p) && statSync(p).isDirectory() ? join(p, "index.html") : p;
      if (file !== null && (!file.startsWith(root) || !existsSync(file))) return res.writeHead(404).end();
      const body = file === null ? wbytes : readFileSync(file);
      res.writeHead(200, { "content-type": file === null ? "application/wasm" : (types[extname(file)] ?? "application/octet-stream"), "cross-origin-opener-policy": "same-origin", "cross-origin-embedder-policy": "require-corp", "cross-origin-resource-policy": "cross-origin" });
      res.end(body);
    }).listen(0);
    const wurl = `http://127.0.0.1:${wserver.address().port}/${htmlName}`;
    const wctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
    const wpage = await wctx.newPage();
    const wlines = [];
    wpage.on("console", (m) => wlines.push(`[${secs()}s] ${m.type()}: ${m.text()}`));
    wpage.on("pageerror", (e) => wlines.push(`[${secs()}s] pageerror: ${e.message}\n${String(e.stack ?? "").split("\n").slice(0, 25).join("\n")}`));
    let seen = null;
    try {
      await wpage.goto(wurl, { waitUntil: "domcontentloaded" });
      const until = Date.now() + 240_000;
      while (Date.now() < until) {
        seen = await wpage
          .evaluate(() => {
            const m = window.modlab;
            if (!m || typeof m.fireVoid !== "function") return { ready: false };
            if (!m.__woven) {
              const orig = m.fireVoid;
              m.__woven = { calls: 0, firstSelf: 0 };
              m.fireVoid = function (id, self, ...rest) {
                if (id === 90000) {
                  m.__woven.calls++;
                  m.__woven.firstSelf ||= self;
                  return 0;
                }
                return orig.call(this, id, self, ...rest);
              };
            }
            return { ready: true, ...m.__woven };
          })
          .catch((e) => ({ error: String(e) }));
        if (seen?.calls > 40) break;
        await wpage.waitForTimeout(3000);
      }
    } catch (e) {
      wlines.push(`[${secs()}s] (test) ${e}`);
    }
    console.log(`  load-time weaving on the real client: woven hook ${seen?.calls > 0 ? `ran ${seen.calls} times (Minecraft.tick)` : "did not run"} ${JSON.stringify(seen)}`);
    writeFileSync(join(outDir, "weave-ingame.json"), JSON.stringify({ seen, requests: [...new Set(wreqs)].slice(0, 80), console: wlines.slice(-200) }, null, 2));
    await wctx.close().catch(() => {});
    wserver.close();
  }
  }
  ok = checks.every((c) => c.ok);
} catch (e) {
  if (e instanceof WorldFirstDone) ok = checks.every((c) => c.ok);
  else {
    check("in-game test finished", false, e.stack ?? e);
    await thumb("error");
  }
} finally {
  writeFileSync(join(outDir, "ingame.json"), JSON.stringify({ ok, seconds: secs(), checks, thumbs }, null, 2));
  // Tick counters from our test mod would drown everything else: keep the rest in full (capped).
  const quiet = lines.filter((l) => !l.includes("client ticks:"));
  // The start (mods loading) and the end (where it stopped): a mod logging every frame fills the middle.
  const kept = quiet.length > 2000 ? [...quiet.slice(0, 600), `... ${quiet.length - 2000} lines left out ...`, ...quiet.slice(-1400)] : quiet;
  writeFileSync(join(outDir, "console.log"), kept.join("\n") + "\n");
  writeFileSync(join(outDir, "worker.log"), workerLines.slice(-1500).join("\n") + "\n");
  // What the candidate CSP would have refused (report-only), by kind: evidence for docs/SANDBOX.md.
  const csp = {};
  // Chromium logs report-only violations as "... violates the following Content Security Policy directive ...
  // The policy is report-only, so the violation has been logged" (run 47325799350), not "[Report Only]".
  const isReport = (l) => /Content Security Policy/.test(l) && /report-only|Report Only/i.test(l);
  for (const l of [...lines, ...workerLines]) {
    if (!isReport(l)) continue;
    const what = (/Refused to ([^']+?)(?: '| because|\.)/.exec(l)?.[1] ?? /(Evaluating a string as JavaScript|Loading [a-z ]+|Executing [a-z ]+)/i.exec(l)?.[1] ?? "other").trim();
    const dir = /directive[^"]*"([a-z-]+)/.exec(l)?.[1] ?? "?";
    const k = `${dir}: ${what}`;
    (csp[k] ??= { count: 0, first: l.slice(0, 300) }).count++;
  }
  const canarySeen = [...lines, ...workerLines].some((l) => isReport(l) && l.includes("csp-canary.invalid"));
  writeFileSync(join(outDir, "csp.json"), JSON.stringify({ policy: CSP, reportOnly: true, canarySeen, violations: csp }, null, 2));
  await browser.close();
  server.close();
  launcherServer.close();
}
console.log(`in-game test: ${ok ? "PASS" : "FAIL"} (${secs()}s)`);
process.exit(ok ? 0 : 1);
