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

test("frame budget: the game's own work inside a mod's wrapper isn't the mod's time (run 49198757832: Entity Culling, Zoomify...)", async () => {
  let clock = 0;
  const { game, runtime } = setup({ now: () => clock, frameBudgetMs: 1, slowFramesToStrike: 3 });
  await runtime.addJar(fixture("method"), "method.jar"); // @WrapMethod around Minecraft.getLaunchedVersion
  const originals = game.originals as Record<number, (...a: unknown[]) => unknown>;
  const body = originals[8];
  originals[8] = (...a) => ((clock += 5), body(...a)); // the game's own body: 5 ms
  for (let i = 0; i < 6; i++) {
    runtime.beginFrame();
    assert.equal(game.version(), "[26.2]");
    runtime.endFrame();
  }
  const m = runtime.list().find((x) => x.id === "methodmod")!;
  assert.equal(m.status, "active", m.errors.map((e) => e.message).join("; "));
  assert.deepEqual(m.errors, []);
});

test("a second jar with a mod id already loaded is that mod (one copy runs, as on Fabric), not an error", async () => {
  const { runtime } = setup();
  const first = await runtime.addJar(fixture("good"), "good.jar");
  const again = await runtime.addJar(fixture("good"), "good-copy.jar");
  assert.equal(again.status, first.status);
  assert.equal(again.id, first.id);
  assert.equal(runtime.list().filter((m) => m.id === first.id).length, 1, "loaded once");
});

test("scanner and binder agree: a missing hook is NO_HOOK at scan time (strict loading refuses the mod)", async () => {
  const noTail: HookTable = { ...table, hooks: table.hooks.filter((h) => h.at !== "TAIL") };
  const r = await scanBytes(fixture("good"), "good.jar", { ...ENV, base: baseIndexOf(noTail), hooks: noTail.hooks });
  assert.equal(r.verdict, "NEEDS_CATALOG_BUILD");
  assert.ok(r.findings.some((f) => f.rule === "NO_HOOK"));
  assert.ok(r.missingSymbols.some((s) => s.startsWith("hook:net/minecraft/client/gui/Gui.render")));
  const { runtime } = setup({ table: noTail, partial: false });
  const info = await runtime.addJar(fixture("good"), "good.jar");
  assert.equal(info.status, "rejected");
});

test("partial loading: a change with no hook stays off and the rest of the mod runs", async () => {
  const noTail: HookTable = { ...table, hooks: table.hooks.filter((h) => h.at !== "TAIL") };
  const r = await scanBytes(fixture("good"), "good.jar", { ...ENV, base: baseIndexOf(noTail), hooks: noTail.hooks, partial: true });
  const f = r.findings.find((x) => x.rule === "NO_HOOK")!;
  assert.equal(f.severity, "limit");
  assert.match(f.message, /that part stays off/);
  assert.ok(r.missingSymbols.some((s) => s.startsWith("hook:net/minecraft/client/gui/Gui.render")), "still listed for the next build");
  const { runtime } = setup({ table: noTail });
  const info = await runtime.addJar(fixture("good"), "good.jar");
  if (info.status === "rejected") assert.match(info.reason, /none of its changes can hook/);
  else {
    assert.equal(info.status, "active");
    assert.ok(info.partsOff?.some((p) => p.startsWith("Gui.render")), String(info.partsOff));
  }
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

test("partial loading: a handler reaching a game member the build lacks goes off by itself, no strike", async () => {
  const game = new JsToyGame();
  const refs = new HandleRefs();
  const spec = { ...game.bridgeSpec, methods: Object.fromEntries(Object.entries(game.bridgeSpec.methods).filter(([k]) => !k.includes("drawString"))) };
  const runtime = new ModRuntime({
    table,
    bridge: handleBridge(spec, refs),
    minecraftVersion: "26.2",
    providedMods: ENV.providedMods,
    onHooksChanged: (a) => table.hooks.forEach((h) => game.setHook(h.id, a.has(h.id))),
  });
  game.attach(hookGlue(runtime, table, refs, game.originals));
  await runtime.addJar(fixture("good"), "good.jar");
  for (let i = 0; i < 5; i++) {
    runtime.beginFrame?.();
    game.frame(0);
    runtime.endFrame();
  }
  const m = runtime.list().find((x) => x.id === "goodmod")!;
  assert.equal(m.status, "active");
  assert.equal(m.strikes, 0);
  assert.ok(m.partsOff?.some((p) => p.includes("onRenderTail")), String(m.partsOff));
  assert.equal(m.partsOff?.filter((p) => p.includes("onRenderTail")).length, 1, "recorded once");
});

test("a change into a method this game version doesn't have: skipped like Fabric when optional, not a part off", async () => {
  const noTail: HookTable = { ...table, hooks: table.hooks.filter((h) => h.at !== "TAIL") };
  const gone = { ...noTail, absent: ["net/minecraft/client/gui/Gui.render"] };
  // good-optional.jar: good.jar with its config's injectors.defaultRequire 0 (Mixin's own default).
  const optional = await setup({ table: gone }).runtime.addJar(fixture("good-optional"), "good-optional.jar");
  assert.equal(optional.status, "active");
  assert.ok(!optional.partsOff?.some((p) => p.startsWith("Gui.render")), String(optional.partsOff));
  // good.jar requires its injections (defaultRequire 1): Fabric would refuse it, so it is a part off.
  const required = await setup({ table: gone }).runtime.addJar(fixture("good"), "good.jar");
  assert.ok(required.partsOff?.some((p) => p.includes("required, not in this game version")), String(required.partsOff));
  // A method of this version that the build didn't hook is still a plain part off.
  const unhooked = await setup({ table: noTail }).runtime.addJar(fixture("good-optional"), "good-optional.jar");
  if (unhooked.status === "active") assert.ok(unhooked.partsOff?.some((p) => p.includes("no hook in this build")), String(unhooked.partsOff));
});

test("a call that suspends: a handler that would run it from the page stays off, before/after changes still run", async () => {
  const invokes = table.hooks.filter((h) => h.at === "INVOKE" && h.target).map((h) => h.target!);
  const { runtime } = setup({ table: { ...table, suspends: invokes } });
  const wrap = await runtime.addJar(fixture("wrap"), "wrap.jar");
  assert.ok(wrap.partsOff?.some((p) => p.includes("can pause the game")), String(wrap.partsOff));
  const plain = await setup().runtime.addJar(fixture("wrap"), "wrap.jar");
  assert.ok(!plain.partsOff?.some((p) => p.includes("can pause the game")), String(plain.partsOff));
});
