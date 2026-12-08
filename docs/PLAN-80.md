# Plan: 80 fully working mods from one build

Written 2026-12-08 from runs 48017414837 (main), 48050685376 and 48068642023 (lab/weave). Read with
`docs/HANDOFF.md` (owner rules) and `docs/HANDOFF-weaving.md`.

## 1. What "80 working" means

A mod counts when it is **active in a world with 0 strikes and 0 parts off** (the "fully" list of
`world-count.txt`), and all 80 come from **one client build**: one `classes.wasm`, tested in that run's
shards. The list is `tools/real/target-80.txt`; the score is

    python3 -I tools/real/target80.py origin/real-results origin/real-results-lab-weave

Stretch goal (§6, M5): the same 80 loaded **together in one game session**, not only across shards.

## 2. Where we are

**35 / 80.** Main and the weave lab each reach 34 fully (115-117 in a world); their union is 35.
The 45 targets still missing need, in total (6 blockers listed per mod at most):

| Blocker | Count | Where it gets fixed |
|---|---|---|
| hook missing in the build | 68 lines, **~61 distinct hooks** | build (compiled) or weaving |
| game member or field not exposed | 14 | build (bridge, `classes.fields.json`) |
| injection point the mixin reader can't place (`@Local`, `@ModifyArgs`, sugar) | 14 | runtime (mixin reader) |
| mod exception (usually a cascade from an earlier gap) | 9 | runtime, per mod |
| mod class extends a game class not in the peer list | 6 | build (peer list) |
| JDK method or field missing | 3 | runtime |

~61 hooks is small: the lab already weaves 920, and 12 mods in `core-mods.txt` are far from working
(betterf3 11 blockers, chat_heads 12, cherishedworlds 12, cwb 12, entity_texture_features 15,
sound_physics_remastered 17, make_bubbles_pop 11, nuit 9, bookshelf 9, drippyloadingscreen 8,
nochatreports 7; attributefix, enchdesc, immediatelyfast are stopped). Their compiled-hook budget goes
to the targets. 16 core-list mods never show up in any result (dynamic_fps, firstperson,
languagereload, midnightlib, mousetweaks, notenoughcrashes, packetfixer, paginatedadvancements,
pingwheel, puzzle, resourcefulconfig, shatterlib, smoothscroll, spark, yeetusexperimentus, yosbr):
check whether they are still in `mods.txt` and whether their hooks still cost link memory.

## 3. The 80 (split 1: the mods)

| Tier | Mods | What's left |
|---|---|---|
| **T0** (35) | already fully working | keep them working (regression check every run) |
| **T1** (17) | bhmenu, biomesoplenty, boatiview, cristellib, fallingtree, fastipping, main_menu_credits, notenoughanimations, scalablelux: **1 hook each**; mcwwindows (member `FabricCreativeModeTab.builder`), waveycapes (member `LivingEntity.updateSimulation`), moreculling + replaymod (peers: fastutil `Object2BooleanOpenHashMap`, `ReentrantBlockableEventLoop`), mezz_config (security: `ScheduledThreadPoolExecutor`, owner decision), invmove, terralith, villagernames (one mod error each) | 9 hooks, 2 members, 2 peers, 3 mod errors, 1 decision |
| **T2** (11) | betterstats, craftpresence, dynamiccrosshair, euphoria_patcher, explorerscompass, highlighter, naturescompass, shogi, skinlayers3d, skyboxify, xaeroworldmap | mostly 1 hook + 1 member; members `Item$Properties.stacksTo` (2 mods), `Validate.notNull` (2), `Object2IntMap.clear`, fields `RenderType.name`, `EntityModel.slim`, `Identifier.STREAM_CODEC` |
| **T3** (8) | bettergrass, chatanimation, clumps, fastquit, optigui, particlerain, ukulib, yet_another_config_lib_v3 | 3 hooks each, or hooks + `@Local` injection points |
| **T4** (9) | crash_assistant, resourcify, waystones, creativecore, enhancedvisuals, fallingleaves, glitchcore, modmenu, impact-frames | 5-7 blockers; peer `SimplePreparableReloadListener` (3 mods), frozen registries (fallingleaves, particlerain), balm runtime (waystones) |
| **Reserve** | puzzleslib (+7 dependents), ferritecore, nochatreports, voicechat, shulkerboxtooltip (Collector fix already on ui-dev), krypton, terrablender, drippyloadingscreen | swaps in for any target that proves impossible |

Shared fixes, by mods unlocked (do these first):
- `ItemInHandRenderer.tick` hook: boatiview, explorerscompass, naturescompass.
- `Item$Properties.stacksTo` member: explorerscompass, naturescompass.
- `PauseScreen.createPauseMenu` / `TitleScreen.init` hooks + `@Local` sugar: main_menu_credits, ukulib, modmenu.
- `SimplePreparableReloadListener` peer: shogi, resourcify, enhancedvisuals.
- `Validate.notNull(Object,String,Object[])` member: skyboxify, yet_another_config_lib_v3.
- `classes.fields.json` (next full build; `names.ts` writes it): shogi, euphoria_patcher, skinlayers3d, creativecore, carpet.
- Registry thaw (HANDOFF-weaving §3 item 5): fallingleaves, particlerain, and the reserve.

## 4. How the one build is split (split 2: where each hook comes from)

The precise TeaVM link runs out of memory (12,995 of 13,312 MiB) past the current core list, so the
build stays the same size and the budget moves:

1. **Compiled hooks (`core-mods.txt`)**: only what weaving can't do and the T0-T4 mods need:
   constructor HEAD, `<clinit>`, methods TeaVM inlines ("inlined or removed": 585 skips), call sites
   with `ldc`/locals (240), repeated calls (105), long/float/double/String values. Rebuild the list as
   "targets first": drop the 12 far mods and the 3 stopped ones above, add the target hooks weaving
   can't place. A full build tells whether it links; if it doesn't, drop more non-target mods.
2. **Woven hooks (`LM_WEAVE_HOOKS=1`)**: everything else the targets ask for (HEAD, RETURN/TAIL,
   call sites, whole methods, ARG, bridge members). Free in link memory; a weave-only change reruns in
   ~1-2 h on the cached client.
3. **Runtime (`src/runtime`, `src/mixin`)**: JDK gaps, injection points, mod errors. No build needed;
   tested locally (`node --experimental-transform-types --test test/*.test.ts`) against the JVM.

Before the next full build, make the weaver say *per target hook* why it skipped it (filter the report
by `target-80.txt`), so each of the ~61 hooks is assigned to "weave" or "compile" from data, not guesses.

## 5. Work lanes (split 3: the work, run in parallel)

| Lane | Branch | Does | Turnaround |
|---|---|---|---|
| **A. Weaving** | `lab/weave` | per-target skip report; then the weaver features the targets need: lambdas (`lambda$new$12`, `lambda$static$0`), constructor call sites, `ldc`/locals call sites, repeated calls (map Java ordinals to Wasm calls), String/float returns, `@ModifyArgs` | ~1-2 h per run (cache hit) |
| **B. Build budget** | `lab/budget` (new) | the "targets first" `core-mods.txt`; peers (`SimplePreparableReloadListener`, `ReentrantBlockableEventLoop`, fastutil maps); bridge members (`stacksTo`, `Validate.notNull`, `Object2IntMap.clear`, `FabricCreativeModeTab.builder`, `Multimaps.synchronizedMultimap`, `LivingEntity.updateSimulation`); a full build so `names.ts` writes globals/fields maps | ~3 h per run (full build); one change set per run |
| **C. Runtime** | `ui-dev`, local tests | `@Local`/`LocalRef` sugar in the mixin reader; `StackWalker$Option`; the T1 mod errors (invmove `KeyMapping` enum cast, terralith Gson parse, villagernames `CountDownLatch`, craftpresence `DefaultUncaughtExceptionHandler`); registry thaw | minutes, no CI |
| **D. Libraries** | `ui-dev` + lab runs | root-cause the init failures that cascade into NPE strikes (puzzleslib Fabric event field, balm runtime, xaero `PlatformContext`, fancymenu): one fix unlocks the reserve | per mod |
| **E. Measurement** | `ui-dev` | `target80.py` after every run; keep all 10 shards counting (harness fixes are in); group the targets into shards with their libraries; keep crash-prone settings screens (libipn's trapped in shard 9) from costing a shard | per run |

Merge order: lanes C/D/E land on `ui-dev` continuously; lane A merges `ui-dev` into `lab/weave` before
each run; lane B starts from `ui-dev` too. When a lab beats main on `target80.py`, fast-forward
`modlab-v0.1` (HANDOFF-weaving §3 item 2).

## 6. Milestones

| | Target | Done when |
|---|---|---|
| **M0** | honest baseline | main rerun with the harness fixes: all 10 shards counted; `target80.py` on main + lab |
| **M1** | **52** (T0 + T1) | 9 single hooks, 2 members, 2 peers, 3 mod errors; mezz_config decision |
| **M2** | **63** (+T2) | shared members + fields map (first full build of lane B) |
| **M3** | **71** (+T3) | `@Local` sugar, 3-hook mods |
| **M4** | **80** (+T4) | `SimplePreparableReloadListener` peer, registry thaw, balm; reserve covers misses |
| **M5** | 80 in one session | a "showcase" shard with the 80 and their libraries (~100 jars) loaded together; watch page memory and tick time |

Rough CI cost: M1-M2 about 2 full builds + 4 weave reruns; M3-M4 about 2 full builds + 4 reruns.

## 7. Decisions for the owner

These touch the security policy, so they are not done without a yes:
- **Emulated environment**: `System.getenv` answering an empty environment (resourcefullib, malilib:
  library unlocks). Nothing leaks: the browser has no environment.
- **Emulated threads**: `ScheduledThreadPoolExecutor`, `ThreadGroup`, `Thread.ofVirtual` as
  cooperative tasks run on the game tick (mezz_config in T1; particle_core, advancementplaques).
- `Class.getMethod` and the rest of `java/lang/reflect/` **stay blocked** (entityculling's tick
  listener then keeps one part off, so it can drop out of T0; the reserve covers it).

## 8. Risks

- **Link memory**: lane B's list may still not link. Mitigation: weave more (lane A first), compile less.
- **Cascades**: fixing a gap can let a mod run further into a new one (this happened to mezz_config,
  entityculling, fallingleaves). Check every run's T0 list for regressions.
- **Async calls under the page** (main shard 9, an options save suspending under a page frame): a
  mod that calls a suspending game method from a hook can still break the fiber. If it hits a target,
  port javagen's split path to woven call sites.
- **Shard crashes** lose a shard's mods: the reload path recovers only part of them (21 of 53 in lab
  shard 9). Isolate the crashing settings screens.
