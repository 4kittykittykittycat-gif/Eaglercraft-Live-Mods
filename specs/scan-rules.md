# Spec: Verdict engine static scan rules

Status: v1, implemented in `src/scan.ts`. Every rule id here exists in code and the reverse. Severities map to verdicts as in `verdict-report.md`.

**Engine capabilities** (`EngineCaps`) decide which mixin features count as live-supported. `CAPS_STAGE1` = `@Inject` at HEAD/RETURN/TAIL (with cancel), `@ModifyReturnValue`, accessors, invokers, added fields and methods (via side tables). Raising caps flips verdicts with no rule changes, and bumps `engineVersion`.

## Jar-level

| Rule | Severity | Trigger | Notes |
|---|---|---|---|
| `JAR_REJECTED` | unsupported | Zip unreadable or over a limit (size, entries, traversal names, duplicates, zip64, nesting) | Hostile-input guard. Limits are in `DEFAULT_JAR_LIMITS`. |
| `CLASS_UNREADABLE` | unsupported | A class fails to parse, is over 4 MiB, has an unsupported version (>69 = Java 25), or a zip bomb | |
| `JAR_PROBLEM` | limit | Listed mixin config or nested jar missing or broken | |
| `NOT_FABRIC` | unsupported | No `fabric.mod.json` (Forge, NeoForge, Quilt or unknown detected) | Alternative: find the Fabric build. |
| `SERVER_ONLY` | unsupported | `environment: "server"` | |
| `MC_VERSION` | unsupported | `depends.minecraft` excludes the client's version | Fabric-style predicates, subset (`src/version.ts`). |
| `MC_VERSION_UNKNOWN` | info | Predicate we can't evaluate | Never guesses. |
| `MISSING_DEPENDENCY` | catalog | A required mod id isn't provided by the client or a nested jar | `providedMods` comes from the client build. |
| `DEPENDENCY_VERSION` | limit | Provided, but the version doesn't match | |
| `LANGUAGE_ADAPTER` | catalog | Entrypoint uses an adapter the runtime doesn't provide (`default` and `kotlin` are provided; Kotlin mods also need fabric-language-kotlin loaded) | |
| `ACCESS_WIDENER` | catalog, or info when `caps.accessWideners` | `accessWidener` present. In C2, mod code reaches game members through the bridge, so `accessible`/`mutable` entries don't matter (info). | |
| `ACCESS_WIDENER_EXTENDABLE` | limit (info when the build applied them all) | Access widener has `extendable` entries. The build makes those final game classes/methods extendable for the mods it was made for (the built table's `extendable`); entries it didn't apply only matter if the mod subclasses them (see `GAME_SUBCLASS`) | |
| `RESOURCES` | limit | `assets/` (other than icons) or `data/` files: the live runtime runs code only, so textures, models, sounds, translations and data packs don't load yet | Added after the census: pure resource mods were scoring WORKS. |
| `SERVER_SIDE_CODE` | limit | references integrated-server classes (`net.minecraft.server`) the client build doesn't expose; the server runs separately, so that code doesn't run | Real mods (AppleSkin, Nature's Compass) carry server-side sync code next to client features. |
| `OTHER_MOD_CLASSES` | limit | calls classes of other mods (or libraries only they ship) that aren't loaded. Classes of mods loaded live are callable (shared), so required libraries just need loading; optional integrations stay off | Split out of `HOST_SYMBOL_MISSING`, which now covers only game and game-library classes. |
| `SAFETY_BLOCKED` | limit | calls a game member mods can never reach (clipboard, login tokens, opening links or files without the player): that call fails, the rest of the mod runs | Was a missing bridge member (catalog) before the safety deny-list was split out. |
| `GAME_SUBCLASS` | limit (info when covered) | mod classes extend game classes the client has no peer for: those can't be created live; if that code runs, the mod gets a strike and is switched off safely. With a peer for every game superclass (the built table's `peers`), it's info: they work live | Their `super(...)` calls used to read as missing bridge members. Peers: `src/hookgen/peers.ts`. |
| `NATIVE_RESOURCE` | limit | Bundles `.dll/.so/.dylib/.jnilib` | Becomes unsupported only together with `NATIVE_LOAD`. |
| `SERVICE_FILE` | info | `META-INF/services/*`: providers for `ServiceLoader`, which reads them from the loaded mods | |

## Mixin-level

| Rule | Severity | Trigger |
|---|---|---|
| `MIXIN_PLUGIN` | catalog when `caps.mixinPlugins` is off; limit when the plugin's `preApply`/`postApply` have real code (ASM class trees don't exist here; its choice of mixins still runs) | Mixin config has a `plugin`. Live: `onLoad`, `getMixins` and `shouldApplyMixin` run as mod code at load |
| `MIXIN_NOT_ANNOTATED` / `MIXIN_CLASS_MISSING` | limit | Config lists a class without `@Mixin` / not in the jar |
| `MIXIN_KIND` | catalog | Injector kind not in `caps.injectors` |
| `INJECT_POINT` | catalog | `@Inject` at a point not in `caps.injectPoints` (live: HEAD, RETURN, TAIL, INVOKE, INVOKE_STRING, INVOKE_ASSIGN, FIELD, NEW), or another injector at a point not in `caps.kindPoints` (`@ModifyVariable`: HEAD, STORE, LOAD) |
| `MIXIN_FEATURE` | limit | `@Slice` or `@Desc` targets present (detected, not interpreted) |
| `MIXIN_WILDCARD` | info | Wildcard method selector |
| `MIXIN_FOREIGN_TARGET` | limit | Targets a class outside `net/minecraft/` and `com/mojang/` (another mod or library) |
| `MIXIN_TARGET_MISSING` | catalog (info if `@Pseudo`) | Base index given and the class isn't in it |
| `MIXIN_METHOD_MISSING` | catalog | Base index given and the exact `name+desc` isn't in it |
| `HOST_SYMBOL_MISSING` | catalog | Base index given: a referenced game/library member (anything not in the jar, the JDK or the Mixin API) isn't exposed by the build's bridge. All of them go to `missingSymbols`. Without this, a jar could scan clean and then fail at its first call. |
| `NO_HOOK` | catalog | Hook table given (C2) and no compiled hook matches the injector's target method + position. Shares `matchHooks()` with the runtime binder, so a jar that scans clean always binds. |
| `MIXIN_ADDS_FIELDS` / `_METHODS` / `_INTERFACES` | catalog | The mixin adds those to the target and caps don't allow it |
| `MIXIN_UNKNOWN_ANNOTATION` | limit | An unrecognised `org.spongepowered` annotation on a member |

Annotations are read from **both** `RuntimeVisibleAnnotations` and `RuntimeInvisibleAnnotations`. Retention differs per annotation and the scanner must not care which. MixinExtras injectors are matched by simple name under `com/llamalad7/mixinextras/` because their exact sub-packages are **UNVERIFIED** here. `Local`, `Share`, `Cancellable` and `Expression`/`Definition` are treated as non-injectors.

## API-level (constant-pool scan: catches every reference in a class)

| Rule | Severity | Matches |
|---|---|---|
| `NATIVE_METHOD` | unsupported | A method with `ACC_NATIVE` |
| `NATIVE_LOAD` | unsupported | `System`/`Runtime` `.load`/`.loadLibrary` |
| `NATIVE_BRIDGE` | unsupported | `com/sun/jna/`, `jnr/`, `java/lang/foreign/` |
| `PROCESS_EXEC` | unsupported | `ProcessBuilder`, `Runtime.exec` |
| `CLASS_DEFINITION` | unsupported | `defineClass` / `defineHiddenClass` on a `ClassLoader` or other `java/lang` owner (not `MethodHandles$Lookup`) |
| `CLASS_DEFINITION_LIVE` | info | `MethodHandles$Lookup.defineClass` / `defineHiddenClass`: the bytes become one more interpreted class of the mod (`src/runtime/mhandles.ts`) |
| `INSTRUMENTATION` | limit | `java/lang/instrument/`, attach API: blocked if reached (bundled libraries carry agent classes unused) |
| `VULKAN` | unsupported | `org/lwjgl/vulkan/` |
| `UNSAFE` | limit | `sun/misc/Unsafe`, `jdk/internal/`: blocked if reached (a `SECURITY` strike); libraries often keep it on a fallback path |
| `FABRIC_API_MEMBER` | catalog | A `net/fabricmc/` member the live Fabric layer (`src/runtime/fabric.ts`, `fabric-extra.ts`) doesn't provide yet. Provided: events (`EventFactory`, `Event`), client tick/lifecycle/screen/HUD/tooltip events, client commands, `FabricLoader` (mappings, object share, custom values, origins), `TriState`, versions. A mod's own `LanguageAdapter` class and references to the mod's own classes are skipped. |
| `FABRIC_LIMITED` | limit | Fabric API parts accepted with no effect: events that never fire here (integrated server, gameplay events not wired yet) and content registries (renderers, colors, models, tags, menus) |
| `DIRECT_LWJGL` | limit | Other `org/lwjgl/` (needs the GL/input shim) |
| `REFLECTION` | limit | `Class.forName`, `getDeclared*`, `Method.invoke`, `Field.get/set*`, `Lookup.find*`. Live: works on mod classes (annotations with defaults, fields, methods, constructors, generic field types); game and Java classes stay unreachable (`forName` gives a `Class` that names them) |
| `SERVICE_LOADER` | info | `java/util/ServiceLoader`: providers come from the loaded mods' `META-INF/services` files |
| `THREADS` | limit | `Thread.start` and friends. One thread here: a thread's task runs at once on the game thread when started, like `Executors`, `CompletableFuture`, concurrent maps, atomics, locks and `ThreadLocal`; scheduled/repeating tasks don't run |
| `NETWORK` | limit | Sockets, `java/net/http/`, `HttpURLConnection`, `URL.openConnection/openStream`. `URL`/`URI` work as values; opening one throws an `IOException` the mod can catch |
| `DESKTOP_UI` | limit | AWT, Swing, JavaFX |
| `SYSTEM_EXIT` | limit | `System.exit`, `Runtime.halt` |
| `FILE_IO` | info | `java/io/File*`, `java/nio/file/` (assumes a virtual mod-storage FS, **not built yet**) |
| `INDY_BOOTSTRAP` | limit | `invokedynamic` bootstrap not in `caps.bootstraps` (stage 1: lambdas and string concat; records and pattern switches are not yet implemented by the interpreter) |

Severity choices for `REFLECTION`, `THREADS` and `FILE_IO` are **guesses**. They are the first rules to calibrate against the census, because they fire on many ordinary mods.

## Known gaps (not implemented in v1)

- Registry-heavy content mods (many `Registry.register` calls; registries freeze at startup). Planned: count and flag.
- Renderer replacement detection (many mixins into `LevelRenderer`, chunk meshing, shader loading). Planned: heuristic on census targets.
- Kotlin and Scala stdlib presence; `@Local` capture; refmaps (should be absent on 26.x, **UNVERIFIED**).
- Nothing has been run against real Modrinth jars yet: this workspace couldn't reach Modrinth or Maven. The census is the first real test.
