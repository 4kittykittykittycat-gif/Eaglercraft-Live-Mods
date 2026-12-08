# Plan: 90% of mods fully working in a world, live-loaded, in 7 days

Written 2026-12-08 (day 0). Days 1-7 = Dec 9-15. Goal: **156 of the 173 mods** the in-game test sees
are active in a world with 0 strikes and 0 parts off (`world-count.txt` "fully"), loaded live (no
rebuild per mod set), with every mixin changing the real game, and world generation mods working.
Baseline: 35 fully (union of lanes, runs 48017414837 / 48068642023 / 48131667394).

## 1. The architecture change: live weaving of game methods

Today a live mod can only reach the game where the build left a hook. That cap is why 68 partly
working mods stop at "parts off". The change: when a mod loads, take the real bytecode of each game
method its mixins target, apply the mixins to that bytecode in the browser (as Fabric does at
startup), compile the result to JS, and redirect the game's compiled method to it. Every injector
kind, `@Local`, `@Share`, slices and ordinals then behave as on desktop, with no hook budget.

Pieces:
1. **Game bytecode in the client**: a build step writes the client's game classes (official 26.2,
   remapped as the build uses them) as one compressed bundle, served with the client and stored in
   IndexedDB; classes are read lazily. Never committed (same rule as today).
2. **Bytecode mixin weaver**: our mixin reader (`src/mixin.ts`) + a weaver that applies each
   injector to a method's bytecode (CallbackInfo, locals, `@At` resolution incl. slices/ordinals,
   MixinExtras: WrapOperation, ModifyExpressionValue, ModifyReturnValue, WrapWithCondition, WrapMethod,
   `@Local`/`@Share`/`@Cancellable`, `@Expression`). Start from Inspo's Tier-1 mod-to-mod weaver
   (`buildBytecodeWeaveSpec`, `addMethodWeave`).
3. **Fast execution**: port Inspo's bytecode -> JS basic-block compiler
   (`minecraft-web-jvm-translator.js`, Apache-2.0, attributed) behind our `Interp` interface;
   interpreted fallback. Woven game methods and hot mod code run compiled.
4. **Redirect slots**: post-link (tools/real/weave-hooks.ts), every game function gets a cheap
   prologue `if (W.redir[f]) return W.call(f, args)`; the page sets the flag when a woven copy exists.
   Methods TeaVM inlined: the weaver finds the callers that hold the inlined copy (official bytecode
   call graph vs Wasm) and redirects those callers too; what can't be found is reported.
   **Fallback decided on day 2**: a build with inlining off for game methods that mods target.
5. **Full game access from woven code**: every game function and field exported post-link
   (`lmw_*` for all, not only the members mods ask for), so woven code and mods reach anything.
6. **Async**: woven methods that call a suspending game method run on the game's fiber, never under
   a page frame (today's renderFrame lesson); where that can't be arranged, JS Promise Integration.

## 2. The other levers

- **Security (scoped, owner-approved)**: allow reflection on mod and normal game classes, `Proxy` for
  interfaces, `System.getenv` = empty environment, threads/executors as cooperative tasks on the tick.
  Keep blocked: account/session/auth classes, tokens, page storage (Inspo's `AUTH_PROTECTED` list).
  Unlocks Puzzles Lib (+7 dependents), Architectury events, EntityCulling, mezz_config, malilib,
  resourcefullib, particle_core, advancementplaques.
- **Worldgen**: (a) mod datapacks: every jar's `data/` (biomes, structures, noise settings, tags)
  attached to the world at creation (Inspo `WorldModProfile`): Terralith, Tectonic, structure mods
  work with no mod code; (b) server-side mods in the integrated-server worker: the same runtime and
  weaver run there, mods load before the server starts (before registries freeze), so server mixins
  (TerraBlender, Biomes O' Plenty, Lithium, worldgen hooks) apply.
- **Registries**: client registries thawed while mods register (redirect of `freeze` / field access
  through step 5), refrozen after; server side registers before freeze. Items, blocks, particles,
  sounds, entity types from mods exist in the game.
- **Classes defined at runtime** (`Lookup.defineClass`, `defineHiddenClass`): the translator loads
  them as mod classes (7 mods).
- **Rendering mods**: Sodium/Iris are not run as jars. Sodium is a built-in provided mod with its
  config API stubbed (6 dependents load); shader packs come from a port of Inspo's native Iris/OptiFine
  pack support (WebGL2 path first). Sodium/Iris themselves count as "provided" in the score.
- **Java library coverage**: import Inspo's stand-ins (stdlib, Guava, Gson, fastutil, Brigadier,
  Fabric API) where ours are missing, each behind a JVM-comparison test.

## 3. Lanes (run in parallel; I coordinate, review, merge to ui-dev, run the labs)

| Lane | Owner | Branch / lab | Scope |
|---|---|---|---|
| A. Live weaving core | agent A + me | `lab/live` (full builds) | bytecode bundle, redirect slots, export-all, inlining report/fallback |
| B. Weaver + translator | agent B | ui-dev (local tests) | bytecode mixin weaver, translator port, runtime-defined classes |
| C. Security + libraries | agent C | ui-dev + `lab/eighty` (cache-hit reruns) | scoped sandbox, Proxy/reflection/env/threads, Puzzles Lib/Balm/Architectury/Xaero/FancyMenu cascades, Sodium stub |
| D. World + server | agent D | `lab/world` | datapacks, server-side runtime in the worker, registry thaw |
| E. Measurement + burn-down | agent E + me | all results | `target80.py` -> all 173, daily blocker table per mod, harness, per-mod fixes |

Every change lands with a test (`node --experimental-transform-types --test test/*.test.ts`), CI
green, and a lab run that shows the count; nothing reaches `modlab-v0.1` without beating main.

## 4. Day by day

| Day | Lanes A-E | Gate at day's end | Target fully |
|---|---|---|---|
| **1** | A: bundle step + redirect-slot prototype on one method, size/perf measured. B: weaver for HEAD/RETURN/TAIL/Redirect + translator wired for mod code. C: security change + tests, Sodium stub; rerun lab/eighty with today's ui-dev (@Share, particles, reload re-import, world+screen). D: datapacks attached at world creation. E: 10-shard main baseline, all-mods scoreboard | redirect slot works on 1 game method in a lab run; datapack world loads | **50** |
| **2** | A: redirect slots for all game functions, inlined-copy report. B: rest of the injectors + MixinExtras + `@Local`/`@Share`. C: library cascades. D: server runtime boots in the worker with 1 server mixin. E: burn-down of runtime errors | **inlining decision** (callers vs no-inline build); first full `lab/live` build | **65** |
| **3** | A: export-all members/fields. B+A: end-to-end live weave of real mods in a world (10 mods). C: Inspo stand-ins for top JDK gaps. D: registry thaw client + server. E: per-mod triage | live-woven mods fully working in a world | **85** |
| **4** | A+B: live weave on for all mods (hooks become the fast path only). D: server-side mods (TerraBlender, BOP, Lithium) in worlds. C: runtime-defined classes. E: burn-down | all shards in a world, no shared trap | **110** |
| **5** | A: async/fiber cases. D: worldgen mods generating terrain. C+E: cascades and mod errors | Terralith/Tectonic/BOP terrain visible in a world | **130** |
| **6** | All: burn-down by per-mod blocker table, 3 lab runs | no regression in T0 | **145** |
| **7** | Freeze, full regression (3 runs), promote to `modlab-v0.1`, report | main shows the number | **156** |

## 5. Risks and the calls I'll make fast

1. **Inlined game methods** (day 2): if callers can't be found reliably, switch to a no-inline build
   for mod-targeted classes and measure the FPS cost the same day.
2. **Bundle size / load time**: compressed lazily-read bundle; only classes a mod targets are parsed.
3. **Speed of woven hot methods** (render, tick): translator output, then profile; the compiled hook
   path stays for the hottest sites.
4. **Server worker memory**: one runtime per side; mods marked client-only stay out of the worker.
5. **Cascades**: every fix can expose the next blocker; daily scoreboard catches T0 regressions.
6. **CI throughput**: full builds ~5 h, cache-hit runs ~2 h; three labs in parallel each day.

## 6. Decisions needed from the owner before day 1

- Security scope in §2 (what is allowed, what stays blocked).
- Shipping the game's class bytecode inside the client bundle (same game code the client already
  contains, in another form; still never committed).
- Sodium/Iris counted as provided (native shaders) rather than run as jars.
- Parallel agents working in their own worktrees on the lanes above.
