# Tasks: 90% of mods fully working in a world, loaded live

The step-by-step task list behind `docs/PLAN-90-7DAYS.md`. Each task says **what**, **where**, the
**steps**, and **done when** (the proof). Work top to bottom inside a lane; lanes A-F can interleave.
Owner decisions (2026-12-08): security loosened until things work (the player's account stays locked);
game bytecode ships with the client; **no parallel agents**; Sodium/Iris: **left out of the count** (see F).

---

## 0. Ground rules (read first)

- **Build budget: ONE full build for the whole week (day 2).** A full build (~5 h) is only needed for
  what the TeaVM link itself decides; everything else rides on the cached client: runtime and page
  changes, and **post-link weaving** (`tools/real/weave-hooks.ts` edits the linked `classes.wasm` in every
  run, cache hit or not), which is how B5 (redirect slots) and B7 (exports) change the game without a
  build. The single build carries, batched: the instance-field/global name maps (`names.ts` can only read
  them before it strips the module), any peer classes still needed (E3), the core-list cut, and the
  no-inline option *only if* B6 needs it. Nothing else may touch the cache-busting files listed below;
  if a task seems to need a build, find the post-link or runtime way first.

- **Rules that never change**: mod jars are untrusted data; Minecraft code is never committed; the
  client leaves CI only encrypted; the player's account (session, tokens, profile keys, login handshake:
  `ACCOUNT_CLASSES` in `src/runtime/classlib.ts`) is never reachable by a mod.
- **Branches**: `ui-dev` = development; `lab/eighty` = the lab that measures (cache-hit reruns ~2 h,
  full builds ~5 h); `modlab-v0.1` = main, only fast-forwarded to ui-dev when a lab beats it.
  Never force-push. Merge ui-dev into a lab: `git checkout lab/eighty && git merge ui-dev && git push`.
  Pushing a lab while its run is going **cancels** that run (`cancel-in-progress`): wait, or accept it.
- **Tests without npm** (no package installs in the workspace):
  `node --experimental-transform-types --no-warnings --test test/*.test.ts` (all must pass; 201 today).
  Runtime behaviour is tested against the real JVM (`javac`/`java` are installed): see
  `test/jdk-queues.test.ts` for the pattern (compile a mod class, run it in `Interp`, compare output).
- **CI**: `ci` (typecheck + tests) must be green on ui-dev. `tsc` can't run locally (no `@types/node`):
  watch the `ci` run after each push (`gh run list -R 4kittykittykittycat-gif/Eaglercraft-Live-Mods -w ci -b ui-dev -L 1`).
- **What busts the client cache** (forces a ~5 h full build): `work/hooks.full.decl.json` (the core
  mod list), `tools/real/{kit-from-source,make-project,hook-game,build-client}.sh`, `tools/real/ui-src/**`,
  `src/hookgen/**`, `tools/hookgen.ts`. Everything else (runtime, page, weaver, workflow, tests) reruns
  on the cached client.
- **Score every run**:
  ```
  git fetch -q --depth 1 origin +refs/heads/real-results-lab-eighty:refs/remotes/origin/rr-eighty
  git show origin/rr-eighty:world-count.txt | head -1
  python3 -I tools/real/target80.py origin/rr-eighty | head -40
  ```
  First page error with named Wasm frames: `git show origin/rr-eighty:ingame/console.log | grep -n -m1 -A20 pageerror`.
- **Crash discipline**: before anything else, after every run, check that every shard reached a world
  (`grep -E "WORLD COUNT|batch import|FAIL.*world"` in each `ingame*.log`). A shared trap in all shards
  is fixed first (today's example: `Hooks::c521`, renderFrame run from a page frame).

## 1. Where we are (2026-12-08 evening)

- Fully working in a world: **37 of 200** (run 48160100744: 141 in a world, 49 stopped). Goal: **180**
  (90% of 200: 207 imported, 7 left out in `tools/real/score-exclude.txt`).
- Run 48187126861 (redirect + export-all on): the full woven module didn't validate (eqref field
  getters) and the fallback turned redirect slots off, so nothing was measured; fixed on ui-dev.
- On ui-dev, not yet measured: B8 (mod load -> weave -> redirect, `src/weave/live.ts`).

---

## A. Measurement and harness (every day, first)

**A1. Score all mods, not only the 80 targets.**
- Where: `tools/real/target80.py` (add `--all`), `tools/real/target-80.txt`.
- Steps: with `--all`, every mod id seen in `in-world.json`/`real-mods.json` is a target; print
  `ALL: <fully>/<seen>` and the per-mod blocker list grouped by kind (hook, member, peer, security,
  registry, jdk, inject-point, mod error, rejected: dependency/defines classes/native).
- Done when: one command prints the 156-goal number and the blocker table for every run.

**A2. A 10-shard baseline on main.**
- Steps: fast-forward `modlab-v0.1` is NOT allowed yet (lab must beat main); instead dispatch
  `real-client.yml` on `lab/eighty` with today's ui-dev merged, and use it as the baseline for day 1.
- Done when: a run where all 10 shards report a `WORLD COUNT` line.

**A3. Settings-screen crashes cost a shard's mods.**
- Where: `tools/real/ingame-test.mjs` (settings-screen loop), shard 3 (Forge Config API Port's screen
  crashes the game), shard 9 (libipn's trapped).
- Steps: (1) after the reload re-import (done), verify shard 3 comes back with ~50 mods; (2) if a
  screen crashes in two runs, skip that mod's screen test (list in the script) and count it under
  "screen crashes"; (3) fix the screen's cause in the runtime later.
- Done when: no shard ends a run with fewer than 45 mods loaded.

**A4. Per-mod triage table in the results.**
- Where: the "Collect report" workflow step; new `tools/real/blockers.mjs` (port `/home/claude/scripts/blockers.py`).
- Steps: write `report/blockers.md`: one row per mod, status, every part off and error (full text, not
  cut at 200 chars: raise `partOff` text limit in `src/runtime/runtime.ts` to 400 and keep the full
  reason in the console line).
- Done when: the results branch has `blockers.md` and the next task for any mod can be read off it.

**A5. Shard layout by dependency.**
- Where: `tools/real/shard-mods.mjs`.
- Steps: put a mod and its dependencies in the same shard; keep library mods in every shard (as now);
  move crash-prone mods to the last shard.
- Done when: no "requires mod X" rejection is caused by sharding (X present in another shard only).

---

## B. Live weaving (the core; critical path)

Goal: a mod's mixins change the real game with no hook budget: the game method's bytecode is woven in
the page, compiled to JS, and the compiled game function is redirected to it.

**B1. Load the class bundle in the page.** *(phase 1 done in CI: game-classes.bin)*
- Where: `src/web/page.ts`, `src/web/gameclasses.ts`, `tools/web-inject.mjs`.
- Steps: (1) fetch `game-classes.bin` lazily the first time a mod has a game-targeting mixin; keep it in
  IndexedDB keyed by the client build id; (2) expose `modlab.gameClasses()`; (3) in-game test logs
  `game classes: N, MiB` and reads `net/minecraft/client/Minecraft`.
- Done when: the in-game log shows the bundle read and one class parsed with `parseClass`.

**B2. Method IR for weaving.**
- Where: new `src/weave/ir.ts` (on `src/classfile.ts`).
- Steps: decode a method's `Code` attribute into an instruction list with labels (branch targets,
  exception handlers, line numbers), max locals/stack, and the constant pool; re-encode is NOT needed
  (the woven method runs in our interpreter/translator, not on a JVM: no stack map frames).
  Provide: find calls (owner/name/desc + ordinal), field ops, `new`, returns, constants, local stores,
  `@At` slices by marker positions.
- Done when: unit tests decode 20 real game methods (from a test jar compiled with javac) and find
  every call site with the right ordinal.

**B3. The weaver: apply injectors to the IR.** (start from `src/mixin.ts`'s reader; Inspo's
`buildBytecodeWeaveSpec`/`addMethodWeave` in `minecraft-web-jvm-bridge.js` as reference, Apache-2.0)
In order, each with a JVM-comparison test (desktop Mixin result vs ours on the same toy game class):
1. `@Inject` HEAD / RETURN / TAIL, cancellable, `CallbackInfo(Returnable)`, locals capture.
2. `@Inject` at INVOKE / INVOKE_ASSIGN / FIELD / NEW / CONSTANT, `shift`, `by`, `ordinal`, `@Slice`.
3. `@Redirect` (method, field get/put, `new`), `@ModifyArg`, `@ModifyArgs` (Args object),
   `@ModifyVariable` (HEAD, STORE, LOAD; index/ordinal/name), `@ModifyConstant`, `@Overwrite`.
4. MixinExtras: `@WrapOperation` (+ `Operation.call`), `@WrapWithCondition`, `@ModifyExpressionValue`,
   `@ModifyReturnValue`, `@WrapMethod`, `@Local`/`@Share`/`@Cancellable`, `@Expression`/`@Definition`
   (reuse `src/mixinexpr.ts`).
5. Priorities and order between mods (Mixin priority, then load order), `require`/`expect`/`allow`.
6. `@Shadow`/`@Accessor`/`@Invoker`/`@Unique` fields and methods on game classes (mixin class members
   become members of the game object: store per object in the bridge's side table).
- Done when: a woven method run in `Interp` gives the same output as the same mixins applied by the
  real Mixin library on the JVM, for every injector kind above.

**B4. Fast execution: port Inspo's bytecode -> JS translator.**
- Where: new `src/runtime/translate.ts` from Inspo `target_teavm_263/wasm-gc/minecraft-web-jvm-translator.js`
  (Apache-2.0: keep its notice, credit in `NOTICE`/file header).
- Steps: (1) wrap it behind `Interp`'s method execution: hot methods (called > N times) compiled to JS
  functions, the interpreter as fallback; (2) the same exception/budget/strike semantics (tests in
  `test/` must pass with the translator forced on); (3) measure: a tick-heavy mod's ms/frame before/after.
- Done when: all tests pass with translation forced on, and a woven render method runs under 0.2 ms.

**B5. Redirect slots in the compiled game.**
- Where: `tools/real/weave-hooks.ts`, `spikes/wasm-weave/weave.ts`.
- Build: none (post-link, runs on the cached client).
- Steps: (1) post-link, add a prologue to every game function: `if (i32.load8 redir[f]) return W.redir(f, args...)`
  (one generic import per signature shape; objects as handles as today); (2) page: `modlab.redirect(className, method, fn)`
  sets the flag and routes the call to the woven JS; (3) fiber: the prologue runs only when
  `fiberIdle()` (as today's hooks); a redirected async method's woven copy runs on the game fiber or is
  refused; (4) measure size and FPS cost of the prologues (target: <3% FPS, <5% wasm size).
- Done when: a test mod's mixin into a method that has **no hook in this build** changes the game in a world.

**B6. Inlined methods.**
- Where: `tools/real/weave-hooks.ts` report.
- Steps: (1) for each game method a mod targets that is not a function of its own ("inlined or removed",
  585 hooks today), find its callers in the official bytecode and redirect those callers instead (their
  woven copies call the mixed method); (2) report what can't be reached; (3) if >20% of targeted methods
  stay unreachable on day 2 **morning**, add inlining-off for mod-targeted classes (TeaVM option in
  `tools/real/build-client.sh`) to the day-2 single build, and measure FPS. No separate build for it.
- Done when: the report shows every targeted method reachable (own function, via callers, or no-inline).

**B7. Export every game member.**
- Where: `tools/real/weave-hooks.ts` (bridge members), `spikes/wasm-weave/names.ts` (globals/fields maps),
  `src/runtime/handles.ts`.
- Build: methods and static fields post-link (no build); instance fields need `classes.fields.json`,
  written by the day-2 single build (and kept: the cache then has it for every later run).
- Steps: (1) post-link exports for every game method (not only those mods ask for) and every static and
  instance field; (2) virtual calls via
  `@caller` functions; (3) page: a member table built lazily from the exports.
- Done when: woven code and mod code can call any game method and read/write any field; "not exposed by
  this build" no longer appears in any run.

**B8. Wire it: mod load -> weave -> translate -> redirect.**
- Where: `src/runtime/runtime.ts` (where injectors bind today; `matchHooks` path stays as the fast path).
- Steps: (1) for each injector with no compiled hook (today's "no hook in this build" branch), weave the
  target method instead; (2) one woven copy per method holding every mod's injectors (rebuilt when a
  mod is enabled/disabled/struck); (3) strikes: a woven method that throws a mod exception un-weaves that
  mod's injectors from it.
- Done when: "no hook in this build" parts off drop to ~0 in a lab run.
- Status: (1) and (3) done for HEAD/RETURN/TAIL/INVOKE (`src/weave/live.ts`, test/live-weave.test.ts);
  the copy runs in its own interpreter, game reached through the bridge. Refused at load with a reason:
  no redirect slot (B6), can suspend, super calls, lambdas (B4), members the bridge lacks. A copy that
  throws lets the game's own body run that call; 3 failures turn its slot off. Strikes don't un-weave
  yet (a struck mod's handlers just stop running, as with compiled hooks).

**B9. Constructors and static initializers.**
- Steps: constructor HEAD (before `super()`) and `<clinit>` injections: weave the constructor; for
  `<clinit>` run the mod's injection right after the game class's static init (hook at first use).
- Done when: `Minecraft.<init>` (7 mods) and the `<clinit>` requests work.

---

## C. Security and library mods (owner: loosen until it works; the account stays locked)

Done 2026-12-08: threads/pools/builders/ThreadGroup, `System.getenv`, `Proxy` + Guava
`AbstractInvocationHandler`, graceful reflection probes on game classes, account lock.

**C1. `Class.forName` on game classes.**
- Where: `src/runtime/interp.ts` `forName`, `classlib.ts` (`java/lang/Class.forName` is in `BLOCKED_MEMBERS`).
- Steps: return a `JClassRef` when the class exists in `game-classes.bin` (or the hook table/bridge
  knows it); `ClassNotFoundException` otherwise; account classes stay blocked.
- Done when: mods that probe for optional classes (`Class.forName("...Sodium...")`) take their normal path.

**C2. Real reflection on game classes.**
- Steps: `getDeclaredFields/Methods/Constructors`, `Field.get/set`, `Method.invoke` on game classes from
  the class bundle's metadata + B7 exports; `setAccessible` allowed; account classes blocked.
- Done when: a JVM-comparison test reads and writes a game object's private field through reflection.

**C3. `MethodHandles.Lookup` and `MethodHandle`/`VarHandle`.**
- Steps: `findVirtual/findStatic/findGetter/findSetter/unreflect`, `invoke/invokeExact`, `privateLookupIn`
  on mod and game classes (on reflection from C2).
- Done when: Puzzles Lib's tooltip path and BadOptimizations' login path run (they hit `java.lang.invoke`).

**C4. Classes defined at runtime (7 mods rejected).**
- Where: `src/scan.ts` rule `CLASS_DEFINITION` (turn into "works"), `Interp.addClass`.
- Steps: `Lookup.defineClass`, `defineHiddenClass`, `ClassLoader.defineClass` -> parse the bytes and add
  them as a mod class of that mod.
- Done when: the 7 mods (`defines classes at runtime` in the rejections) load.

**C5. `sun.misc.Unsafe` / `jdk.internal.misc.Unsafe` basics.**
- Steps: `objectFieldOffset`/`get*`/`put*`/`compareAndSwap*` on mod objects (offset = field index),
  `allocateInstance`; raw memory (`allocateMemory`, `getLong(address)`) on a typed-array heap.
- Done when: mods using Unsafe for fast field access run (search `sun/` in rejections/strikes).

**C6. Library cascades.**
Fix the first failure in each library; its dependents follow. Each: read its first strike in
`blockers.md`, fix in the runtime, test, rerun.
- Puzzles Lib (+7 dependents: cutthrough, diagonalfences, easyanvils, easymagic, leavesbegone,
  pickupnotifier, visualworkbench): Proxy done; next its `runTick` NPE on a Fabric event field.
- Balm (+waystones, defaultoptions): KeyMapping conflict NPE (`net.blay09.mods.kuma`).
- Architectury (+REI): `EventFactory$2 extends Guava AbstractInvocationHandler` (done) -> rerun.
- Xaero's minimap/world map (+xaeroplus): `PlatformContext` null after xaero lib's init failed
  (`Object2IntMap.clear` member: B7).
- FancyMenu (+drippyloadingscreen, konkrete users): `MixinGuiRenderer` NPEs after init gaps.
- Cardinal Components, owo, malilib, resourcefullib, wunderlib (bclib, betternether), libjf.
- Done when: every library mod is fully working or its remaining blocker is listed in `blockers.md`.

---

## D. Worlds: terrain generation and the integrated server

**D1. Mod datapacks in new worlds.**
- Where: the page's world creation path and the integrated server (worker); reference Inspo
  `target_teavm_263/src/main/java/net/minecraft/client/web/WorldModProfile.java`.
- Steps: (1) collect each enabled mod's `data/**` (worldgen: biomes, noise settings, structures,
  placed/configured features, tags, loot tables, recipes); (2) hand them to the server as a datapack per
  mod when a world is created (and on load for worlds made with them); (3) record which mods a world
  uses (warn when opening it without them).
- Done when: a new world with Terralith + Tectonic shows their terrain (screenshot in the test) and the
  server log lists the mod datapacks.

**D2. The mod runtime in the server worker.**
- Steps: (1) start a `ModRuntime` in the integrated-server worker with the same jars (server and common
  entrypoints and mixins; client-only ones skipped); (2) the server-side hook/weave path (B) for server
  classes; (3) mods load before the server starts, so their registrations happen before registries freeze;
  (4) logs from the worker in the test console.
- Done when: a server mixin (e.g. Lithium's, TerraBlender's) runs in a world, and today's "integrated-server
  code (not loaded here)" skips are gone.

**D3. Registries.**
- Steps: (1) server side: registrations before freeze (D2); (2) client side: thaw while mods register
  (set `MappedRegistry.frozen` false through B7 field access, register, refreeze; intrusive holders for
  items/blocks); (3) sync: the client gets the same entries as the server (same mod set on both sides).
- Done when: a mod item exists in a world (give it with a command in the test), and fallingleaves/
  particlerain particles spawn.

**D4. Worldgen code mods.**
- Steps: TerraBlender regions, Biomes O' Plenty, Lithium's worldgen mixins through D2 + B.
- Done when: BOP biomes generate in a new world.

---

## E. Runtime coverage (Java library and Fabric API)

**E1. Import Inspo's stand-ins for our gaps.**
- Where: Inspo `minecraft-web-jvm-bridge.js` (stdlib, Guava, Gson, fastutil, Brigadier, Fabric API);
  ours in `src/runtime/{classlib,jutil,jextra,jtext,fabric}.ts`.
- Steps: for each gap in `blockers.md` ("is not available"), port the matching stand-in; one
  JVM-comparison test each.
- Known gaps now: `Character$UnicodeBlock.of`, `DecimalFormatSymbols.getInstance(Locale)`,
  `ManagementFactory.getGarbageCollectorMXBeans` (betterf3), `StackWalker$Option` (betterstats),
  `IOUtils.closeQuietly` (drippy), `Files.list` (owo), `Cipher.getInstance` (xaero patreon check: answer
  "unavailable"), `Class.getModule` (rrls), `java.text` pieces (inventoryprofilesnext), `codecui` (polytone).

**E2. Game members mods need that the build lacks**: no build for these; B7's post-link exports
cover them (don't add them to the core list):
`Item$Properties.stacksTo`, `Validate.notNull(Object,String,Object[])`, `Object2IntMap.clear`,
`FabricCreativeModeTab.builder`, `Multimaps.synchronizedMultimap`, `LivingEntity.updateSimulation`,
`ImmutableMap.of`, `MenuScreens.register`, `Registries.tagsDirPath`.

**E3. Peers (mod classes extending game classes).** Preferred without a build: with B, a mod class
extending a game class runs its overrides through redirected (woven) game methods. Peers that still
need the build go into the day-2 single build, decided day 2 morning.
- `SimplePreparableReloadListener` (shogi, resourcify, enhancedvisuals), `ReentrantBlockableEventLoop`
  (replaymod), fastutil maps (`Object2BooleanOpenHashMap`: moreculling): peer list in the core build or,
  with B, mod subclasses of game classes run as woven classes.

**E4. Mod errors (one at a time from `blockers.md`).**
- invmove (`KeyMapping` enum cast in its config screen), terralith (Gson `JsonParseException` loading its
  config), villagernames/collective (`CountDownLatch` null), craftpresence (`DefaultUncaughtExceptionHandler`
  cast), carpet (`@Shadow ClientPacketListener.minecraft` null: B7 instance fields).

---

## F. Rendering mods (waiting on the owner)

Decided (2026-12-08): **(b)**, left out of the count with the 5 mods that only load with Sodium
(`tools/real/score-exclude.txt`; target80.py reads it). Kept below for the record.

Question was: Sodium/Iris "no" = (a) run the real jars, or (b) leave them out of the count?
- If (a): F1 off-heap memory (LWJGL `MemoryUtil`, Unsafe) on a JS heap; F2 desktop GL calls -> WebGL2
  (multidraw as loops, persistent mapping as copies); F3 GLSL 330 -> GLSL ES 300 (and Iris packs); expect
  low FPS; 2-4 weeks.
- If (b): Sodium's 6 dependents still need it as a dependency: a provided "sodium" mod id with its
  config API (or count them out too).

---

## G. Day plan (no parallel agents; ONE full build, day 2)

| Day | Morning | Afternoon | CI |
|---|---|---|---|
| 1 (Dec 9) | score 48160100744; A1, A4; fix any shared trap | B1, B2; prepare the single build's batch | rerun (cached) with phase 1 |
| 2 | **decide the build batch**: fields map, B6 no-inline?, E3 peers, core-list cut | B3.1-B3.2 while it builds | **the one full build** (~5 h) |
| 3 | B5 prologues (post-link), B3.3-B3.4 | B4, B7, B8 | rerun (cached) x2 |
| 4 | C1-C4 | D1, D2 | rerun x2 |
| 5 | D3, D4 | C6, E1, E4 burn-down | rerun x2 |
| 6 | burn-down from `blockers.md` | burn-down | rerun x3 |
| 7 | freeze, regression x2 | promote to main if it beats it, report | rerun x2 |

Total: 1 full build, ~14 cached reruns (~2 h each). If something truly needs a second build, it waits for
day 6 and goes in with everything else found by then.

## H. Definition of done for the goal

- `python3 -I tools/real/target80.py --all <results>` prints **ALL: >=180/200 fully**.
- Every shard reaches a world; no page error shared by all shards.
- Terralith/Tectonic/BOP terrain visible in the test's world screenshot.
- `ci` green; `modlab-v0.1` fast-forwarded only after a lab run beats it.
