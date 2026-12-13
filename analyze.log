# Census: top client-side Fabric mods for Minecraft 26.2

Scanned **200** jars (400 search hits; skipped: {"too large (N bytes)":4,"server-only":7}). 175 use mixins; 113 require Fabric API.

Assumptions: Fabric API and every mod in this census count as available; no base build yet, so hook availability is what the set cover estimates.

## Verdicts (no hook table: assumes every needed hook exists)

| Verdict | v0.2 | v0.4 beta (now) | All mixin kinds |
|---|---|---|---|
| WORKS | 6 | 16 | 16 |
| WORKS_WITH_LIMITS | 28 | 137 | 141 |
| NEEDS_CATALOG_BUILD | 142 | 23 | 19 |
| NOT_SUPPORTED | 24 | 24 | 24 |

## Roadmap: mods that become live-capable at each engine level

(Assuming enough hooks are compiled in; the next table shows how many.)

| Engine level | Mods | % downloads | Hooks for all of them |
|---|---|---|---|
| v0.2: @Inject HEAD/RETURN/TAIL, @ModifyReturnValue, accessors, invokers, duck interfaces, records | 34 | 20.1% | 31 |
| v0.4 beta (now): + call sites, @ModifyConstant, @WrapMethod, @Overwrite, mixin config plugins, @At FIELD/NEW/INVOKE_ASSIGN, @ModifyVariable STORE/LOAD, @Local and locals capture, Kotlin, client commands, extendable wideners | 153 | 76.3% | 2929 |
| + (check) mixin config plugins | 153 | 76.3% | 2929 |
| + every remaining mixin feature (@Slice, @Share, JUMP, ...) | 159 | 81.8% | 3346 |

## What keeps mods from v0.4 that every mixin feature would unblock

| Blocking finding (generic) | Mods | Only blocker | % downloads | e.g. |
|---|---|---|---|---|
| INJECT_POINT: @ModifyExpressionValue at MIXINEXTRAS:EXPRESSION is not supported live yet | 4 | 3 | 3.3% | iris |
| INJECT_POINT: @Inject at MIXINEXTRAS:EXPRESSION is not supported live yet | 2 | 1 | 2.4% | modmenu |
| INJECT_POINT: @WrapWithCondition at MIXINEXTRAS:EXPRESSION is not supported live yet | 1 | 0 | 0.5% | debugify |
| INJECT_POINT: @ModifyArg at MIXINEXTRAS:EXPRESSION is not supported live yet | 1 | 0 | 0.5% | debugify |
| INJECT_POINT: @WrapOperation at MIXINEXTRAS:EXPRESSION is not supported live yet | 1 | 1 | 0.2% | skyboxify |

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
| @WrapOperation not lowered: targets a wildcard | 1 | skyboxify |

## What still blocks mods at the last level

| Rule | Mods blocked | Only blocker | % downloads |
|---|---|---|---|
| NATIVE_BRIDGE | 14 | 5 | 7.7% |
| NATIVE_METHOD | 13 | 1 | 6.5% |
| NATIVE_LOAD | 12 | 0 | 5% |
| FABRIC_API_MEMBER | 11 | 8 | 2.9% |
| MISSING_DEPENDENCY | 10 | 9 | 2.2% |
| VULKAN | 5 | 3 | 5.5% |
| CLASS_DEFINITION | 2 | 0 | 0.7% |

## Fabric API / Loader parts the live runtime lacks (by class; first finding per mod)

| Class | Mods | Mods where Fabric API is the only blocker | % downloads |
|---|---|---|---|
| `net/fabricmc/loader/api/metadata/version/VersionComparisonOperator` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/api/command/v1/CommandRegistrationCallback` | 1 | 0 | 0.3% |
| `net/fabricmc/fabric/api/client/creativetab/v1/FabricCreativeModeInventoryScreen` | 1 | 0 | 0.3% |
| `net/fabricmc/loader/impl/launch/FabricLauncherBase` | 1 | 1 | 0.3% |
| `net/fabricmc/fabric/api/util/EventResult` | 1 | 1 | 0.3% |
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
| `net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientBlockEntityEvents` | 1 | 1 | 0.2% |

## Set cover: hooks needed vs. mods unblocked

| Hooks opened | v0.4 mods | % downloads | All-kinds mods | % downloads |
|---|---|---|---|---|
| 0 | 26 | 16% | 26 | 16% |
| 10 | 36 | 20.9% | 36 | 20.9% |
| 25 | 43 | 23% | 43 | 23% |
| 50 | 52 | 25% | 52 | 25% |
| 100 | 63 | 30.1% | 63 | 30.1% |
| 200 | 79 | 37.6% | 79 | 39.3% |
| 400 | 95 | 46% | 96 | 47.9% |
| 800 | 118 | 59.2% | 120 | 61.3% |

v0.4 candidates: 153 (need 2929 hooks for all). All-kinds candidates: 159 (need 3346 hooks for all).

## Rules hit (stage-1 engine)

| Rule | Severity | Mods | % downloads |
|---|---|---|---|
| FILE_IO | info | 164 | 85.5% |
| RESOURCES | info | 158 | 75.5% |
| GAME_SUBCLASS | limit | 148 | 75.1% |
| MIXIN_KIND | catalog | 135 | 68% |
| REFLECTION | limit | 128 | 68.9% |
| INJECT_POINT | catalog | 120 | 60% |
| FABRIC_LIMITED | limit | 102 | 51.8% |
| SERVICE_FILE | info | 75 | 42.5% |
| MIXIN_PLUGIN | catalog | 74 | 44.9% |
| NETWORK | limit | 71 | 39% |
| SERVICE_LOADER | info | 70 | 41.6% |
| ACCESS_WIDENER | info | 66 | 34.3% |
| MIXIN_FOREIGN_TARGET | limit | 59 | 34.7% |
| DIRECT_LWJGL | limit | 56 | 33.1% |
| THREADS | limit | 50 | 28.7% |
| ACCESS_WIDENER_EXTENDABLE | limit | 32 | 16.6% |
| DESKTOP_UI | limit | 25 | 16.1% |
| UNSAFE | limit | 21 | 12.4% |
| PROCESS_EXEC | limit | 19 | 12.4% |
| SYSTEM_EXIT | limit | 17 | 12.6% |
| NATIVE_BRIDGE | unsupported | 14 | 7.7% |
| MIXIN_FEATURE | limit | 14 | 6% |
| NATIVE_METHOD | unsupported | 13 | 6.5% |
| DEPENDENCY_VERSION | limit | 13 | 7.8% |
| NATIVE_LOAD | unsupported | 12 | 5% |
| FABRIC_API_MEMBER | catalog | 11 | 2.9% |
| NATIVE_RESOURCE | limit | 10 | 3.7% |
| MISSING_DEPENDENCY | catalog | 10 | 2.2% |
| LANGUAGE_ADAPTER | catalog | 6 | 2.4% |
| VULKAN | unsupported | 5 | 5.5% |
| CLASS_DEFINITION_LIVE | info | 5 | 4.5% |
| INSTRUMENTATION | limit | 2 | 1.9% |
| CLASS_DEFINITION | unsupported | 2 | 0.7% |
| INDY_BOOTSTRAP | limit | 2 | 0.5% |
| MIXIN_WILDCARD | info | 2 | 0.5% |
| MIXIN_UNKNOWN_ANNOTATION | limit | 1 | 0.3% |
| JAR_PROBLEM | limit | 1 | 0.2% |

## Mixin kinds

| Kind | Mods | Injectors |
|---|---|---|
| inject | 157 | 4062 |
| accessor | 101 | 1087 |
| wrapOperation | 83 | 592 |
| invoker | 65 | 256 |
| modifyVariable | 63 | 216 |
| modifyArg | 54 | 219 |
| modifyExpressionValue | 43 | 296 |
| redirect | 40 | 401 |
| wrapWithCondition | 33 | 132 |
| modifyReturnValue | 32 | 140 |
| wrapMethod | 29 | 105 |
| overwrite | 15 | 292 |
| modifyConstant | 13 | 55 |
| modifyArgs | 12 | 20 |
| modifyReceiver | 3 | 4 |

## Most-targeted methods

| Target | Mods |
|---|---|
| `net/minecraft/client/Minecraft.<init>` | 29 |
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
| `net/minecraft/client/MouseHandler.onScroll` | 13 |
| `net/minecraft/client/renderer/fog/FogRenderer.setupFog` | 12 |
| `net/minecraft/client/renderer/GameRenderer.renderLevel` | 12 |
| `net/minecraft/client/Minecraft.renderFrame` | 12 |
| `net/minecraft/client/gui/Hud.extractCrosshair` | 12 |
| `net/minecraft/client/KeyboardHandler.keyPress` | 11 |
| `net/minecraft/client/MouseHandler.onButton` | 11 |
| `net/minecraft/client/gui/screens/Screen.init` | 10 |
| `net/minecraft/server/MinecraftServer.stopServer` | 10 |
| `net/minecraft/client/gui/screens/TitleScreen.init` | 9 |
| `net/minecraft/client/gui/Hud.extractRenderState` | 9 |
| `net/minecraft/client/multiplayer/ClientPacketListener.handleRespawn` | 9 |
| `net/minecraft/client/Options.load` | 9 |

Scan time: 25756 ms total, 1897 ms for the slowest jar.
