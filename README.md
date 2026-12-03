# Eaglercraft-Live-Mods

Live Fabric mods for a browser Minecraft 26.2 client: drop in a `.jar`, no rebuild.

Every jar gets a verdict first (WORKS / WORKS_WITH_LIMITS / NEEDS_CATALOG_BUILD / NOT_SUPPORTED, with reasons) **without running anything from it**. Jars that can run live are loaded into a sandboxed bytecode interpreter and bound to hook points compiled into the game (the C2 design: Wasm base + hooks). Bad mods are struck and disabled while the game keeps running.

Status (2026-12-03):

- **Verified in the real game** (o_xer's Eaglercraft 26.2 kit, hook-generated and built in CI, headless Chromium): our test jars load live without a rebuild, run inside `Minecraft.tick` and draw on the title screen, and switch off and on live. The **built-in Mods menu** works: a Mods button on the title and pause screens, a mod list with details, and an Import Mods screen (Available / Enabled). Imported jars stay on the device (IndexedDB). See [`docs/RUNTIME.md`](docs/RUNTIME.md).
- **Mods with their own menus** (peers): mod classes can extend game classes (screens, widgets, lists, list entries) and hand lambdas to the game (button callbacks, `Minecraft.execute`). The build compiles a real subclass for each, and the mod's code drives it. The Mods menu has a **Config** button for mods with a Mod Menu integration. In the real game (run 35f6657) Mouse Tweaks' own settings screen opens live. Cloth Config's screens (behind many mods' settings) get partway: each run got further, and they now stop at mod objects handed to the game as plain `Object`.
- **Real Modrinth mods** (42 mods in `tools/real/mods.txt`, run 35f6657): **14 real mods running in the real game**: AppleSkin, Better Advancements, Cloth Config, Explorer's Compass, Gamma Utils, Mouse Tweaks, Nature's Compass, Placeholder API, Prickle, AttributeFix, Searchables, a config library, Durability Tooltip and YOSBR. Mods that wait for a library load by themselves once it's in. The rest are blocked by game code that isn't in 26.2 (version mismatches), JVM internals, unsupported injection points or local capture (`@Local`), or reflection (AutoConfig's annotations). Mods with blockers no hook list fixes are left out of the client build (`tools/real/build-skip.txt`) but still tested. Nothing has been checked inside a world yet: the test reaches "Starting Integrated Server" but not the world in 8 minutes.
- Live runtime: Fabric API / Loader (Live Mods edition: screen events, HUD elements, level ticks, Mod Menu config screens; commands and content registries accepted without effect), constructor and argument hooks, mod storage for config files, library mods shared between mods, game libraries bridged, a larger Java class library (checked against OpenJDK 21), mod assets through a built-in resource pack.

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
npm test                       # 55 tests: parser, scanner, interpreter vs real JVM, class rewriter + hookgen on the JVM, live runtime scenario (55 checks)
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
| `real-client` | `real-results` | real 26.2 client from o_xer's kit with generated hooks, our test mods loaded live in headless Chromium (text report + small images only) |
| `census` | `census-results` | top 200 client-side Fabric 26.2 mods from Modrinth → verdicts, blocker stats, roadmap, hook set cover (reports only, never jars) |

## Key results so far

- Interpreter output matches OpenJDK 21 on 43 conformance methods (overflow, float formatting, exceptions, enums, lambdas, records, ...).
- On TeaVM Wasm-GC: an unused hook site costs ~0.06 ns per call; an active hook costs ~480 ns to cross into JS. Real jars bind and run with `@Inject`, `@WrapOperation`, `@Redirect`, `@ModifyArg(s)`, `@ModifyVariable`, `@ModifyExpressionValue`, `@WrapWithCondition`, `@ModifyConstant`, `@WrapMethod`, `@Overwrite`, accessors/invokers and added interfaces, and hostile jars (endless loop, memory flood, reflection, uncaught exception) are disabled after 3 strikes without stopping the game.
- Census of 200 real mods: see the `census-results` branch (`README.md` there). The honest headline: most real mods need features beyond `@Inject`, so the roadmap is driven by that data.

## Rules

Our own code only; nothing copied from other clients. No Minecraft code or assets in this repo (see `.gitignore`). Permissions we rely on are recorded in [`docs/PERMISSIONS.md`](docs/PERMISSIONS.md). Not affiliated with Mojang or Microsoft. MIT licensed.
