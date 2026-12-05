# Live runtime (C2: Wasm base + hooks), v0.4 beta

How a dropped-in `.jar` runs in a game that was compiled ahead of time, with no rebuild.

```
player drops jar ─► scanBytes()  (verdict in ms, nothing from the jar runs)
                      │ WORKS / WORKS_WITH_LIMITS
                      ▼
                 ModRuntime.addJar()
                   ├─ load classes into a per-mod Interp (bytecode interpreter)
                   ├─ bind @Inject / @ModifyReturnValue to compiled hook ids (matchHooks)
                   ├─ run Fabric entrypoints (main, then client)
                   └─ onHooksChanged → game flips Hooks.ON[id]
game frame ─► hook site:  if (Hooks.ON[id]) fire*(id, handle, args...)   ← costs ~0 when off
                      ▼
                 ModRuntime.fire / fireCall / fireConst / fireArg / fireMethod
                   → handlers in Mixin order → cancel / new value / new args / replaced call
                   (a failing handler is struck and the vanilla behaviour runs instead)
                      │ mod code calls the game
                      ▼
                 Bridge (exported game functions, integer handles) ─► game
```

## Hook generator (build time)

`tools/hookgen.ts` turns compiled vanilla game classes + `hooks.decl.json` into a hooked build, so nobody hand-writes hook sites:

```
vanilla .class files + hooks.decl.json
      │  tools/hookgen.ts (src/hookgen/)
      ├─ hooked method M      → renamed M$vanilla (body untouched) + new branch-free M that calls Hooks.m<k>
      ├─ INVOKE hook          → that call instruction becomes invokestatic Hooks.c<id>(receiver, args)
      ├─ CONSTANT hook        → the constant load is followed by invokestatic Hooks.k<id>(value)
      ├─ bridge members       → made public, exported as Exports.b<n> / g<n> / s<n>
      └─ generated Java       → modlab.gen.{Hooks, N (JS boundary), Exports (TeaVM main class), H (handles), HookCancel}
      ▼
javac (generated Java against hooked classes) → TeaVM → Wasm-GC
```

- **No ASM, no frame recomputation.** Edits are branch-free and stack-neutral, so existing StackMapTable frames stay valid; the rewriter only moves them (and fixes branches, switch padding, exception tables, line/local tables). Proof: inserting NOPs throughout all 43 conformance methods in three layouts passes the JVM verifier with identical output, and a deliberately broken edit is rejected.
- **HEAD/RETURN/TAIL/ARG/METHOD hooks never touch the original body**: they live in the generated wrapper. Call-site cancels unwind with a preallocated `HookCancel` caught by the enclosing method's wrapper.
- **Two backends:** `teavm` (`@JSBody` natives, `@JSExport` exports) and `jvm` (a pluggable `JvmDispatch`, used by the desktop test: 26 checks with bytecode verification on).
- **Verified end to end on TeaVM 0.17 Wasm-GC:** the plain toy game (`spikes/wasm-hooks/game/`, no hook code) goes through hookgen, and all 55 live-mod scenario checks pass, using the generated `hooktable.json` and `bridge.json`.

Hookgen limits (v1):
- No hooks in constructors (`<init>`), and no call-site hooks on `invokespecial` calls (super/private).
- TAIL is treated like RETURN (fires after any return), not just the last return.
- A `catch (Throwable)` in the vanilla body around a cancelled call site would swallow `HookCancel`.
- Handles (`H`) are never freed, so every game object passed to JS stays alive. Fine for the toy, but it needs weak handles or per-frame scopes for real.
- Hook cost with generated stubs (one CI run, noisy): ~1.4 ns per call when off (vs 0.6 ns unhooked); ~1.3 µs when on with nothing bound. The handle lookup (`IdentityHashMap`) is the first thing to optimize.

## Page runtime and the real client

- `src/web/page.ts` is the page side for any hook-generated client. It defines the hook entry points (`modlab.fire*`), waits for the game to register, then loads jars via `modlab.loadJar(bytes, name)` or drag-and-drop. Jars stay in the page; nothing is uploaded. `tools/web-inject.mjs` adds it to a built web folder (or inlines it into a single-file HTML with `--inline`).
- **Self-install:** TeaVM builds made by hookgen register their game functions into `globalThis.modlab.game` (TeaVM `@JSFunctor`) the first time any hook site runs, then call `modlab.gameReady()`. So the page never has to find TeaVM's exports, whatever loader the client uses. The hook list must include something that runs early and often (we use `Minecraft.tick`), or the game never registers.
- **Name-only declarations:** a hook may name a method without its descriptor (`"method": "tick"`), an INVOKE target may be `Lowner;name`, and a bridge entry may be a bare name (all overloads and the field). They are resolved against the real classes; ambiguity is an error.
- **Real 26.2 pipeline** (`.github/workflows/real-client.yml`, `tools/real/`):
  1. Inputs: the official 26.2 client jar from Mojang (SHA-1 from the manifest; its SHA-256 matches the one the kit expects), and the kit's current Setup jar, kept as data only.
  2. Kit (`kit-from-source.sh`): the patcher CLI is built from o_xer's source (Radicle `rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj`, commit `7291975`, the last U1.1 commit). Patch bundle, U1.1 skeleton, overlay, Vineflower and fonts are unzipped from the Setup jar and accepted only if that commit records their SHA-256. Nothing unverified is executed.
  3. `create-dev` reproduces the patched project exactly as pinned (7142 Java files, final manifest `a5924750…`), in about 2.5 minutes.
  4. `hook-game.sh` runs the README's `./gradlew :game:compileJava` with our init script, so hookgen hooks the real classes in place (verified: 11,112 classes read, `Minecraft.tick()V` and `TitleScreen.extractRenderState(GuiGraphicsExtractor,IIF)V` hooked, glue compiled with Java 25).
  5. `build-client.sh` runs the kit's `build-standalone --reuse-project`, then checks that the built game classes are still hooked. The kit needs a build budget of at least 10 GiB of RAM, so this step needs a 16 GB runner (public repo).
  6. Our test mods are compiled against the official jar, then `ingame-test.mjs` loads them live in headless Chromium.
  - **First real result (run 46941394267, commit ad8006d):** on a 4-CPU/16 GB runner, `build-standalone` built the hooked client in 28 minutes. In Chromium (SwiftShader WebGL2) the game booted, self-registered with the page runtime 11 s after load, `hello.jar` loaded live as WORKS, and its `@Inject(HEAD)` on `Minecraft.tick` logged every 20 ticks for a minute (20 ticks/s), with no strikes. The title-screen mod bound correctly, but the title screen never showed: first launch opens Eaglercraft's Edit Profile screen. The test now clicks past it.
  - **First full pass (run 46949579281, commit d000b01): 9/9 checks.** Build 40 min. Both jars loaded live as WORKS. The tick mod ran inside `Minecraft.tick`, and the title mod's `@Inject(TAIL)` on `TitleScreen.extractRenderState` drew its text with `GuiGraphicsExtractor.text` through the bridge. Proof on screen: 3537 text-coloured pixels in the corner with the mod on, 0 with it switched off live. No strikes.
- **Built-in Mods menu** (`tools/real/ui-src/livemods/ui`, compiled into the client through Java hooks on `TitleScreen.init` / `PauseScreen.init`): a Mods button on the title and pause screens, a mod list with details (name, version, verdict, authors, description, reason) with Enable/Disable and Remove, and an Import Mods screen (Available / Enabled, resource-pack style). Imported jars are saved on the device (IndexedDB) and load again on the next visit. Compiles against the real 26.2 classes; in-game screenshots pending (run 6e255bd never reached the title screen: a new Eaglercraft "default username" prompt; the test now clicks through it).
- **Mod assets** (`ModResources.java`): one resource pack on top of the others serves `assets/` of the saved, enabled jars (textures, models, sounds, translations), added by a Java hook on `PackRepository.openAllSelected` that replaces its return value. Turning a mod with assets on or off reloads resources. Data packs (`data/`) still don't load: the integrated server runs in a worker.
- **Fabric API, Live Mods edition** (`src/runtime/fabric.ts`, clean-room from the public API surface): events (`EventFactory`, `Event.register/invoker`), `ClientTickEvents` (client and level ticks), `ClientLifecycleEvents`, `ItemTooltipCallback` (fired after `ItemStack.getTooltipLines`; mods add lines to the game's own list), `ScreenEvents.BEFORE_INIT/AFTER_INIT` (around `Screen.init`) with `Screens.getWidgets/getClient/getTextRenderer`, HUD elements (`HudElementRegistry.addFirst/addLast/attach*`, `HudRenderCallback`, drawn around `Hud.extractRenderState`). Fabric Loader: `getModContainer`, `getAllMods`, mod metadata, the mod's own entrypoint containers, `invokeEntrypoints`, `VersionPredicate`, config and game folders. Accepted but without effect here (limits): server-side events, commands (server and client), networking, `ClientTooltipComponentCallback`, creative-tab events, resource reload listeners (v0 and v1), content registries (compostables, oxidizing, strippables, dynamic registries, argument types, recipes, attachments, biome modifications, particles, block entity types, transfer API), `KeyMappingHelper` (a `KeyMapping` works anyway; it isn't listed in Controls).
- **Mod storage** (`src/runtime/vfs.ts`): what mods see as files is a small folder tree in the page (`/` game folder, `/config`), saved per device in IndexedDB, never the device's disk. `java.nio.file` Path/Paths/Files, `java.io` File, readers, writers and streams work over it. Paths can't leave its root. 1 MiB a file, 8 MiB and 512 files in all; going over is an `IOException`.
- **Dependencies:** mods loaded live count as installed for other mods. A jar turned away only because a mod it needs is missing loads itself as soon as that mod loads, so import order doesn't matter. CI fetches each Modrinth mod with its required dependencies (SHA-512 checked).
- **Game-owned collections:** the hook list's `jdk` section bridges `java.util` methods (List, Map, Iterator, Set, Optional) and `Object.toString/equals/hashCode` on game objects, so mod code can add a line to the game's tooltip list or iterate a game map.
- **Values that cross to the game:** strings, boxed numbers, arrays, mod collections (copied) and, since session 3 part 4, `Optional`s (a game `Optional` around the converted value, `lmOpt`; game `Optional`s come back as mod ones). A game `ClassCastException` (TeaVM keeps no message) is reported with the classes the page handed over.
- **When a mod's setup fails:** a strike in its entrypoint leaves it running, but its hooks that replace or change a game call (redirect, wrap, modify, overwrite) are switched off and the game makes its own calls, since objects the mod would hand the game may never have been made (Puzzle, run 47451603696). Setup stopped by a safety block, or by items/blocks the game's closed registries refuse, turns the mod off with a plain reason. Players see plain words (`src/runtime/words.ts`), with the technical reason as a details line.
- **Constructor hooks:** `@Inject` at TAIL/RETURN of a constructor becomes a call to `Hooks.t<k>(this, args)` right before each `return` in it (constructors can't be renamed like methods). Mixin's `"<init>"` means every constructor, so the build hooks each one. HEAD of a constructor (before `super(...)`) isn't hookable yet.
- **Argument hooks:** `@ModifyVariable` at HEAD changing a parameter (e.g. mods that swap the screen passed to `Gui.setScreen` for their own) becomes an ARG hook on the first parameter of that type.
- **Call-site hooks for real mods:** `@Inject`/`@Redirect`/`@WrapOperation`/`@ModifyArg`... at `INVOKE` and `@Inject` at `INVOKE_STRING` (the call right after a given string constant) become hooks in the build (first call site when the mod gives no ordinal).
- **Mods' own classes on game types: peers** (`src/hookgen/peers.ts`, `src/runtime/peers.ts`). For each game class mods extend (a `Screen`, a widget, a list entry) and each interface they implement or pass lambdas as (`Button.OnPress`, `Runnable`, `Consumer`...), the build compiles one subclass, `modlab.gen.P<n>`. When mod code runs `super(...)` into a game class, the page makes that peer and ties it to the mod object. Every overridable method of the peer checks a per-object mask: methods the mod's class implements call the mod's code (same budgets and strikes as hooks; a failing or switched-off mod falls back to the game's own code); the rest run the game's code. Mod code reaches inherited methods and protected fields through the peer's `super` helpers. The game only ever holds an ordinary subclass instance, and when it hands one back (`mc.screen`) mod code gets its own object. Which peers a client has: a base list in the hook list, every game supertype the mods in `tools/real/mods.txt` use, and every functional game interface a bridged method takes. `GAME_SUBCLASS` is a limit only for game classes the client has no peer for.
- **Mods' settings screens:** the Mods menu shows **Config** for mods whose Mod Menu entrypoint overrides `getModConfigScreenFactory` (JamLib's only provides screens for other mods, so it has none): `getModConfigScreenFactory().create(parent)` runs live and the game shows the mod's screen.
- 26.2 API names differ from 1.21: `GuiGraphics` is `GuiGraphicsExtractor` (`drawString` is `text`), and `Screen.render` is `extractRenderState`.

## Pieces

| File | What it does |
|---|---|
| `src/runtime/interp.ts` | JVM bytecode interpreter (v0 back-end). Budgets per call: instructions (2M: a big config screen's init can take ~1M), call depth (200), allocation (32 MiB), array length. Engine errors (`HostError`) can't be caught by mod code. |
| `src/runtime/classlib.ts` | The only Java library mod code can use: strings (with Java regex `replaceAll`/`split`/`matches`), boxing, Math, StringBuilder, ArrayList/HashMap, Optional, exceptions, enums, lambdas, `System.out`. Reflection, threads, processes (`Runtime.exec`, `Process*`: a mod that only references them loads; reaching them is a `SECURITY` strike, no process starts), sockets and `System.exit` are blocked (`SECURITY`); files go to the mod storage. |
| `src/runtime/jutil.ts` | More of java.util/java.lang, chosen from what real mods call: streams and collectors (eager), HashSet/LinkedHashSet/TreeSet, TreeMap order, deques, Collections/Arrays/Objects, Comparator factories (also default methods on mod lambdas, and mod classes implementing functional interfaces), Character and number helpers, `String.format`, regex `Pattern`/`Matcher`, UUID, charsets. `tools/mod-refs.ts` lists the java calls real mods make that the class library still lacks. |
| `src/runtime/vfs.ts` | Mod storage: the files mods see (config folder), held by the page. |
| `src/runtime/fabric.ts` | Fabric API / Fabric Loader, Live Mods edition. |
| `src/runtime/runtime.ts` | `ModRuntime`: load, bind, fire, strikes (3 → disabled), per-frame time budget, safe mode, live enable/disable, entrypoints, `@Redirect`/`@Overwrite` conflict detection. Handler shapes are checked at load, so a bad handler is a rejection, not a mid-frame crash. |
| `src/runtime/hooktable.ts` | Hook table format + `matchHooks()`, shared with the scanner's `NO_HOOK` rule so "scans clean" ⇒ "binds". |
| `src/runtime/handles.ts` | Handle-based bridge and hook glue. The game only ever passes integer handles to JS. |
| `spikes/wasm-hooks/` | Toy game (Java → TeaVM Wasm-GC) with hook sites, the same game in JS, and the shared end-to-end scenario. |

## Verified

- **Interpreter correctness:** 54 conformance methods (t44–t54 cover streams, collectors, sets, deques, TreeMap, Collections/Arrays, regex, `String.format`, UUID, comparators) (int/long overflow, float formatting, NaN rules, casts, string switch, exceptions + finally, inheritance and default methods, enums, lambdas and method refs, boxing caches, static init order, collections, records) produce output identical to OpenJDK 21. See `test/conformance.test.ts`.
- **End to end on TeaVM 0.17.0 Wasm-GC** (GitHub Actions, Node 22): every scenario check passes (55 as of v0.3) with real javac-compiled mod jars:
  - `@Inject` HEAD (cancellable) and TAIL, `@ModifyReturnValue`, `@Accessor` get, `@Invoker`, mixin-added fields, mixin statics, Fabric client entrypoint.
  - A mixin that makes the game's `Gui` implement a mod interface ("duck interface"), used via `instanceof` and a default method.
  - A mod calling back into the game, which fires another mod's hook (re-entrancy).
  - Turning a mod off mid-game restores vanilla behaviour immediately.
  - **v0.3, every mixin kind below, each alone and five composed on one method:** `@WrapOperation` (calling the original twice), `@Redirect` (with captured enclosing args), `@ModifyArg`, `@ModifyArgs`, `@ModifyVariable` at HEAD, `@ModifyExpressionValue`, `@WrapWithCondition`, `@Inject` before/after a call (with cancel), `@ModifyConstant`, `@WrapMethod`, `@Overwrite`, and `@WrapMethod` around an `@Overwrite`. A second `@Redirect` on the same call is rejected as a conflict, and a crashing `@WrapOperation` falls back to the vanilla call until it's disabled.
  - Hostile handlers are each disabled after 3 strikes while the game keeps rendering: endless loop (`BUDGET`), uncaught exception (`UNCAUGHT`), memory flood (`ALLOC`), reflection (`SECURITY`).
  - Jars the live engine can't run are rejected before any of their code runs.
- **Hook cost, Wasm-GC (TeaVM 0.17.0, Node 22, GitHub runner):**

  | | ns per call |
  |---|---|
  | no hook site | 0.36–0.90 |
  | hook site, off | 0.84–0.96 |
  | hook site, on, nothing bound (Wasm → JS → Wasm) | ~460–480 |

  Ranges are across two CI runs (micro-benchmarks on shared runners are noisy). An unused hook costs well under 1 ns. An *active* hook pays ~0.5 µs to cross into JS before any mod code runs, so at the 1 ms/frame budget that's roughly 2,000 active hook calls per frame. Hooks on per-entity or per-block paths need a cheaper path (see "Next").
- **Interpreter speed:** roughly 9M bytecode instructions/s on Node 22. That's fine for light handlers (goodmod: ~9 µs per call) but too slow for heavy per-frame logic. The worst case for an endless loop is ~27 ms per strike.

## Beta features (v0.4)

- **Mixin config plugins:** a config's `plugin` class runs as mod code at load (`onLoad`, `getRefMapperConfig`, `getMixins`, `shouldApplyMixin`), so the mixins it turns off stay off. `preApply`/`postApply` get no ASM class tree (there is none here): plugins with real code there are a `MIXIN_PLUGIN` limit.
- **More hook positions:** `@At("FIELD")` (field reads and writes, `opcode` honoured), `@At("NEW")`, `@At("INVOKE_ASSIGN")`, `@ModifyVariable` at `STORE` and `LOAD`. All become call-site hooks in the build (`Hooks.c<id>`): a field read is a call returning the value, a write a call taking it, `new` a call returning the object.
- **Local capture:** `@Local` (by type, ordinal, index or name), `@Inject(locals = CAPTURE_*)`, `@ModifyVariable` by name or ordinal. The build reads locals from the official jar's `LocalVariableTable` and, for unnamed slots, from the method's stack-map frames; each hook passes the locals its mods asked for.
- **Kotlin mods:** the `kotlin` language adapter (`object` declarations, top-level functions, classes) plus the Kotlin standard library through fabric-language-kotlin loaded as a mod. The class library covers what Kotlin's runtime reaches (collections through JDK interfaces, intrinsics, `ThreadLocal`, locks).
- **Mod objects as plain `Object`:** a mod object passed where the game takes `Object` gets a plain peer (`java/lang/Object`), so it survives a trip through the game and comes back as itself.
- **Reflection on a mod's own classes:** annotations (with defaults), fields, methods, constructors, generic field types, `getEnumConstants`, `isAnnotationPresent`; `Gson` `toJson`/`fromJson` on mod objects; `ServiceLoader` from `META-INF/services`. `Class` objects are unique per class, so they work as map keys. Game and Java classes stay out of reach: reflection on them is a `SECURITY` strike. `java.lang.reflect.Array` works (it only makes and reads arrays).
- **Client commands:** Fabric's `ClientCommandRegistrationCallback` runs at the first chat command; commands typed in chat that a mod registered run through Brigadier in the page, with errors shown in chat. Other commands go to the server as before.
- **Extendable access wideners:** for the mods the client is built for, the build removes `final` from the classes and methods their wideners mark `extendable`, so their subclasses get peers.
- **Fabric API additions** (from the census gap table): custom values in `fabric.mod.json`, contact info, licence, icon, `TriState`, `SemanticVersion`/`Version.parse`, mod origins, the object share, packet senders. Gameplay and server events (block break, use item/block/entity, loot tables, server player events) and content registries (renderers, model layers, colours, tags, menus) are accepted with no effect and reported as `FABRIC_LIMITED`.
- **Values across the bridge:** strings and boxed numbers where the game takes or returns `Object` (a game `List<String>` gives strings back), arrays both ways (varargs such as `Component.translatable(key, args...)`, `values()` of game enums) and mod `List`/`Set`/`Map` objects where the game takes a collection (a game copy). Game exceptions reach mod code as Java exceptions it can catch, naming the game member that threw; registering content in the game's frozen registries gives the value back unregistered.
- **Locals in Eaglercraft's patched classes:** the client compiles patched sources, where a method can have extra locals and other slots than the official bytecode mods were written against. The build reads the official classes' local variable tables and records, per hook site, the official locals in scope; the build and the runtime then match `@Local(index/ordinal)`, locals capture and `@ModifyVariable` locals by name. Unnamed locals (a for-each loop's iterator) come from the official method's stack-map frames and line up in order.
- **`@Inject` handlers that take only the `CallbackInfo`** (leaving out the target's arguments, as Mixin allows).
- **Shadows and accessors are bridged:** every `@Shadow` field and method and every `@Accessor`/`@Invoker` target of the mods the client is built for is in the build's bridge (before, shadows listed as `Lowner;.member` were silently skipped).
- **Lambdas run in the mod that made them:** a lambda one mod hands another (a config library calling a mod's callback) runs in its own mod's interpreter, with that mod's classes and budgets.
- **Batch loading:** several jars imported together (and the saved mods at start) load like Fabric starts a game: every mod is in before any entrypoint runs, so optional integrations see each other (AppleSkin's Cloth Config screen).
- **Pattern-matching switches** (`SwitchBootstraps.typeSwitch`/`enumSwitch`: type patterns, guards, record patterns, enum and string labels; Kotlin 2 `when` compiles to these) and **lazy streams** (stages run element by element as in Java; `findFirst`, `anyMatch`, `limit`... stop early, so side effects match the JVM).
- **More Java:** mod classes extending concrete collections (`HashMap`, `ArrayList`, `IdentityHashMap`...; double-brace initialization), default methods of a mod's own functional interfaces on its lambdas, `java.util.logging`, `Class.getPackage`, threads (a started thread's task runs at once on the game thread; `Executors.defaultThreadFactory`), locks, `ThreadLocal`, `DecimalFormat` (exact HALF_EVEN), `Duration`, `Instant`, `URI`/`URL` as values, `Abstract*` collections extended by mod classes, `Vector`/`Stack`, more collectors, stack traces in error reports.
- **Values handed back to the game are checked** (`handles.ts` `hookGlue`, `checkedRaw`; `runtime.ts` `toGame`): what a handler returns (a `@ModifyVariable`/ARG list, a `@ModifyReturnValue`, a cancelled call site's return value, arguments a wrapper passes to the original call) is converted with the interpreter of the mod that made it, and must come out as a raw value the generated code reads (a handle, a string, a number). Anything else strikes that mod and the game gets its own value back. Before (run 47264063504), Iceberg's `new ArrayList<>(tooltipLines)` reached the game as a page object, the game read a null list and screen rendering threw (§8.0 of the handoff); fixed and confirmed in run 47270902382. Peers' return values go through the same check.
- **`Object` methods on game objects:** `getClass()` answers on the page (the runtime class when the build has `lmClassOf`, else the reference's declared type), `equals/hashCode/toString` go to the game when the build bridges them and are identity-based otherwise (Controlling, Paginated Advancements: confirmed in run 47270902382).
- **Game-side instanceof** (javagen `lmIsA`/`lmClassOf`, in builds after commit 750eac8; not yet in a finished real build): `instanceof` and casts on game objects answer from the game, and a game object of the wrong type is refused on the page before the game casts it (a Wasm trap otherwise).
- **Split call sites** (full builds from `b132981`): a call-site hook whose live handlers only inject before/after the call or change its value lets the game make the call itself in Java, between two page calls (`Hooks.SPLIT`, `N.p<id>`/`N.q<id>`, `fireCallPre/Post`). Game calls that suspend (TeaVM async: the server worker, IndexedDB — starting a world, disconnecting) can't be paused through a JS frame; made from the page, they returned nothing and the game trapped. Wrappers, redirects and argument changes still make the call from the page (limit).
- **Deferred game calls** (full builds from `cab34cd`, ui-src `Deferred.java`): screen changes and disconnects that mod code asks for (`Gui.setScreen`, `Minecraft.setScreenAndShow`, `disconnectWith*`) are queued by the page and run by Java at the start of the next `Minecraft.tick`, never under a JS frame (they can make the game wait). `mc.screen` changes a tick later, as with `mc.execute`.
- **`@ModifyVariable` at a call, after a call's assignment, at a field access, at a return** (VAR hooks): the local is loaded, passed through the hook and stored back right before the instruction (after the store for `INVOKE_ASSIGN`), as Mixin does — values already on the stack keep theirs. **`@ModifyConstant` and `@ModifyExpressionValue` at `CONSTANT`** now reach the build for real mods (constant specs travel through the census keys and `decl-from-refs`).
- **Content classes:** mods' `Item` and `MobEffect` subclasses get peers, so content mods' entrypoints run on; the game's registries are frozen, so their items and effects stay unregistered (limit).
- **Hookgen at scale:** types in hooked methods' and call targets' descriptors are opened up (private nested types), hook helpers declare `throws Throwable` (hooked methods with checked exceptions), and a hook javac still rejects is dropped and the build retries (`/*@hooks*/` markers → `hook:<id>`), so one odd mod can't fail a build.
- **MixinExtras expressions, a subset** (`src/mixinexpr.ts`, built from the public "Expression Language" wiki page): `@At("MIXINEXTRAS:EXPRESSION")` with `@Definition`/`@Expression` is lowered to a plain point when the targeted node is a call, a field read or write, `new`, a literal, or a local (`@Definition(local = @Local(...))`: LOAD/STORE). `@ModifyExpressionValue` on a call's argument becomes `@ModifyArg`; on `return @(?)`, `@ModifyReturnValue`. The rest of the expression (the receiver, the call around the target) is not matched: such points are **unique-only** (hookgen keeps them only where that site is the method's one such site, so the context can't pick another). Comparisons, casts, operators, method references and several targets are not lowered (the census lists why).
- **`@Inject` at CTOR_HEAD** (right after the constructor's `super()`/`this()` call: fields set by initializers may not be set yet) and **at CONSTANT** (runs before the constant is used; a cancel there can't return from the game method and is ignored, logged).
- **Overloads:** a selector without a descriptor binds to the overload its handler's parameters fit (an `@Inject` handler that takes the arguments, a `@ModifyReturnValue` of that return type); the build hooks every overload at HEAD/RETURN/TAIL.
- **`LocalRef` parameters** (MixinExtras): reads work (`LocalRef<T>`'s type from the handler's generic signature); a write is seen by the handler but doesn't reach the game's local (limit, logged once per window).
- **Java library, batch from real mods' calls** (`jextra.ts`; outputs compared with the JVM in `test/jdk-extra.test.ts`): `BigDecimal` (exact; rounding modes; `valueOf(double)` as Java's `Double.toString`), weak/soft references (strong holders), `TimeUnit`, `Date`/`TimeZone`/`Calendar`/`SimpleDateFormat` (fixed offsets and the browser's zones through `Intl`), `MessageDigest` MD5/SHA-1/SHA-256, heap `ByteBuffer`/`ByteOrder`, `java.awt.Color` as a value, field updaters on a mod's own classes (Kotlin coroutines; game and JDK classes refused), concurrent queues and sets, `File.renameTo`/`lastModified`/filtered listings in mod storage, `Pattern.split` with a limit. GLFW `glfwGetKeyName` (US layout).
- **Diagnostics:** the page keeps the last 40 calls between the game and the mods (hooks fired, bridge and peer calls, with what they returned) and prints them on the first page error (`modlab.callTrace()`); `globalThis.__lmHookOff = [ids]` keeps chosen hooks off (bisecting a mod's hooks). A mod's log is rate-limited: the same line at most 20 times per 10 s, at most 300 lines shown per 10 s, then one summary line.
- **Headless smoke run** (`tools/real/headless-run.ts`, in the API check): loads the real Modrinth jars against the real build's hook table with a stand-in game, fires every bound hook, opens config screens and registers client commands, and prints each mod's failures, so most runtime bugs show up in 3 minutes instead of a 20–55 minute client build.

## Not done / known limits

- Not live yet: `@Slice`, `@Share`, `@At("JUMP")`, hooks on `invokespecial` calls, HEAD of constructors (CTOR_HEAD is), expressions whose target is an operation, cast or method reference, `LocalRef` writes.
- Mixin config plugins: `preApply`/`postApply` don't run (no ASM tree).
- Call-site ordering across different injector types follows a fixed order (inject-before → receiver → args → condition → wrap/redirect → expression → inject-after). Real Mixin orders by application; edge cases with several kinds on one call from different mods may differ.
- A failing `@WrapOperation`/`@WrapMethod` that already ran the original gives the game that result; one that failed before calling it falls back to calling it (fixed in this session; before, the original could run twice).
- Data packs inside jars (`data/`: recipes, tags, worldgen, loot) don't load; assets do (see Mod assets). New items, blocks and entities need the server's registries, so mods adding them need a catalog build.
- Fabric API: server-side and gameplay events don't fire (the integrated server runs in a worker). Fabric API beyond what's listed is reported by the scanner (`FABRIC_API_MEMBER`). Game objects are constructed from mod code only through bridged constructors in the build.
- Mod classes extending game classes need a peer in the build (see Peers). Peers don't route methods with `long` values to mod code, and `equals/hashCode/toString` overrides aren't seen by the game. Peers exist for client-side game types, Java and library functional interfaces (Guava, fastutil, DataFixerUpper `FunctionN`) and `StringRepresentable`; mod items, blocks, mob effects and network payloads need a catalog build.
- A mod switched off (by the player or after 3 strikes) while the game still holds its callbacks (the sliders of its open settings screen) gives the game empty values there. The client build doesn't check casts (TeaVM's non-strict Wasm-GC), so a wrong value the game casts traps instead of throwing, and a trap in the middle of game code can leave the game stuck (run 47231431994: Ping Wheel's settings screen after it was struck out). Mod objects handed to the game are checked against the expected type on the page side first; game objects passed back are checked too once the build has `lmIsA` (from commit 750eac8). Run 47270902382 had no trap at all.
- One thread: background tasks run at once on the game thread; scheduled and repeating tasks don't run. A background thread that waits a second time (`sleep`, `LockSupport.park`: a watcher loop) stops there.
- HashMap iteration order is insertion order, not Java's. `==` on two equal but separately built strings is true here, false in Java.
- Mixin-added fields on game objects live in a side table, freed only when the game calls `forget(handle)`.
- Time spent in a nested hook counts for both the outer and inner mod's frame budget.
- The interpreter runs on the main thread by design (handlers must change values mid-frame). **The sandbox / origin split (game in its own origin, accounts in the launcher's, CSP) is still to do and is required before any user jar ships.** Until then the built client is a test build only.

## Census of 200 real mods (Modrinth, top client-side Fabric 26.2, run 2026-12-02)

Full tables are on the `census-results` branch. Assumes Fabric API and every census mod are available.

| Engine level | Live-capable mods | % of downloads | Hooks to cover all of them |
|---|---|---|---|
| v0.2 | 26 | 12.1% | 27 |
| v0.3: call sites, constants, HEAD args, whole methods | 48 | 18.9% | 233 |
| **v0.4 beta (now): + mixin config plugins, FIELD/NEW/INVOKE_ASSIGN/STORE/LOAD, locals capture, Kotlin, client commands, extendable wideners, more Fabric API** | **110** | **53.2%** | 1,353 |
| + every remaining mixin feature (`@Slice`, `@Share`, JUMP, ...) | 132 | 65.8% | 2,395 |

(Census run for commit c0b10a3 on the `census-results` branch; v0.2/v0.3 rows from the run of 2026-12-02.) Two scanner fixes moved the most: Fabric API module ids (`fabric-resource-loader-v0`...) count as installed with Fabric API, and Fabric API modules a mod bundles (jar-in-jar, as Mod Menu does) aren't judged as the mod's own code.

Still blocked: Fabric API parts not provided live (37 mods; the only blocker for 28: mostly the rendering API's meshes and quads, render-state data keys, client tags), dependencies outside the census (14), native code (~25 across rules), runtime class definition (7), Vulkan (5).

The first census also found scanner bugs, now fixed: 4 top mods were wrongly rejected over raw newlines in `fabric.mod.json`, and resource-only jars scored WORKS (now `RESOURCES`, limit).

## Next

1. Point hookgen at a real 26.2 build: feed it the decompile-free class files from the patcher output plus a `hooks.decl.json` built from the census `hooks.candidate.json` (method descriptors resolved against the real classes). Expect the limits above to show up first: constructors (`Minecraft.<init>` is the #1 census target) need inline insertion.
2. Cheaper active hooks: per-hook typed glue (no handle-ref lookups), batch per-frame hooks, or fire only when a bound mod's handler set changed.
3. Translator v1 (bytecode → JS functions, cached by jar hash) for heavy mods. The interpreter stays as the reference.
4. Fabric API layer (events, keybinds, HUD callbacks) as catalog build #1.
5. Sandbox: game in a cross-origin iframe, accounts in the launcher origin, CSP. Evil-mod tests already exist and must keep passing.
