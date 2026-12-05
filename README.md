# Census: top client-side Fabric mods for Minecraft 26.2

Scanned **200** jars (400 search hits; skipped: {"too large (N bytes)":4,"server-only":9}). 175 use mixins; 113 require Fabric API.

Assumptions: Fabric API and every mod in this census count as available; no base build yet, so hook availability is what the set cover estimates.

## Verdicts (no hook table: assumes every needed hook exists)

| Verdict | v0.2 | v0.4 beta (now) | All mixin kinds |
|---|---|---|---|
| WORKS | 5 | 15 | 15 |
| WORKS_WITH_LIMITS | 30 | 139 | 142 |
| NEEDS_CATALOG_BUILD | 138 | 19 | 16 |
| NOT_SUPPORTED | 27 | 27 | 27 |

## Roadmap: mods that become live-capable at each engine level

(Assuming enough hooks are compiled in; the next table shows how many.)

| Engine level | Mods | % downloads | Hooks for all of them |
|---|---|---|---|
| v0.2: @Inject HEAD/RETURN/TAIL, @ModifyReturnValue, accessors, invokers, duck interfaces, records | 35 | 20.5% | 36 |
| v0.4 beta (now): + call sites, @ModifyConstant, @WrapMethod, @Overwrite, mixin config plugins, @At FIELD/NEW/INVOKE_ASSIGN, @ModifyVariable STORE/LOAD, @Local and locals capture, Kotlin, client commands, extendable wideners | 154 | 76% | 2920 |
| + (check) mixin config plugins | 154 | 76% | 2920 |
| + every remaining mixin feature (@Slice, @Share, JUMP, ...) | 159 | 81.3% | 3329 |

## What keeps mods from v0.4 that every mixin feature would unblock

| Blocking finding (generic) | Mods | Only blocker | % downloads | e.g. |
|---|---|---|---|---|
| INJECT_POINT: @ModifyExpressionValue at MIXINEXTRAS:EXPRESSION is not supported live yet | 4 | 3 | 3.3% | iris |
| INJECT_POINT: @Inject at MIXINEXTRAS:EXPRESSION is not supported live yet | 2 | 1 | 2.4% | modmenu |
| INJECT_POINT: @WrapWithCondition at MIXINEXTRAS:EXPRESSION is not supported live yet | 1 | 0 | 0.5% | debugify |
| INJECT_POINT: @ModifyArg at MIXINEXTRAS:EXPRESSION is not supported live yet | 1 | 0 | 0.5% | debugify |

## MixinExtras expressions (lowered subset)

| Handler / outcome | Points | Mods |
|---|---|---|
| @ModifyExpressionValue lowered to INVOKE (unique-only) | 32 | debugify, controlify, freecam |
| @WrapOperation lowered to INVOKE (unique-only) | 11 | c2me-fabric, debugify, controlify, friends-and-foes |
| @ModifyExpressionValue not lowered: targets a ref | 7 | lithium |
| @ModifyExpressionValue not lowered: targets a wildcard | 4 | debugify, controlify, kiwi |
| @ModifyArg lowered to INVOKE (unique-only) | 3 | debugify |
| @ModifyExpressionValue not lowered: targets a "==" operation | 3 | debugify, sound |
| @ModifyExpressionValue lowered to CONSTANT (unique-only) | 3 | debugify, controlify |
| @Inject lowered to FIELD (unique-only) | 3 | controlify |
| @ModifyExpressionValue not lowered: targets a "-" operation | 3 | controlify |
| @ModifyExpressionValue lowered to LOAD (unique-only) | 2 | debugify, controlify |
| @ModifyExpressionValue not lowered: targets a "!=" operation | 1 | iris |
| @Inject not lowered: targets a "-" operation | 1 | modmenu |
| @WrapWithCondition not lowered: expression not parsed: expected "]" at "[" | 1 | debugify |
| @ModifyArg not lowered: expression not parsed: expected "]" at "consumable" | 1 | debugify |
| @ModifyExpressionValue lowered to FIELD (unique-only) | 1 | debugify |
| @Inject lowered to INVOKE (unique-only) | 1 | debugify |
| @ModifyExpressionValue not lowered: targets a unary | 1 | debugify |
| @ModifyExpressionValue not lowered: targets a "+" operation | 1 | debugify |
| @Inject not lowered: assignment to something other than a field | 1 | debugify |
| @Inject not lowered: targets a "!=" operation | 1 | controlify |
| @WrapWithCondition lowered to INVOKE (unique-only) | 1 | controlify |
| @ModifyExpressionValue not lowered: targets a "instanceof" operation | 1 | lootr |

## What still blocks mods at the last level

| Rule | Mods blocked | Only blocker | % downloads |
|---|---|---|---|
| MISSING_DEPENDENCY | 14 | 8 | 3.9% |
| NATIVE_BRIDGE | 13 | 4 | 7.5% |
| NATIVE_METHOD | 13 | 1 | 6.5% |
| NATIVE_LOAD | 12 | 0 | 5% |
| FABRIC_API_MEMBER | 11 | 6 | 2.9% |
| CLASS_DEFINITION | 7 | 1 | 5.2% |
| VULKAN | 5 | 3 | 5.5% |

## Fabric API / Loader parts the live runtime lacks (by class; first finding per mod)

| Class | Mods | Mods where Fabric API is the only blocker | % downloads |
|---|---|---|---|
| `net/fabricmc/loader/api/metadata/version/VersionComparisonOperator` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/api/command/v1/CommandRegistrationCallback` | 1 | 0 | 0.3% |
| `net/fabricmc/fabric/api/client/creativetab/v1/FabricCreativeModeInventoryScreen` | 1 | 0 | 0.3% |
| `net/fabricmc/loader/impl/launch/FabricLauncherBase` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/api/util/EventResult` | 1 | 0 | 0.3% |
| `net/fabricmc/loader/impl/gui/FabricGuiEntry` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/mixin/client/rendering/LivingEntityRendererAccessor` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/impl/resource/conditions/ResourceConditionsImpl` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/impl/tag/client/ClientTagsImpl` | 1 | 1 | 0.2% |
| `net/fabricmc/loader/api/metadata/ModDependency` | 1 | 1 | 0.2% |
| `net/fabricmc/loader/impl/util/log/LogCategory` | 1 | 0 | 0.2% |
| `net/fabricmc/loader/impl/game/minecraft/MinecraftGameProvider` | 1 | 0 | 0.2% |
| `net/fabricmc/loader/impl/FabricLoaderImpl` | 1 | 0 | 0.2% |
| `net/fabricmc/loader/impl/ModContainerImpl` | 1 | 0 | 0.2% |
| `net/fabricmc/loader/impl/game/minecraft/Hooks` | 1 | 1 | 0.2% |
| `net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientBlockEntityEvents` | 1 | 0 | 0.2% |

## Set cover: hooks needed vs. mods unblocked

| Hooks opened | v0.4 mods | % downloads | All-kinds mods | % downloads |
|---|---|---|---|---|
| 0 | 26 | 16.1% | 26 | 16.1% |
| 10 | 36 | 21% | 36 | 21% |
| 25 | 43 | 23.1% | 43 | 23.1% |
| 50 | 52 | 25.2% | 52 | 25.2% |
| 100 | 64 | 30.4% | 64 | 30.4% |
| 200 | 80 | 37.9% | 80 | 39.6% |
| 400 | 97 | 46.6% | 98 | 48.5% |
| 800 | 119 | 59.4% | 120 | 61.4% |

v0.4 candidates: 154 (need 2920 hooks for all). All-kinds candidates: 159 (need 3329 hooks for all).

## Rules hit (stage-1 engine)

| Rule | Severity | Mods | % downloads |
|---|---|---|---|
| FILE_IO | info | 165 | 85.7% |
| RESOURCES | info | 159 | 75.7% |
| GAME_SUBCLASS | limit | 148 | 75.2% |
| MIXIN_KIND | catalog | 135 | 67.8% |
| REFLECTION | limit | 129 | 69.3% |
| INJECT_POINT | catalog | 120 | 59.9% |
| FABRIC_LIMITED | limit | 105 | 52.5% |
| MIXIN_PLUGIN | catalog | 75 | 45.1% |
| SERVICE_FILE | info | 75 | 42.3% |
| NETWORK | limit | 70 | 38.8% |
| SERVICE_LOADER | info | 69 | 41.3% |
| ACCESS_WIDENER | info | 67 | 34.4% |
| MIXIN_FOREIGN_TARGET | limit | 61 | 35.1% |
| DIRECT_LWJGL | limit | 53 | 31.4% |
| THREADS | limit | 51 | 29.7% |
| ACCESS_WIDENER_EXTENDABLE | limit | 32 | 16.7% |
| DESKTOP_UI | limit | 24 | 15.8% |
| UNSAFE | limit | 21 | 12.4% |
| PROCESS_EXEC | limit | 18 | 12.1% |
| SYSTEM_EXIT | limit | 17 | 12.7% |
| MIXIN_FEATURE | limit | 14 | 6.1% |
| MISSING_DEPENDENCY | catalog | 14 | 3.9% |
| NATIVE_BRIDGE | unsupported | 13 | 7.5% |
| NATIVE_METHOD | unsupported | 13 | 6.5% |
| NATIVE_LOAD | unsupported | 12 | 5% |
| FABRIC_API_MEMBER | catalog | 11 | 2.9% |
| NATIVE_RESOURCE | limit | 10 | 3.8% |
| DEPENDENCY_VERSION | limit | 9 | 6.2% |
| CLASS_DEFINITION | unsupported | 7 | 5.2% |
| LANGUAGE_ADAPTER | catalog | 6 | 2.4% |
| VULKAN | unsupported | 5 | 5.5% |
| INSTRUMENTATION | limit | 2 | 1.9% |
| INDY_BOOTSTRAP | limit | 2 | 0.5% |
| MIXIN_WILDCARD | info | 2 | 0.5% |
| MIXIN_UNKNOWN_ANNOTATION | limit | 1 | 0.3% |
| JAR_PROBLEM | limit | 1 | 0.2% |

## Mixin kinds

| Kind | Mods | Injectors |
|---|---|---|
| inject | 157 | 4079 |
| accessor | 99 | 1078 |
| wrapOperation | 81 | 587 |
| invoker | 64 | 256 |
| modifyVariable | 63 | 217 |
| modifyArg | 54 | 223 |
| redirect | 42 | 404 |
| modifyExpressionValue | 40 | 295 |
| wrapWithCondition | 34 | 134 |
| modifyReturnValue | 32 | 140 |
| wrapMethod | 28 | 101 |
| overwrite | 15 | 254 |
| modifyArgs | 13 | 22 |
| modifyConstant | 13 | 55 |
| modifyReceiver | 3 | 4 |

## Most-targeted methods

| Target | Mods |
|---|---|
| `net/minecraft/client/Minecraft.<init>` | 28 |
| `net/minecraft/client/Minecraft.tick` | 22 |
| `net/minecraft/client/gui/Gui.setScreen` | 21 |
| `net/minecraft/client/multiplayer/ClientPacketListener.handleLogin` | 19 |
| `net/minecraft/client/renderer/GameRenderer.render` | 17 |
| `net/minecraft/client/Minecraft.setLevel` | 17 |
| `net/minecraft/client/Minecraft.runTick` | 17 |
| `net/minecraft/client/gui/Gui.extractRenderState` | 16 |
| `net/minecraft/client/renderer/LevelRenderer.render` | 15 |
| `net/minecraft/client/Minecraft.disconnect` | 15 |
| `net/minecraft/world/entity/player/Player.tick` | 13 |
| `net/minecraft/server/players/PlayerList.placeNewPlayer` | 13 |
| `net/minecraft/client/gui/Hud.extractCrosshair` | 13 |
| `net/minecraft/client/MouseHandler.onScroll` | 13 |
| `net/minecraft/client/renderer/fog/FogRenderer.setupFog` | 12 |
| `net/minecraft/client/Minecraft.renderFrame` | 12 |
| `net/minecraft/client/renderer/GameRenderer.renderLevel` | 11 |
| `net/minecraft/client/KeyboardHandler.keyPress` | 11 |
| `net/minecraft/client/MouseHandler.onButton` | 11 |
| `net/minecraft/client/gui/screens/Screen.init` | 10 |
| `net/minecraft/server/MinecraftServer.stopServer` | 10 |
| `net/minecraft/client/gui/Hud.extractRenderState` | 9 |
| `net/minecraft/client/renderer/entity/EntityRenderer.extractRenderState` | 9 |
| `net/minecraft/client/multiplayer/ClientPacketListener.handleRespawn` | 9 |
| `net/minecraft/client/Options.load` | 9 |

Scan time: 19896 ms total, 1533 ms for the slowest jar.
