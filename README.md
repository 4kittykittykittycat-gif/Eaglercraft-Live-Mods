# Eaglercraft-Live-Mods

Live Fabric mods for a browser Minecraft 26.2 client: drop in a `.jar`, no rebuild.

Every jar gets a verdict first (WORKS / WORKS_WITH_LIMITS / NEEDS_CATALOG_BUILD / NOT_SUPPORTED, with reasons) **without running anything from it**. Jars that can run live are loaded into a sandboxed bytecode interpreter and bound to hook points compiled into the game (the C2 design: Wasm base + hooks). Bad mods are struck and disabled while the game keeps running.

Status (2026-12-03, **v0.4 beta**):

- **Beta features** (all eight, each with JVM-checked tests, and a generated feature test mod that the real-game test loads): mixin config plugins; more hook positions (`@At` FIELD, NEW, INVOKE_ASSIGN, `@ModifyVariable` at STORE/LOAD); local capture (`@Local`, `locals = CAPTURE_*`); Kotlin mods (fabric-language-kotlin's adapter); mod objects handed to the game as plain `Object`; reflection and annotations on a mod's own classes (config libraries like AutoConfig, Gson configs, `ServiceLoader`); Fabric client commands (typed in chat); extendable access wideners. See [`docs/RUNTIME.md`](docs/RUNTIME.md) ("Beta features").
- **Also new in the beta:** strings, boxed numbers, arrays and collections crossing to and from the game (varargs like `Component.translatable(key, args...)`), locals matched by name in Eaglercraft's patched classes, batch loading (all mods in before entrypoints, as Fabric does), pattern-matching switches, lazy streams (Java's order and short-circuiting), game exceptions mod code can catch, game enums in config libraries, helpful `NullPointerException` messages, more Fabric API (custom values, `TriState`, versions, mod origins; gameplay and server events and content registries accepted with no effect, reported as `FABRIC_LIMITED`).
- **Census** (top 200 client-side Fabric 26.2 mods): **110 mods (53.2% of downloads) are live-capable** with this engine, up from 48 (18.9%) at v0.3. The biggest remaining blockers: Fabric API parts not provided live (37 mods, mostly the rendering API; the only blocker for 28) and process exec (18).
- **Verified in the real game** (o_xer's Eaglercraft 26.2 kit, hook-generated and built in CI, headless Chromium): test jars load live without a rebuild, run inside `Minecraft.tick` and draw on the title screen, switch off and on live; the built-in Mods menu (title and pause screens, mod list, Import Mods); assets from a mod's jar. Run 47260705446 (commit 18bba1e): **the generated feature test mod passed 11/11 checks** — mixin config plugins (a mixin turned down, one added), `@At("FIELD")`, `INVOKE_ASSIGN`, `@ModifyVariable` at `STORE`, `@Local` capture in Eaglercraft's patched `Minecraft.tick`, reflection and annotations, a mod object through the game as `Object`, an extendable access widener, and a Fabric client command registered and run; **24 of 43 real Modrinth jars running**; 7 of 8 mods' settings screens shown (Cloth Config, AppleSkin, Better Advancements, Mouse Tweaks, Ping Wheel, and the Kotlin library libipn with 0 strikes). Run 47264063504 (commit 4676226) got Iceberg loading, but its hooks crashed screen rendering (6/11). **Run 47270902382 (commit 8a30472, 2026-12-04): fixed — 11/11 features, 25 of 43 real jars running, the game keeps ticking, and 0 page errors (no Wasm trap) in the whole run for the first time**; Paginated Advancements' settings screen opens too. Since then (runs 47274072284, 47319732138): **8 of 8 mods' settings screens open**, 11/11 features, 25/43 real jars, still 0 page errors. **Session 3:** census 135 of the top 200 mods live-capable (66.3% of downloads); the client build carries hooks for 86 real jars (425 hooks); new: `@ModifyVariable` at calls/fields/returns, constants for real mods, deferred screen changes, content-class peers, Fabric renderer API accepted (no effect). **Session 3, part 2:** census **146 of 200 (70.6%)**; a MixinExtras `@Expression` subset, `@Inject` at CTOR_HEAD and CONSTANT, overload binding by handler shape, read-only `LocalRef`, and a Java library batch whose output matches the JVM (BigDecimal, dates, digests, ByteBuffer...); run 47391196470: **36 of 85 real mods running**, 11/11 features, and the player gets into a world, where GammaUtils' gamma hook crashes the render frame (bisected: with it off the player stays in); the integrated-server worker then overflows its stack a few seconds after joining, also with no mods (a kit/worker issue under investigation). **World:** with "split call sites" (hooks that only inject around a call let the game make the call itself, so calls that wait on the server worker never run under the page), run 47344125739 got the player into a singleplayer world in CI with no Wasm trap; the client then threw a (caught) `ClassCastException` on its first in-world frame, being bisected. **Session 3, part 3:** run 47446899180 — **the first verified in-world run with real mods** (a singleplayer world loads, AppleSkin's HUD hooks run in it), with Puzzle's loading-screen hooks switched off. Run 47451603696 (all hooks on): 37 of 85 real mods running, 11/11 features, 8/8 settings screens, then the render frame failed after Puzzle's half-finished setup (a Java `Optional` that didn't cross to the game). **Part 4 (pending its real-client run):** Optionals cross both ways; a mod whose setup fails stops replacing game calls; mods that can't finish setup safely are turned off with a plain reason; two causes of uncompilable bridge members fixed; an in-world tooltip check; sandbox phase 1 (launcher origin frames the game and hands it a jar by `postMessage`) in the test; plain player-facing status words. In-world tooltips are not verified yet. The sandbox is in progress (`docs/SANDBOX.md`): no user jars in a public build until phases 1–4 are done. See `docs/HANDOFF.md` §0.8.
- **Headless smoke run** in the 3-minute API check: the real Modrinth jars against the real build's hook table with a stand-in game: entrypoints, config screens, client commands and every bound hook run, so most runtime bugs show up before a full build.
- **Not done (required before any user jar ships):** the sandbox / origin split (game in its own origin, accounts in the launcher's, CSP). Until then the built client is a private test build. Mod content (new items, blocks, entities) and data packs still need a catalog build.

## What's here

```
src/                     verdict engine (shared front-end, runs in browsers and Node 22+, no runtime deps)
  zip.ts jar.ts          defensive jar reader (bombs, traversal, duplicates, nesting limits; lenient fabric.mod.json)
  classfile.ts mixin.ts  class-file parser, mixin reader -> injectors, targets, census rows
  scan.ts                verdict rules (specs/scan-rules.md)
src/runtime/             live engine (C2)
  interp.ts classlib.ts  JVM bytecode interpreter + whitelisted Java library, with watchdog budgets
  runtime.ts             ModRuntime: load jar -> bind mixins to hooks -> fire; strikes, frame budget, safe mode
  hooktable.ts handles.ts hook table format, handle-based bridge and hook glue
src/hookgen/             build-time hook generator: class rewriter + generated Java glue (tools/hookgen.ts)
src/web/                 page runtime: loads jars into a running client, drag-and-drop panel (tools/web-inject.mjs)
mods/                    our own test mods for the real 26.2 game (tools/build_mods.py)
tools/real/              real 26.2 client pipeline: inputs, kit, Gradle hook step, in-game test
spikes/wasm-hooks/       toy game: vanilla Java -> hookgen -> TeaVM Wasm-GC, same game in JS, shared scenario
tools/scan.ts            scan a folder of jars
tools/census/            download top Modrinth mods, scan them, compute the hook set cover
specs/                   verdict report, name map / hook table, cache key, scan rules
docs/                    RUNTIME.md (design + measurements), PERMISSIONS.md
test/                    node:test suites; fixture jars compiled with javac from test/fixtures/java
```

## Run

Node 22+ and a JDK 21+ (`javac`/`java` for the bytecode tests). `npm install` once.

```
npm test                       # 91 tests: parser, scanner, interpreter vs real JVM, class rewriter + hookgen on the JVM, live runtime scenario
npm run typecheck
npm run scan -- ./jars ./out   # verdicts for a folder of jars
npm run fixtures               # rebuild test jars + JVM reference output (needs a JDK 21)
npm run browser-check          # scanner in headless Chromium (needs esbuild + playwright)
```

The Wasm spike and the census run in GitHub Actions and publish their results to branches:

| Workflow | Publishes to | What |
|---|---|---|
| `ci` | — | typecheck + tests on every push |
| `wasm-spike` | `spike-results` | vanilla toy game → hookgen → TeaVM, runs the live-mod scenario on it (exports and self-installed functions), then in headless Chromium with the page runtime |
| `real-client` | `real-results` | real 26.2 client from o_xer's kit with generated hooks, our test mods (and the generated feature test mod) loaded live in headless Chromium with real Modrinth mods (text report + small images only) |
| `api-check` | `api-results` | 3 minutes, no client build: the real 26.2 API, our UI compiled against it, a preview of the hook list, and the headless smoke run of real mods |
| `census` | `census-results` | top 200 client-side Fabric 26.2 mods from Modrinth → verdicts, blocker stats, roadmap, hook set cover (reports only, never jars) |

## Key results so far

- Interpreter output matches OpenJDK 21 on 43 conformance methods (overflow, float formatting, exceptions, enums, lambdas, records, ...).
- On TeaVM Wasm-GC: an unused hook site costs ~0.06 ns per call; an active hook costs ~480 ns to cross into JS. Real jars bind and run with `@Inject`, `@WrapOperation`, `@Redirect`, `@ModifyArg(s)`, `@ModifyVariable`, `@ModifyExpressionValue`, `@WrapWithCondition`, `@ModifyConstant`, `@WrapMethod`, `@Overwrite`, accessors/invokers and added interfaces, and hostile jars (endless loop, memory flood, reflection, uncaught exception) are disabled after 3 strikes without stopping the game.
- Census of 200 real mods: see the `census-results` branch (`README.md` there). The honest headline: most real mods need features beyond `@Inject`, so the roadmap is driven by that data.

## Rules

Our own code only; nothing copied from other clients. No Minecraft code or assets in this repo (see `.gitignore`). Permissions we rely on are recorded in [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md). Not affiliated with Mojang or Microsoft. MIT licensed.
