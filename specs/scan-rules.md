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
| `LANGUAGE_ADAPTER` | catalog | Entrypoint uses a non-default adapter (e.g. Kotlin) | |
| `ACCESS_WIDENER` | catalog, or info when `caps.accessWideners` | `accessWidener` present. In C2, mod code reaches game members through the bridge, so `accessible`/`mutable` entries don't matter (info). | |
| `ACCESS_WIDENER_EXTENDABLE` | catalog | Access widener has `extendable` entries: the mod subclasses game classes, which the live engine can't do | |
| `RESOURCES` | limit | `assets/` (other than icons) or `data/` files: the live runtime runs code only, so textures, models, sounds, translations and data packs don't load yet | Added after the census: pure resource mods were scoring WORKS. |
| `SERVER_SIDE_CODE` | limit | references integrated-server classes (`net.minecraft.server`) the client build doesn't expose; the server runs separately, so that code doesn't run | Real mods (AppleSkin, Nature's Compass) carry server-side sync code next to client features. |
| `OTHER_MOD_CLASSES` | limit | calls classes of other mods (or libraries only they ship) that aren't loaded. Classes of mods loaded live are callable (shared), so required libraries just need loading; optional integrations stay off | Split out of `HOST_SYMBOL_MISSING`, which now covers only game and game-library classes. |
| `SAFETY_BLOCKED` | limit | calls a game member mods can never reach (clipboard, login tokens, opening links or files without the player): that call fails, the rest of the mod runs | Was a missing bridge member (catalog) before the safety deny-list was split out. |
| `GAME_SUBCLASS` | limit (info when covered) | mod classes extend game classes the client has no peer for: those can't be created live; if that code runs, the mod gets a strike and is switched off safely. With a peer for every game superclass (the built table's `peers`), it's info: they work live | Their `super(...)` calls used to read as missing bridge members. Peers: `src/hookgen/peers.ts`. |
| `NATIVE_RESOURCE` | limit | Bundles `.dll/.so/.dylib/.jnilib` | Becomes unsupported only together with `NATIVE_LOAD`. |
| `SERVICE_FILE` | limit | `META-INF/services/*` | |

## Mixin-level

| Rule | Severity | Trigger |
|---|---|---|
| `MIXIN_PLUGIN` | catalog | Mixin config has a `plugin` (runs mod code at config time) |
| `MIXIN_NOT_ANNOTATED` / `MIXIN_CLASS_MISSING` | limit | Config lists a class without `@Mixin` / not in the jar |
| `MIXIN_KIND` | catalog | Injector kind not in `caps.injectors` |
| `INJECT_POINT` | catalog | `@Inject` at a point not in `caps.injectPoints` |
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
| `CLASS_DEFINITION` | unsupported | `defineClass` / `defineHiddenClass` |
| `INSTRUMENTATION` | unsupported | `java/lang/instrument/`, attach API |
| `VULKAN` | unsupported | `org/lwjgl/vulkan/` |
| `UNSAFE` | catalog | `sun/misc/Unsafe`, `jdk/internal/` |
| `FABRIC_API_MEMBER` | catalog | A `net/fabricmc/` member the live Fabric layer (`src/runtime/fabric.ts`) doesn't provide yet. Provided: events (`EventFactory`, `Event`), client tick and lifecycle events, server/networking events and payload registration (accepted, never fire), `FabricLoader` basics. |
| `DIRECT_LWJGL` | limit | Other `org/lwjgl/` (needs the GL/input shim) |
| `REFLECTION` | limit | `Class.forName`, `getDeclared*`, `Method.invoke`, `Field.get/set*`, `Lookup.find*` |
| `SERVICE_LOADER` | limit | `java/util/ServiceLoader` |
| `THREADS` | limit | `Thread.start` and friends (real threads stay blocked). `Executors`, `CompletableFuture`, concurrent maps and atomics are emulated single-threaded: tasks run at once on the game thread; scheduled/repeating tasks don't run |
| `NETWORK` | limit | Sockets, `java/net/http/`, `HttpURLConnection`, `URL.openConnection/openStream` |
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
