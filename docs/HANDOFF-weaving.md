# Handoff: post-link hook weaving + this session's work (2026-12-08, ~10:50 UTC)

Read `docs/HANDOFF.md` first (owner rules, architecture). This file covers what changed in this session
and what to do next. **Owner rules still apply:** jars are untrusted data; never weaken security
blocks (`java/lang/reflect/` stays blocked, so no `Proxy`); never commit Minecraft code; the client
leaves CI only encrypted.

## Update, 2026-12-08 afternoon (read this first)

**The weave-lab crash is fixed** (§3 item 1 below is done). Cause: TeaVM fibers. An async method is
re-entered when its fiber resumes (to restore its locals) and returns through its exits while
suspending; woven code sits outside TeaVM's async transformation, so woven HEAD hooks fired again on
every resume and exit/RETURN hooks fired during suspensions, calling the page (and the page the game)
with the fiber half unwound. Symptoms: "illegal cast" in `H::of` directly under `Minecraft::runTick` /
`Main::main` on `Fiber::resume` paths, FancyMenu's `Minecraft.getInstance()` bridge call trapping
"unreachable", then the `Fiber::popInt` <-> `aiiobe` recursion.

Fix (`tools/real/weave-hooks.ts`): a woven `fiberIdle()` (TeaVM's own `Fiber::current` / `isResuming` /
`isSuspending`) guards every woven hook, the call-site redirect (while resuming it calls the original,
which restores itself) and the whole-method prologue. Report: `report.fiber` (`idleGuard`, `asyncHooked`,
`asyncWoven`). TeaVM marks most game methods async (773 of 818 hooked methods), so async call sites,
whole methods and bridge members stay woven, as compiled hooks call them from the page too;
`LM_WEAVE_ASYNC_STRICT=1` leaves them out (a call that really suspends under a page frame still breaks
the fiber, see main shard 9 below). Test: `test/weave-values.test.ts` "...can suspend...".

Results: lab run 48050685376 (strict skip, all shards into a world): shards 0-7 **115 in a world, 34
fully: exactly main's numbers** (main 48017414837 also only counted shards 0-7), same fully list;
weaving gains clumps, ferritecore, xaerominimap, loses carpet, drippyloadingscreen, mezz_config.
Lab run 48068642023 (async sites woven again, harness fixes in): **117 in a world, 34 fully over 9
counted shards** (shard 8 stuck at "world+screen", fixed since in 04c62e7; shard 9 counted after a
settings-screen trap and reload, but only 21 of its mods came back). On shards 0-7 it is 111/33: it
loses entityculling (its tick listener now reaches `Class.getMethod`: blocked, stays blocked),
fallingleaves (now reaches particle registration: frozen registries, §3 item 5) and shulkerboxtooltip
(`Stream.collect(Collector)`: fixed on ui-dev after this run). No crash came from weaving.
**Not promoted**: the lab isn't better than main yet (rule in §3 item 2). Next: rerun the lab with
ui-dev's later fixes, and rerun main with the harness fixes for a 10-shard baseline.

Other fixes on `ui-dev` this session:
- `ci` was red (duplicate `jdkDefault` in interp.ts, a TS2774 in page.ts): green again.
- In-game test: main lost shards 8 and 9 before the world step. Shard 8: `cmd is not defined` (the
  features block read the client-commands result before it existed); shard 9: an "illegal cast" that
  `page.evaluate` threw while a settings screen opened (an options save suspended under a page frame,
  then `Fiber::start` NPE on the IndexedDB resume). A trap in a settings screen now goes through the
  crash reload. So main's 115/34 is 8 shards out of 10.
- Runtime: `Stream.collect` with a mod's own `Collector` (a class implementing it, `Collector.of`):
  ShulkerBoxTooltip's entrypoint.
- Tests run locally without npm: `node --experimental-transform-types --test test/*.test.ts` (195 pass).

Regressions to know about before promoting ui-dev: **mezz_config** goes from "parts off" to disabled
because ui-dev's `CharsetEncoder.canEncode` lets its tick listener get further, into the security
block on `ScheduledThreadPoolExecutor` (DelayedExecutor), then NPEs. **carpet**: newly woven hooks run
its `onGameJoined` mixin, whose `@Shadow ClientPacketListener.minecraft` instance field reads null
(instance-field weaving needs `classes.fields.json`: next full build).

## 0. Where things stand

| Lane | Branch / run | Result |
|---|---|---|
| Main | `modlab-v0.1` @ 07f341c, run 48017414837 | Was still in its in-game test at handoff. Partial: 7/10 shards, 103 in a world, **31 fully**, no shard failures. Previous full main result: 138 in a world, 38 fully. |
| Weave lab | `lab/weave` @ af49d7e, run 48040785592 | Running. Shard 0 still crashed (0 mods, "Maximum call stack size exceeded"). See §3, item 1. |
| Precise-relaxed lab | `lab/precise-relaxed` | 30 fully / 107. Lost all of shard 9 to the same crash as the weave lab. Superseded: the INJECT_POINT part is now in main (§2). |

`ui-dev` is the dev branch; it is ahead of `modlab-v0.1` by everything below. `lab/weave` = `ui-dev` +
its `tools/real/lab.env` (`LM_WEAVE_HOOKS=1`, `LM_CORE_MODS=tools/real/core-mods.txt`). Update the lab with
`git checkout lab/weave && git merge ui-dev && git push` (never force-push: it is refused). 193 tests pass
(`npm test`).

Results branches: `real-shards[-lab-x]` (per shard, as they finish) and `real-results[-lab-x]` (at the
end, with `ingame*/console.log` and stacks). Fetch them with explicit refspecs:
`git fetch origin +refs/heads/real-results-lab-weave:refs/remotes/origin/rr-weave`.
A push sometimes doesn't start `real-client.yml`; start it with
`gh api -X POST repos/4kittykittykittycat-gif/Eaglercraft-Live-Mods/actions/workflows/real-client.yml/dispatches -f ref=<branch>`.
Don't push and dispatch at once: `cancel-in-progress` kills the first run.

**Cache:** the built client is saved right after the build step (`Save the built client`), keyed on
`src/hookgen/**`, `tools/hookgen.ts`, `tools/real/ui-src/**`, `build-client.sh`, the hook decl and a few
scripts. Changes to `tools/real/weave-hooks.ts`, `src/web/page.ts`, `src/runtime/**`, the workflow and
tests do **not** bust it, so a lab rerun after a cache hit takes about 1 h instead of about 2 h. The cache is per branch.

## 1. Post-link weaving: how it works

The precise TeaVM link runs out of memory past the core mods' hooks. So the hooks the other mods need are
**woven into the linked `classes.wasm`** after the build. Workflow step "Weave the mods' missing hooks into
the client" (only when `LM_WEAVE_HOOKS=1`):

1. Unzips the official client classes plus the game's library jars (Guava, fastutil, Gson, Log4j,
   DFU...) into `work/official`. The weaver reads their method descriptors from there.
2. `decl-from-refs` with no core list → `work/hooks.all.decl.json` (every mod's hook requests and the
   members it uses, `classes`).
3. `tools/real/weave-hooks.ts <classes.wasm> <classes.names.json> <hooktable.json> <decl> <official> <report.json>`
   edits the module in place, appends woven hooks (ids ≥ 100000, `woven: true`) to `hooktable.json`, and
   adds woven bridge members to `bridge.json` (same folder). Report: `report/weave-hooks.json`.

Function names come from `classes.names.json`, made at build time by `spikes/wasm-weave/names.ts`
(TeaVM's name section moved out of the served module). Low-level editing is in `spikes/wasm-weave/weave.ts`:
`applyEdits` (prologues, exits, redirects with prefix/suffix bytes, new types/functions/exports),
`addCopy` (a copy of a body, carrying its redirects), `addFunc`.

### Protocol between woven code and the page (`src/web/page.ts`, `fireVoid` wrapper)
Woven code only calls generic Java functions in the generated `modlab.gen.W` (javagen `wovenSource`, padded
so TeaVM keeps them as functions):
- `W::fireI(argId, 0, x)` pushes an argument. Ids: 99990 int/handle, 99991/99992 long lo/hi, 99993 float
  bits, 99994/99995 double lo/hi, 99996 String handle, 99997 boolean, **99998 value** (RETURN/ARG),
  **99989/99988 call-site marker** (instance/static; enclosing args before it, receiver and call args
  after it), **99987 whole method**, **99986 parameter hook**.
- `W::fire(id, self)` fires; returns the int answer (cancel flag, new value or handle, call result).
- `W::on(id)` is the woven hook's on/off flag (`W.ON`, set by the page through the export `setWoven`;
  never `setHook`, whose array is only as long as the compiled list). Woven code skips the page when
  the flag is off.
- `W::takeCancel`, `W::cancelInt`, `W::obj(h)` (handle → object, then `ref.cast` to the Wasm type),
  `H::of` (object → handle).
- The page routes woven ids to `fireVoid`/`fireValue`/`fireCall`/`fireMethod`/`fireArg` of the glue.
  Woven "originals" and bridge members are exports `lmw_o<id>`, `lmw_b<n>`, `lmw_g<n>` (static field),
  `lmw_f<n>`/`lmw_f<n>s` (instance field get/set). The page captures them by patching
  `WebAssembly.instantiate`/`instantiateStreaming`/`Instance` (`modlab.wovenOriginals()` lists them).
  Strings cross woven exports as handles; the page converts them (`lmStr`/`lmStrOf`) using the member's
  descriptor.

### What gets woven (each with a test in `test/weave-values.test.ts` / `test/weave-exits.test.ts`)
- HEAD (cancellable: return / return `cancelInt` value), void RETURN/TAIL, **constructor RETURN/TAIL**
  (`<init>*` too). Not constructor HEAD, not `<clinit>`.
- **Value methods** (int-sized or object return): the body is copied into a new function; the prologue
  calls the copy, then a "post" function `(value, params...)` that fires each RETURN hook. Not yet:
  long/float/double/String returns.
- **Call sites (INVOKE)**: only when the target is called exactly once in the method (official bytecode)
  and once in the Wasm (direct call, or TeaVM's virtual-call function `Class::m@caller` on the class or a
  superclass). The call is redirected to `g(target params, enclosing params)`; the page runs the full
  `fireCall` (WrapOperation, Redirect, ModifyArg, WrapWithCondition...) with the original as `lmw_o<id>`.
  A cancel returns from the method afterwards. Not yet: `ldc`/locals sites, repeated calls,
  long/float/double call results.
- **Whole methods** (`@WrapMethod`, `@Overwrite`): prologue asks the page; the original is an exported copy.
- **Parameters at entry** (`@ModifyVariable` at HEAD, ARG): the answer is `local.set` into the param.
- **Bridge members** the mods use and the build left out: static methods; instance methods via `@caller`
  (or direct calls when final/private/final class); Strings OK. Static fields need
  `classes.globals.json`, instance fields need `classes.fields.json`. `names.ts` writes both **from the
  next full build on** (the current cached builds have neither; check the `names:` line in `client.log`
  to see whether TeaVM writes global/type/field names at all).
- Fallback levels if the module doesn't validate: everything → without static fields → without bridge →
  without call sites and whole methods → HEAD/void RETURN/TAIL only (`report.level`).

Last weave report (run 48030396557): **920 hooks woven** (HEAD 448, RETURN 214, TAIL 135, INVOKE 63,
METHOD 39, ARG 21; 354 value hooks), **972 bridge members**, level "everything", module validated.
Biggest skips: bridge "no virtual-call function" 2942, "not a function of its own" 2347; hooks "inlined or
removed" 585; call sites with ldc/locals 240.

## 2. Other changes this session (all on `ui-dev`; the first two are in main's current run)
- `decl-from-refs`: an unsupported injection point (MixinExtras `@Expression`) no longer leaves a whole mod
  out of the build. Impact Frames and 6 other mods now get their other hooks (Impact Frames is in
  `core-mods.txt`).
- `@WrapWithCondition` on a void call is split-eligible: the condition runs in `fireCallPre` (returns 2 =
  skip) and the game makes the call itself, never under a JS frame.
- Page: **every game→page entry point is wrapped in `safe()`**. It never throws back into the Wasm; it
  logs once and answers the value it was given, or 0/null.
- In-game test: page errors carry stacks with wasm function names from `classes.names.json`.
- Runtime: `CharsetEncoder.canEncode`, `Files.list/walk`, 3-arg `Stream.collect`, GC MXBeans (empty),
  JDK interface defaults on mod classes (`Iterable.forEach`, `Iterator.forEachRemaining`,
  `Map.getOrDefault`), long→int at the game boundary (l2i), Gson `new TypeToken<X>(){}` (type from the
  class signature; `ClassFile.signature` and generic `getGenericSuperclass`), ServiceLoader providers
  deduped by class (JEI).

## 3. Next steps, in order
1. **Fix the weave lab crash.** Every shard: "Maximum call stack size exceeded" (TeaVM `Fiber::popInt` ↔
   `WasmGCSupport::aiiobe` recursion), after a first trap. In run 48030396557 the first trap was a JS
   exception thrown from the page's woven `fireVoid` (FancyMenu's third strike in woven
   `GuiRenderer.render` hook 100247) into `W::fire`, where TeaVM's `wrapException` trapped with "illegal
   cast". The `safe()` guard (commit 9a54ba5) should stop that, but run
   48040785592's shard 0 still crashed. Get its `real-results-lab-weave` `ingame/console.log` and look
   at the first `pageerror` stack (wasm frames are named). Suspects:
   - a trap inside woven code: `ref.cast` of a wrong handle in `fromRaw`, or a value hook returning a
     handle of the wrong type;
   - the mod's strike "INTERNAL: unreachable" (a wasm trap inside a nested game call made by a mod
     handler, possibly through a woven `lmw_b` export calling a `@caller` with the wrong receiver type).
     A trap under game frames corrupts TeaVM's Fiber state.
   - To bisect: `globalThis.__lmHookOff` (page debug switch, a list of hook ids kept off), or weave with
     fewer levels (temporarily set `levels` in weave-hooks.ts to start at a lower level), or skip
     `bridgeWork` instance members via `@caller`.
2. Once the weave lab gets mods into a world, compare its fully-working count with main. If better, add
   `LM_WEAVE_HOOKS=1` to `ui-dev`'s `tools/real/lab.env` and fast-forward `modlab-v0.1` to `ui-dev`
   (`git push origin ui-dev:modlab-v0.1`). The main lane then gets weaving on its next full build, and
   `names.ts` writes globals/fields maps for static/instance field weaving.
3. Check main run 48017414837's final count, and Impact Frames' line in `real-results` `ingame*/in-world.json`
   (`python3 -I /home/claude/tools/partsoff.py <dir>` summarises parts off). Impact Frames' packs: see
   `ModPacks.java` / the "mod-packs" check in the in-game test.
4. More weaving coverage: long/float/double/String return values (needs a second channel: e.g. push the
   value via `fireI` halves and read it back with new `W` getters); call sites with `ldc` or locals;
   repeated calls (map Java ordinals to Wasm calls); constructors in the bridge (`new X()`: TeaVM
   `@new`, rare).
5. Remaining runtime errors from main's results: registries are frozen (mods adding particle
   types/items can't); mod classes extending game classes not in the peer list; Fabric API parts not
   provided (client commands' `registryAccess` is null: Capes).

## 4. Useful scripts (`/home/claude/tools/`, not in the repo)
`blockers.py`, `squeeze.py`, `partsoff.py` (reads `ingame*/in-world.json` of a results dir). The
world count is `world-count.txt` in the shards/results branches.
