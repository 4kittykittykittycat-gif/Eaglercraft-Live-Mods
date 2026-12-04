import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { JsToyGame } from "../spikes/wasm-hooks/game.ts";
import { runScenario } from "../spikes/wasm-hooks/scenario.ts";
import { ModRuntime } from "../src/runtime/runtime.ts";
import { HandleRefs, handleBridge, hookGlue } from "../src/runtime/handles.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { scanBytes } from "../src/scan.ts";
import { baseIndexOf } from "../src/runtime/hooktable.ts";
import { ENV, fixture } from "./helpers.ts";

const table = JSON.parse(readFileSync(fileURLToPath(new URL("../spikes/wasm-hooks/hooktable.json", import.meta.url)), "utf8")) as HookTable;
const names = ["good", "hud", "duck", "constant", "expr", "arg", "redirect", "wrap", "args", "condition", "invoke", "method", "overwrite", "badwrap", "redirect2", "cancel", "loop", "throwing", "flood", "escape", "advanced", "evil"];
const jars = Object.fromEntries(names.map((n) => [n, fixture(n)]));

test("end-to-end scenario on the JS toy game: real jars, live, no rebuild", async () => {
  const report = await runScenario(new JsToyGame(), table, jars, { bench: true });
  const failed = report.checks.filter((c) => !c.ok);
  assert.equal(failed.length, 0, failed.map((c) => `${c.name}: ${c.detail}`).join("\n"));
  assert.ok(report.checks.length >= 20);
  assert.ok(report.bench && report.bench.hookOffNsPerCall > 0);
});

function setup(opts: Partial<ConstructorParameters<typeof ModRuntime>[0]> = {}) {
  const game = new JsToyGame();
  const refs = new HandleRefs();
  const runtime = new ModRuntime({
    table,
    bridge: handleBridge(game.bridgeSpec, refs),
    minecraftVersion: "26.2",
    providedMods: ENV.providedMods,
    onHooksChanged: (a) => table.hooks.forEach((h) => game.setHook(h.id, a.has(h.id))),
    ...opts,
  });
  game.attach(hookGlue(runtime, table, refs, game.originals));
  return { game, runtime };
}

test("safe mode loads mods without starting them; enabling starts them", async () => {
  const { game, runtime } = setup({ safeMode: true });
  const info = await runtime.addJar(fixture("good"), "good.jar");
  assert.equal(info.status, "disabled");
  assert.equal(runtime.activeHooks().size, 0);
  game.frame(0);
  assert.ok(!game.drainDraws().some((d) => d.startsWith("frames")));
  runtime.setEnabled("goodmod", true);
  assert.deepEqual([...runtime.activeHooks()].sort(), [0, 1, 2]);
  game.frame(0);
  assert.ok(game.drainDraws().some((d) => d.startsWith("frames")));
});

test("frame-budget watchdog strikes a mod that is slow on many frames in a row", async () => {
  let clock = 0;
  const { game, runtime } = setup({ now: () => (clock += 0.6), frameBudgetMs: 1, slowFramesToStrike: 5 });
  await runtime.addJar(fixture("good"), "good.jar"); // two handlers per frame -> ~1.2 "ms" per frame on this fake clock
  for (let i = 0; i < 15; i++) {
    runtime.beginFrame();
    game.frame(0);
    runtime.endFrame();
  }
  const m = runtime.list().find((x) => x.id === "goodmod")!;
  assert.equal(m.status, "disabled");
  assert.ok(m.errors.every((e) => e.code === "BUDGET"));
});

test("duplicate mod ids are rejected", async () => {
  const { runtime } = setup();
  await runtime.addJar(fixture("good"), "good.jar");
  const again = await runtime.addJar(fixture("good"), "good-copy.jar");
  assert.equal(again.status, "rejected");
  assert.match(again.reason, /already loaded/);
});

test("scanner and binder agree: a missing hook is NO_HOOK at scan time", async () => {
  const noTail: HookTable = { ...table, hooks: table.hooks.filter((h) => h.at !== "TAIL") };
  const r = await scanBytes(fixture("good"), "good.jar", { ...ENV, base: baseIndexOf(noTail), hooks: noTail.hooks });
  assert.equal(r.verdict, "NEEDS_CATALOG_BUILD");
  assert.ok(r.findings.some((f) => f.rule === "NO_HOOK"));
  assert.ok(r.missingSymbols.some((s) => s.startsWith("hook:net/minecraft/client/gui/Gui.render")));
  const { runtime } = setup({ table: noTail });
  const info = await runtime.addJar(fixture("good"), "good.jar");
  assert.equal(info.status, "rejected");
});

test("log rate limit: a mod repeating a line every frame is held back and summed up (HANDOFF §8.5)", async () => {
  let clock = 0;
  const events: string[] = [];
  const { runtime } = setup({ now: () => clock, onEvent: (e) => e.type === "log" && events.push(e.detail) });
  await runtime.addJar(fixture("good"), "good.jar");
  const internals = runtime as unknown as { mods: object[]; log(m: object, t: string): void };
  const mod = internals.mods[0];
  events.length = 0;
  for (let i = 0; i < 1466; i++) internals.log(mod, "Failed to load service IPlatformHelper");
  internals.log(mod, "a different line");
  assert.equal(events.filter((e) => e.startsWith("Failed to load service")).length, 20);
  assert.match(events[19], /repeated 20 times/);
  assert.ok(events.includes("a different line"));
  clock += 10_001;
  internals.log(mod, "Failed to load service IPlatformHelper");
  assert.match(events.at(-2)!, /^\(1446 more log line\(s\) held back/);
  assert.equal(events.at(-1), "Failed to load service IPlatformHelper");
});
