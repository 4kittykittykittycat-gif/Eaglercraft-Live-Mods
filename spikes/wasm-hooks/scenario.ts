/**
 * End-to-end scenario: real compiled mod jars, dropped into a running game, no rebuild.
 * Runs unchanged against the JS toy game (unit tests) and the TeaVM Wasm-GC build (CI).
 */
import { ModRuntime, type ModInfo } from "../../src/runtime/runtime.ts";
import { HandleRefs, handleBridge, hookGlue } from "../../src/runtime/handles.ts";
import type { HookTable } from "../../src/runtime/hooktable.ts";
import type { GameApi } from "./game.ts";

export interface Check {
  name: string;
  ok: boolean;
  detail: string;
}

export interface ScenarioReport {
  game: string;
  ok: boolean;
  checks: Check[];
  mods: ModInfo[];
  timings: Record<string, number>;
  bench?: { calls: number; noHookNsPerCall: number; hookOffNsPerCall: number; hookOnNsPerCall: number; overheadOffPct: number };
}

const PROVIDED = new Map([
  ["fabricloader", "0.19.3"],
  ["java", "25"],
  ["fabric-api", "0.0.0-spike"],
]);

export async function runScenario(game: GameApi, table: HookTable, jars: Record<string, Uint8Array>, opts: { bench?: boolean } = {}): Promise<ScenarioReport> {
  const checks: Check[] = [];
  const timings: Record<string, number> = {};
  const check = (name: string, ok: boolean, detail = "") => checks.push({ name, ok, detail });
  const refs = new HandleRefs();
  const runtime = new ModRuntime({
    table,
    bridge: handleBridge(game.bridgeSpec, refs),
    minecraftVersion: "26.2",
    providedMods: PROVIDED,
    onHooksChanged: (active) => {
      for (const h of table.hooks) game.setHook(h.id, active.has(h.id));
    },
  });
  game.attach(hookGlue(runtime, table, refs, game.originals));

  let rendered = 0;
  const frames = (n: number) => {
    for (let i = 0; i < n; i++) {
      runtime.beginFrame();
      rendered = game.frame(i * 0.25);
      runtime.endFrame();
    }
    return rendered;
  };
  const add = async (name: string) => {
    const t0 = performance.now();
    const info = await runtime.addJar(jars[name], `${name}.jar`);
    timings[`load ${name}.jar ms`] = Math.round((performance.now() - t0) * 10) / 10;
    return info;
  };
  const byId = (id: string) => runtime.list().find((m) => m.id === id);

  // 1. Baseline: no mods, no hooks.
  const before = frames(3);
  const baseDraws = game.drainDraws();
  check("baseline renders without mods", before === 3 && baseDraws.filter((d) => d.startsWith("hud@")).length === 3, `rendered=${before} draws=${baseDraws.length}`);
  check("baseline fps is unmodified", game.getFps() === 1234, `fps=${game.getFps()}`);
  check("no hooks active without mods", runtime.activeHooks().size === 0, `${[...runtime.activeHooks()]}`);

  // 2. goodmod: @Inject HEAD/TAIL on Gui.render with an added field, @ModifyReturnValue on getFps, client entrypoint.
  const good = await add("good");
  check("goodmod verdict WORKS and active", good.verdict === "WORKS" && good.status === "active", `${good.verdict}/${good.status}: ${good.reason}`);
  check("goodmod bound to hooks 0,1,2", good.hooks.join(",") === "0,1,2", good.hooks.join(","));
  check("goodmod entrypoint ran (lambda + string concat + println)", good.log.some((l) => l.startsWith("hello ")), JSON.stringify(good.log));
  const t0 = performance.now();
  frames(100);
  timings["100 frames with goodmod ms"] = Math.round((performance.now() - t0) * 10) / 10;
  const goodDraws = game.drainDraws();
  check("goodmod draws a frame counter from its added field", goodDraws.at(-1) === "frames 100@2,2#ffffff", `last=${goodDraws.at(-1)}`);
  check("goodmod caps fps through @ModifyReturnValue", game.getFps() === 999, `fps=${game.getFps()}`);

  // 3. hudmod: accessor + invoker, static game call, enum, capturing lambda, re-entrant getFps (through goodmod).
  const hud = await add("hud");
  check("hudmod verdict WORKS and active", hud.verdict === "WORKS" && hud.status === "active", `${hud.verdict}/${hud.status}: ${hud.reason}`);
  const ticks0 = game.ticks();
  frames(10);
  const hudDraws = game.drainDraws().filter((d) => d.includes("shown="));
  check("hudmod reads a game field via @Accessor and re-enters the game", hudDraws.at(-1) === "slow:1234 shown=999 #10@4,20#ff0000", `last=${hudDraws.at(-1)}`);
  check("hudmod calls a private game method via @Invoker", game.ticks() === ticks0 + 1, `ticks ${ticks0} -> ${game.ticks()}`);

  // 3b. duckmod: the mixin makes Gui implement a mod interface; instanceof + interface (default) methods on a game object.
  const duck = await add("duck");
  check("duckmod (added interface) verdict WORKS and active", duck.verdict === "WORKS" && duck.status === "active", `${duck.verdict}/${duck.status}: ${duck.reason}`);
  frames(3);
  const duckDraws = game.drainDraws().filter((d) => d.startsWith("duck "));
  check("duckmod calls its interface on the game's Gui", duckDraws.at(-1) === "duck 3@0,40#ffff00", `last=${duckDraws.at(-1)}`);

  // 4. cancelmod: cancellable @Inject HEAD skips every other frame; the player can turn it off.
  const cancel = await add("cancel");
  check("cancelmod active", cancel.status === "active", `${cancel.verdict}/${cancel.status}: ${cancel.reason}`);
  const r0 = rendered;
  frames(10);
  check("cancelmod cancels Gui.render on half of the frames", rendered - r0 === 5, `rendered +${rendered - r0}`);
  runtime.setEnabled("cancelmod", false);
  const r1 = rendered;
  frames(4);
  check("disabling cancelmod restores every frame (live, no rebuild)", rendered - r1 === 4, `rendered +${rendered - r1}`);
  game.drainDraws();

  // 5. Hostile handlers: each is struck three times and disabled; the game keeps running.
  for (const n of ["loop", "throwing", "flood", "escape"]) await add(n);
  const r2 = rendered;
  const t1 = performance.now();
  frames(6);
  timings["6 frames while 4 hostile mods get disabled ms"] = Math.round(performance.now() - t1);
  check("game keeps rendering while hostile mods fail", rendered - r2 === 6, `rendered +${rendered - r2}`);
  const expectCode: Record<string, string> = { loopmod: "BUDGET", throwmod: "UNCAUGHT", floodmod: "ALLOC", escapemod: "SECURITY" };
  for (const [id, code] of Object.entries(expectCode)) {
    const m = byId(id);
    check(`${id} disabled after 3 strikes with ${code}`, m?.status === "disabled" && m.strikes === 3 && m.errors.every((e) => e.code === code), m ? `${m.status} strikes=${m.strikes} codes=${m.errors.map((e) => e.code).join(",")}` : "missing");
  }
  check("well-behaved mods survive", byId("goodmod")?.status === "active" && byId("hudmod")?.status === "active", "");
  const afterDraws = game.drainDraws();
  check("goodmod still drawing after hostile mods", afterDraws.some((d) => d.startsWith("frames ")), `${afterDraws.length} draws`);

  // 6. Jars the live engine can't run are rejected before any code runs.
  const adv = await add("advanced");
  check("advanced mod (redirect/overwrite/access widener) rejected as NEEDS_CATALOG_BUILD", adv.status === "rejected" && adv.verdict === "NEEDS_CATALOG_BUILD", adv.reason);
  const evil = await add("evil");
  // Partial loading: native code still never loads; the mod sees UnsatisfiedLinkError as on a JVM without
  // its library (its setup stops there: exec, the socket and the thread after it never run).
  const evilNow = runtime.list().find((m) => m.id === evil.id)!;
  check(
    "native/exec mod: its native load fails as UnsatisfiedLinkError, nothing after it runs",
    evil.verdict !== "WORKS" && evilNow.errors.some((e) => /UnsatisfiedLinkError/.test(e.message)) && !evilNow.errors.some((e) => /exec|Socket|Thread/.test(e.message)),
    `${evil.status} ${evil.verdict}: ${evilNow.errors.map((e) => e.message).join(" | ") || evil.reason}`,
  );

  // 7. Every other mixin kind, through call-site / constant / argument / whole-method hooks on Gui.renderTitle.
  const titleDraws = (x: number) => {
    game.drainDraws();
    game.title(x);
    return game.drainDraws().join(" | ");
  };
  check("title baseline (no mods on it)", titleDraws(5) === "Minecraft 26.2@5,2#aaaaaa" && game.version() === "26.2", `${titleDraws(5)} / ${game.version()}`);
  const kindMods: Record<string, string> = {
    constant: "constmod",
    expr: "exprmod",
    arg: "argmod",
    redirect: "redirmod",
    wrap: "wrapmod",
    args: "argsmod",
    condition: "condmod",
    invoke: "invokemod",
    method: "methodmod",
    overwrite: "overmod",
    badwrap: "badwrapmod",
  };
  for (const jar of Object.keys(kindMods)) {
    const info = await add(jar);
    check(`${info.id} verdict and binding`, info.status === "active" && (info.verdict === "WORKS" || info.verdict === "WORKS_WITH_LIMITS"), `${info.verdict}/${info.status}: ${info.reason}`);
  }
  const second = await add("redirect2");
  check("a second @Redirect on the same call is rejected as a conflict", second.status === "rejected" && /conflicts with redirmod/.test(second.reason), second.reason);
  const only = (...ids: string[]) => {
    for (const id of Object.values(kindMods)) runtime.setEnabled(id, ids.includes(id));
  };
  const expect = (name: string, got: string, want: string) => check(name, got === want, `got "${got}" want "${want}"`);
  only("constmod");
  expect("@ModifyConstant changes a constant", titleDraws(5), "Minecraft 26.2@5,2#ffaa00");
  only("exprmod");
  expect("@ModifyExpressionValue changes a call's result", titleDraws(5), "Minecraft 26.2-live@5,2#aaaaaa");
  only("argmod");
  expect("@ModifyVariable (HEAD arg) and @ModifyArg change arguments", titleDraws(5), "Minecraft 26.2@15,2#55ff55");
  only("redirmod");
  expect("@Redirect replaces a call (and captures enclosing args)", titleDraws(5), "Minecraft R5@5,2#aaaaaa");
  only("wrapmod");
  expect("@WrapOperation calls the original twice with new args", titleDraws(5), "Minecraft 26.2@6,3#000000 | Minecraft 26.2!@5,2#aaaaaa");
  only("argsmod");
  expect("@ModifyArgs edits several arguments", titleDraws(5), "args:Minecraft 26.2/4@5,7#aaaaaa");
  only("condmod");
  expect("@WrapWithCondition lets the call through", titleDraws(5), "Minecraft 26.2@5,2#aaaaaa");
  expect("@WrapWithCondition skips the call", titleDraws(150), "");
  only("invokemod");
  expect("@Inject before/after a call", titleDraws(5), "Minecraft 26.2@5,2#aaaaaa | after@5,12#ffffff");
  expect("cancellable @Inject at a call returns from the method", titleDraws(7), "");
  only("methodmod");
  expect("@WrapMethod wraps a whole method", game.version(), "[26.2]");
  expect("@WrapMethod applies to calls from game code", titleDraws(5), "Minecraft [26.2]@5,2#aaaaaa");
  only("overmod");
  expect("@Overwrite replaces a method", game.version(), "26.2-ow");
  only("methodmod", "overmod");
  expect("@WrapMethod wraps an @Overwrite", game.version(), "[26.2-ow]");
  only("badwrapmod");
  const fallback = [titleDraws(5), titleDraws(5), titleDraws(5)];
  const bad = byId("badwrapmod");
  check("a crashing @WrapOperation fails open to the vanilla call, then is disabled", fallback.every((d) => d === "Minecraft 26.2@5,2#aaaaaa") && bad?.status === "disabled" && bad.strikes === 3, `${fallback.join(" / ")} | ${bad?.status} strikes=${bad?.strikes}`);
  only("argmod", "redirmod", "exprmod", "wrapmod", "constmod");
  expect("five mods compose on one method (arg -> redirect -> expression -> constant -> modifyArg -> wrap)", titleDraws(5), "Minecraft R15-live@16,3#000000 | Minecraft R15-live!@15,2#55ff55");
  only();
  expect("all off: vanilla again", titleDraws(5) + " / " + game.version(), "Minecraft 26.2@5,2#aaaaaa / 26.2");

  // 8. Hook cost.
  let bench: ScenarioReport["bench"];
  if (opts.bench && game.bench) {
    const n = 2_000_000;
    game.setHook(3, false);
    game.bench(0, n);
    game.bench(1, n); // warm up
    const time = (mode: number) => {
      let best = Infinity;
      for (let k = 0; k < 5; k++) {
        const s = performance.now();
        game.bench!(mode, n);
        best = Math.min(best, performance.now() - s);
      }
      return (best * 1e6) / n;
    };
    const noHook = time(0);
    const off = time(1);
    game.setHook(3, true);
    const onN = 20_000;
    const s = performance.now();
    game.bench(1, onN);
    const on = ((performance.now() - s) * 1e6) / onN;
    game.setHook(3, runtime.activeHooks().has(3));
    bench = { calls: n, noHookNsPerCall: round(noHook), hookOffNsPerCall: round(off), hookOnNsPerCall: round(on), overheadOffPct: round(((off - noHook) / noHook) * 100) };
  }

  return { game: game.name, ok: checks.every((c) => c.ok), checks, mods: runtime.list(), timings, bench };
}

const round = (x: number) => Math.round(x * 100) / 100;
