/**
 * Fabric API, live edition: the small part of Fabric API and Fabric Loader that mods use most,
 * implemented in the runtime so those mods can load without the real Fabric API.
 *
 *   events      EventFactory.createArrayBacked, Event.register/invoker (mods' own events)
 *               ClientTickEvents START/END_CLIENT_TICK (fired from hooks on Minecraft.tick)
 *               ClientLifecycleEvents.CLIENT_STARTED (fires on registration: the client is running)
 *               server-side events (the integrated server runs in a worker): accepted, never fire
 *   networking  payload registration and receivers: accepted, nothing is sent or received
 *   loader      FabricLoader.getInstance(): isModLoaded, getModContainer, getAllMods (ModContainer ->
 *               ModMetadata: id, name, version, description, authors), getEntrypointContainers /
 *               getEntrypoints (the mod's own entrypoints), getEnvironmentType, isDevelopmentEnvironment,
 *               getConfigDir/getGameDir (and the File versions): folders in the virtual mod storage
 *               (vfs.ts), never the device's disk.
 *
 * Anything else under net/fabricmc/fabric/api is reported by the scanner as not provided live.
 * Clean-room: written from Fabric's public API surface (names and descriptors), not its sources.
 */
import * as extra from "./fabric-extra.ts";
import { HostError, HostRef, JArray, JClassRef, JLambda, JOptional, parseMethodDesc } from "./values.ts";
import { JMap, type VM } from "./classlib.ts";
import { JFile, JPath } from "./vfs.ts";
import { JNativeFn, newStringSet } from "./jutil.ts";
import { satisfies } from "../version.ts";

export const FABRIC_API_VERSION = "0.0.0+livemods.1";
/** Mod ids the runtime provides because of this file. */
export const FABRIC_PROVIDED: Record<string, string> = {
  "fabric-api": FABRIC_API_VERSION,
  "fabric-api-base": FABRIC_API_VERSION,
  "fabric-lifecycle-events-v1": FABRIC_API_VERSION,
  "fabric-networking-api-v1": FABRIC_API_VERSION,
};

/**
 * Fabric API's own module ids (fabric-resource-loader-v0, fabric-api-base...): mods may depend on a
 * module instead of "fabric-api". Each is there when Fabric API is; what a mod uses of it is judged
 * member by member like any Fabric API use. (fabric-permissions-api-v0 is a separate library.)
 */
export function isFabricApiModule(id: string): boolean {
  return id === "fabric-api-base" || id === "fabric-renderer-indigo" || (/^fabric-[a-z0-9-]+-v\d+$/.test(id) && id !== "fabric-permissions-api-v0");
}

/** What the runtime gives each mod's VM. */
export interface FabricServices {
  readonly modId: string;
  /** Events are shared by all mods of one runtime. */
  readonly events: Map<string, JFabricEvent>;
  isModLoaded(id: string): boolean;
  /** A listener was added to a built-in event (hooks may need switching on). */
  listenersChanged(): void;
  minecraft(): HostRef | null;
  /** Run a listener for a mod with the runtime's error handling (strikes, budget). */
  call(modId: string, run: () => unknown): void;
  /** Is this GLFW key (or mouse button, as -1 - button) held right now? (page keyboard state) */
  keyDown(glfwKey: number): boolean;
  /** Installed mods: provided ones (minecraft, java, fabricloader, Fabric API) and loaded jars. */
  mods(): FabricModInfo[];
  /** This mod's entrypoints of one key, as objects of its own VM (class instances or static members). */
  ownEntrypoints(key: string): unknown[];
  /** The client command dispatcher (a game object), once the game made it. */
  commandDispatcher?(): unknown;
}

export interface FabricModInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string[];
  custom?: Record<string, unknown>;
  contact?: Record<string, string>;
  license?: string[];
  icon?: string;
}

/**
 * The few LWJGL/GLFW calls mods make to read input. Answered from the page's own key state; anything
 * else in org/lwjgl stays unsupported.
 */
export function glfwInvokeStatic(name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "glfwGetKey":
      return services(vm).keyDown(Number(args[1])) ? 1 : 0;
    case "glfwGetMouseButton":
      return services(vm).keyDown(-1 - Number(args[1])) ? 1 : 0;
    case "glfwGetTime":
      return performance.now() / 1000;
    case "glfwGetCurrentContext":
      return 0n;
    case "glfwGetKeyName":
      return glfwKeyName(Number(args[0]));
  }
  return NOT_FABRIC;
}

/**
 * glfwGetKeyName(key, scancode) for a US layout: the printable keys' character (letters lowercase,
 * keypad digits and operators); null for the others (as GLFW, which names only printable keys).
 */
export function glfwKeyName(key: number): string | null {
  if (key >= 65 && key <= 90) return String.fromCharCode(key + 32);
  if (key >= 48 && key <= 57) return String.fromCharCode(key);
  if (key >= 320 && key <= 329) return String(key - 320);
  const named: Record<number, string> = { 39: "'", 44: ",", 45: "-", 46: ".", 47: "/", 59: ";", 61: "=", 91: "[", 92: "\\", 93: "]", 96: "`", 330: ".", 331: "/", 332: "*", 333: "-", 334: "+", 336: "=" };
  return named[key] ?? null;
}

/** KeyboardEvent.code -> GLFW key code (the keys mods ask about). */
export function glfwKeyOf(code: string): number | null {
  if (/^Key[A-Z]$/.test(code)) return code.charCodeAt(3);
  if (/^Digit\d$/.test(code)) return 48 + Number(code[5]);
  if (/^F(\d|1[0-2])$/.test(code)) return 289 + Number(code.slice(1));
  const map: Record<string, number> = {
    Space: 32, Quote: 39, Comma: 44, Minus: 45, Period: 46, Slash: 47, Semicolon: 59, Equal: 61, BracketLeft: 91, Backslash: 92, BracketRight: 93, Backquote: 96,
    Escape: 256, Enter: 257, Tab: 258, Backspace: 259, Insert: 260, Delete: 261, ArrowRight: 262, ArrowLeft: 263, ArrowDown: 264, ArrowUp: 265,
    PageUp: 266, PageDown: 267, Home: 268, End: 269, CapsLock: 280,
    ShiftLeft: 340, ControlLeft: 341, AltLeft: 342, MetaLeft: 343, ShiftRight: 344, ControlRight: 345, AltRight: 346, MetaRight: 347,
  };
  return map[code] ?? null;
}

export interface Listener {
  fn: unknown;
  vm: VM;
  modId: string;
}

/** Built-in event: which game hook fires it and which listener method is called. */
export interface BuiltinEvent {
  sam: string;
  desc: string;
  /** `method`: name+descriptor, or a bare name (any overload). TAIL also means RETURN. */
  hook?: { owner: string; method: string; at: "HEAD" | "TAIL" };
  fireOnRegister?: boolean;
  /** Listener arguments from the hook call (default: [self]). */
  listenerArgs?: (self: HostRef | null, args: unknown[], ret: unknown, hookMethod: string, minecraft: unknown) => unknown[];
}

/** Calls an event listener: a lambda (any SAM name) or an object implementing the listener interface. */
export function callListener(vm: VM, fn: unknown, e: BuiltinEvent, args: unknown[]): unknown {
  return fn instanceof JLambda ? vm.callLambda(fn, args) : vm.callVirtual(fn, e.sam, e.desc, args);
}

/** Index of the first parameter of this hooked method whose type is `cls` (-1 if none). */
function paramIndex(hookMethod: string, cls: string): number {
  return parseMethodDesc(hookMethod.slice(hookMethod.indexOf("("))).params.findIndex((p) => p === `L${cls};`);
}

export class JFabricEvent {
  readonly listeners: Listener[] = [];
  constructor(
    readonly key: string,
    readonly factory: { fn: unknown; vm: VM; type: unknown } | null,
    readonly builtin: BuiltinEvent | null,
  ) {}
}
export class JFabricLoader {}
export class JModContainer {
  constructor(readonly info: FabricModInfo) {}
}
export class JModMetadata {
  constructor(readonly info: FabricModInfo) {}
}
export class JFabricVersion {
  constructor(readonly s: string) {}
}
export class JPerson {
  constructor(readonly name: string) {}
}
export class JVersionPredicate {
  constructor(readonly src: string) {}
}
export class JEntrypointContainer {
  constructor(
    readonly value: unknown,
    readonly provider: JModContainer,
  ) {}
}
/** A stand-in object whose methods do nothing (networking registries). */
/**
 * FabricClientCommandSource: what client commands run with. The game sees it as a plain object (a
 * peer); mods call its methods here. Chat output goes through the page to the game's chat.
 */
export class JClientCommandSource {
  constructor(readonly chat: (component: unknown, error: boolean) => void) {}
}

/**
 * FabricLoader.getMappingResolver(): Minecraft 26.x ships unobfuscated, so every namespace has the
 * same names and mapping is the identity.
 */
export class JMappingResolver {}
const MAPPINGS = new JMappingResolver();

/**
 * FabricBlockEntityTypeBuilder: build() makes the game's own BlockEntityType (its factory calls the mod's),
 * so Registry.register and casts take it (Puzzles Lib's Easy Magic and Visual Workbench got a stand-in and
 * failed "cannot be cast to BlockEntityType", run 49045084209).
 */
export class JBlockEntityTypeBuilder {
  constructor(
    readonly factory: unknown,
    readonly blocks: unknown[],
  ) {}
}
const BE_TYPE = "net/minecraft/world/level/block/entity/BlockEntityType";
const BE_BUILDER = "net/fabricmc/fabric/api/object/builder/v1/block/entity/FabricBlockEntityTypeBuilder";
/** A value the game can hold as itself: a game object, or a mod object backed by one (JObject.host). */
export function gameSide(v: unknown): boolean {
  return v instanceof HostRef || (typeof v === "object" && v !== null && "host" in v && !!(v as { host: unknown }).host);
}
function buildBlockEntityType(b: JBlockEntityTypeBuilder, vm: VM): unknown {
  if (!vm.newGameObject || !vm.invokeStaticGame) return new JFabricStub("FabricBlockEntityTypeBuilder.build", null);
  // Only blocks the game holds as its own go in the type's block set, and a block entity the mod makes
  // that isn't a game object is no block entity (BlockEntityType.create may return null): the game casts
  // what it finds in both, and a mod-only object there is a ClassCastException in game code (run
  // 49198757832 shard 8: Lootr's types, ClientboundLoginPacket "couldn't be processed", no world).
  const supplier = new JNativeFn(`${BE_TYPE}$BlockEntitySupplier`, ([pos, state]) => {
    const be = vm.callLambda(b.factory, [pos, state]);
    return gameSide(be) ? be : null;
  });
  const own = b.blocks.filter(gameSide);
  if (!own.length) return new JFabricStub("FabricBlockEntityTypeBuilder.build", BE_TYPE);
  const blocks = vm.invokeStaticGame("com/google/common/collect/ImmutableSet", "copyOf", "([Ljava/lang/Object;)Lcom/google/common/collect/ImmutableSet;", [new JArray("[Ljava/lang/Object;", own)]);
  return vm.newGameObject(BE_TYPE, `(L${BE_TYPE}$BlockEntitySupplier;Ljava/util/Set;)V`, [supplier, blocks]);
}

export class JFabricStub {
  /** type: the Fabric API type the call that made it returns, so casts to it pass (Balm's BlockApiLookup). */
  constructor(
    readonly what: string,
    readonly type: string | null = null,
  ) {}
}
export class JEnvType {
  constructor(readonly name: string) {}
}

const MC = "net/minecraft/client/Minecraft";
const MC_ARG = `(L${MC};)V`;
const CLIENT_TICK = "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientTickEvents";
const CLIENT_LIFE = "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientLifecycleEvents";
const ITEM_TOOLTIP = "net/fabricmc/fabric/api/client/item/v1/ItemTooltipCallback";
const ITEM_STACK = "net/minecraft/world/item/ItemStack";

const SCREEN = "net/minecraft/client/gui/screens/Screen";
export const CLIENT_COMMANDS_CB = "net/fabricmc/fabric/api/client/command/v2/ClientCommandRegistrationCallback";
const CLIENT_COMMANDS = "net/fabricmc/fabric/api/client/command/v2/ClientCommands";
const COMMAND_SOURCE = "net/fabricmc/fabric/api/client/command/v2/FabricClientCommandSource";
const SCREEN_EVENTS = "net/fabricmc/fabric/api/client/screen/v1/ScreenEvents";
const SCREENS = "net/fabricmc/fabric/api/client/screen/v1/Screens";
const LEVEL = "net/minecraft/client/multiplayer/ClientLevel";
const HUD = "net/minecraft/client/gui/Hud";
const HUD_ARGS = "(Lnet/minecraft/client/gui/GuiGraphicsExtractor;Lnet/minecraft/client/DeltaTracker;)V";
const HUD_REGISTRY = "net/fabricmc/fabric/api/client/rendering/v1/hud/HudElementRegistry";
const HUD_CALLBACK = "net/fabricmc/fabric/api/client/rendering/v1/HudRenderCallback";
const SCREEN_INIT = `(L${MC};L${SCREEN};II)V`;
/** Events of one screen (ScreenEvents.afterRender(screen), ScreenMouseEvents.allowMouseClick(screen)...): accepted, don't fire yet. */
/**
 * Server events (TASKS-90 #7): the integrated server runs in its own worker, where mods' main
 * entrypoints run too (RuntimeOptions.side "server"). These fire there from hooks on the server's own
 * methods (woven post-link into the server module: tools/real/weave-hooks.ts adds them to every run's
 * requests). On the page they are registered and never fire, as on a dedicated client.
 */
const SERVER = "net/minecraft/server/MinecraftServer";
const SERVER_LEVEL = "net/minecraft/server/level/ServerLevel";
const INTEGRATED = "net/minecraft/client/server/IntegratedServer";
const SERVER_TICK = "net/fabricmc/fabric/api/event/lifecycle/v1/ServerTickEvents";
const SERVER_LIFE = "net/fabricmc/fabric/api/event/lifecycle/v1/ServerLifecycleEvents";
const SERVER_ARG = `(L${SERVER};)V`;
const PER_SCREEN_EVENTS = ["net/fabricmc/fabric/api/client/screen/v1/ScreenMouseEvents", "net/fabricmc/fabric/api/client/screen/v1/ScreenKeyboardEvents"];

export const BUILTIN_EVENTS: Record<string, BuiltinEvent> = {
  // Screen.init(width, height) runs every time a screen is set up (opened, resized).
  [`${SCREEN_EVENTS}.BEFORE_INIT`]: { sam: "beforeInit", desc: SCREEN_INIT, hook: { owner: SCREEN, method: "init(II)V", at: "HEAD" }, listenerArgs: (self, args, _r, _m, mc) => [mc, self, args[0], args[1]] },
  [`${SCREEN_EVENTS}.AFTER_INIT`]: { sam: "afterInit", desc: SCREEN_INIT, hook: { owner: SCREEN, method: "init(II)V", at: "TAIL" }, listenerArgs: (self, args, _r, _m, mc) => [mc, self, args[0], args[1]] },
  [`${CLIENT_TICK}.START_LEVEL_TICK`]: { sam: "onStartTick", desc: `(L${LEVEL};)V`, hook: { owner: LEVEL, method: "tickEntities()V", at: "HEAD" } },
  [`${CLIENT_TICK}.END_LEVEL_TICK`]: { sam: "onEndTick", desc: `(L${LEVEL};)V`, hook: { owner: LEVEL, method: "tickEntities()V", at: "TAIL" } },
  // HUD: HudElementRegistry.addFirst draws before the vanilla HUD, everything else after it.
  [`${HUD_CALLBACK}.EVENT`]: { sam: "onHudRender", desc: HUD_ARGS, hook: { owner: HUD, method: "extractRenderState", at: "TAIL" }, listenerArgs: (_s, args) => [args[0], args[1]] },
  [`${HUD_REGISTRY}#first`]: { sam: "extractRenderState", desc: HUD_ARGS, hook: { owner: HUD, method: "extractRenderState", at: "HEAD" }, listenerArgs: (_s, args) => [args[0], args[1]] },
  [`${HUD_REGISTRY}#last`]: { sam: "extractRenderState", desc: HUD_ARGS, hook: { owner: HUD, method: "extractRenderState", at: "TAIL" }, listenerArgs: (_s, args) => [args[0], args[1]] },
  [`${CLIENT_TICK}.START_CLIENT_TICK`]: { sam: "onStartTick", desc: MC_ARG, hook: { owner: MC, method: "tick()V", at: "HEAD" } },
  [`${CLIENT_TICK}.END_CLIENT_TICK`]: { sam: "onEndTick", desc: MC_ARG, hook: { owner: MC, method: "tick()V", at: "TAIL" } },
  [`${CLIENT_LIFE}.CLIENT_STARTED`]: { sam: "onClientStarted", desc: MC_ARG, fireOnRegister: true },
  [`${SERVER_TICK}.START_SERVER_TICK`]: { sam: "onStartTick", desc: SERVER_ARG, hook: { owner: SERVER, method: "tickServer", at: "HEAD" } },
  [`${SERVER_TICK}.END_SERVER_TICK`]: { sam: "onEndTick", desc: SERVER_ARG, hook: { owner: SERVER, method: "tickServer", at: "TAIL" } },
  [`${SERVER_TICK}.START_WORLD_TICK`]: { sam: "onStartTick", desc: `(L${SERVER_LEVEL};)V`, hook: { owner: SERVER_LEVEL, method: "tick", at: "HEAD" } },
  [`${SERVER_TICK}.END_WORLD_TICK`]: { sam: "onEndTick", desc: `(L${SERVER_LEVEL};)V`, hook: { owner: SERVER_LEVEL, method: "tick", at: "TAIL" } },
  // Fabric API for 26.x names them after levels (AppleSkin).
  [`${SERVER_TICK}.START_LEVEL_TICK`]: { sam: "onStartTick", desc: `(L${SERVER_LEVEL};)V`, hook: { owner: SERVER_LEVEL, method: "tick", at: "HEAD" } },
  [`${SERVER_TICK}.END_LEVEL_TICK`]: { sam: "onEndTick", desc: `(L${SERVER_LEVEL};)V`, hook: { owner: SERVER_LEVEL, method: "tick", at: "TAIL" } },
  // Fabric fires STARTING just before initServer() and STARTED once it returned (MinecraftServer.runServer).
  // Data pack reloads and saves run on the integrated server (its worker): registering is accepted, the
  // client never fires them (Lootr, run 48999130076: the field itself was missing).
  [`${SERVER_LIFE}.START_DATA_PACK_RELOAD`]: { sam: "startDataPackReload", desc: `(L${SERVER};Lnet/minecraft/server/packs/resources/CloseableResourceManager;)V` },
  [`${SERVER_LIFE}.END_DATA_PACK_RELOAD`]: { sam: "endDataPackReload", desc: `(L${SERVER};Lnet/minecraft/server/packs/resources/CloseableResourceManager;Z)V` },
  [`${SERVER_LIFE}.SYNC_DATA_PACK_CONTENTS`]: { sam: "onSyncDataPackContents", desc: "(Lnet/minecraft/server/level/ServerPlayer;Z)V" },
  [`${SERVER_LIFE}.BEFORE_SAVE`]: { sam: "onBeforeSave", desc: `(L${SERVER};ZZ)V` },
  [`${SERVER_LIFE}.AFTER_SAVE`]: { sam: "onAfterSave", desc: `(L${SERVER};ZZ)V` },
  [`${SERVER_LIFE}.SERVER_STARTING`]: { sam: "onServerStarting", desc: SERVER_ARG, hook: { owner: INTEGRATED, method: "initServer", at: "HEAD" } },
  [`${SERVER_LIFE}.SERVER_STARTED`]: { sam: "onServerStarted", desc: SERVER_ARG, hook: { owner: INTEGRATED, method: "initServer", at: "TAIL" } },
  [`${SERVER_LIFE}.SERVER_STOPPING`]: { sam: "onServerStopping", desc: SERVER_ARG, hook: { owner: SERVER, method: "stopServer", at: "HEAD" } },
  [`${SERVER_LIFE}.SERVER_STOPPED`]: { sam: "onServerStopped", desc: SERVER_ARG, hook: { owner: SERVER, method: "stopServer", at: "TAIL" } },
  // Fired by the runtime when the game makes its client-command dispatcher (first command typed).
  [`${CLIENT_COMMANDS_CB}.EVENT`]: { sam: "register", desc: "(Lcom/mojang/brigadier/CommandDispatcher;Lnet/minecraft/commands/CommandBuildContext;)V" },
  [`${CLIENT_LIFE}.CLIENT_STOPPING`]: { sam: "onClientStopping", desc: MC_ARG },
  // getTooltip(stack, context, flag, lines), after ItemStack.getTooltipLines built the list.
  [`${ITEM_TOOLTIP}.EVENT`]: {
    sam: "getTooltip",
    desc: `(L${ITEM_STACK};Lnet/minecraft/world/item/Item$TooltipContext;Lnet/minecraft/world/item/TooltipFlag;Ljava/util/List;)V`,
    hook: { owner: ITEM_STACK, method: "getTooltipLines", at: "TAIL" },
    listenerArgs: (self, args, ret, m) => {
      const ctx = paramIndex(m, "net/minecraft/world/item/Item$TooltipContext");
      const flag = paramIndex(m, "net/minecraft/world/item/TooltipFlag");
      return [self, ctx >= 0 ? args[ctx] : null, flag >= 0 ? args[flag] : null, ret];
    },
  },
};
const RENDERER_API = "net/fabricmc/fabric/api/client/renderer/v1/";

/** Events that exist but never fire here (the integrated server runs in another worker). */
const SILENT_EVENT_OWNERS = [
  // Attack/use key presses on the client: accepted, don't fire yet (no hook on the attack key).
  "net/fabricmc/fabric/api/event/client/player/ClientPreAttackCallback",
  // Server tick and lifecycle events fire in the server worker (BUILTIN_EVENTS); the other server events don't yet.
  "net/fabricmc/fabric/api/event/lifecycle/v1/ServerWorldEvents",
  "net/fabricmc/fabric/api/event/lifecycle/v1/ServerLevelEvents",
  "net/fabricmc/fabric/api/event/lifecycle/v1/ServerChunkEvents",
  "net/fabricmc/fabric/api/event/lifecycle/v1/ServerBlockEntityEvents",
  "net/fabricmc/fabric/api/event/lifecycle/v1/ServerEntityEvents",
  "net/fabricmc/fabric/api/networking/v1/Server",
  "net/fabricmc/fabric/api/client/networking/v1/ClientPlayConnectionEvents",
  "net/fabricmc/fabric/api/client/networking/v1/ClientConfigurationConnectionEvents",
  // Accepted, never fire here (limits): custom tooltip components need game-interface proxies;
  // creative tab contents come from the server's registries.
  "net/fabricmc/fabric/api/client/rendering/v1/ClientTooltipComponentCallback",
  "net/fabricmc/fabric/api/creativetab/v1/",
  // Server commands run in the integrated server's worker (client commands are wired to chat).
  "net/fabricmc/fabric/api/command/v2/CommandRegistrationCallback",
  // Integrated-server and gameplay events (census): accepted, they don't fire here yet.
  "net/fabricmc/fabric/api/event/lifecycle/v1/CommonLifecycleEvents",
  "net/fabricmc/fabric/api/entity/event/v1/",
  "net/fabricmc/fabric/api/event/player/",
  "net/fabricmc/fabric/api/loot/",
  "net/fabricmc/fabric/api/client/networking/v1/ServerboundPlayChannelEvents",
  "net/fabricmc/fabric/api/networking/v1/ServerPlayConnectionEvents",
  "net/fabricmc/fabric/api/message/v1/ServerMessageEvents",
  "net/fabricmc/fabric/api/client/rendering/v1/LivingEntityFeatureRendererRegistrationCallback",
  "net/fabricmc/fabric/api/client/rendering/v1/world/",
  "net/fabricmc/fabric/api/client/rendering/v1/WorldRenderEvents",
  "net/fabricmc/fabric/api/client/rendering/v1/level/",
  "net/fabricmc/fabric/api/networking/v1/context/",
  "net/fabricmc/fabric/api/networking/v1/EntityTrackingEvents",
  "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientEntityEvents",
  "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientChunkEvents",
  "net/fabricmc/fabric/api/client/recipe/v1/sync/",
  "net/fabricmc/fabric/api/client/message/v1/ClientReceiveMessageEvents",
  "net/fabricmc/fabric/api/client/message/v1/ClientSendMessageEvents",
  "net/fabricmc/fabric/api/client/rendering/v1/LivingEntityRenderLayerRegistrationCallback",
  // Census (run for 920f835): accepted, don't fire here. Chat decoration runs on the server;
  // channel registration is networking; model and item-decoration callbacks have no hook yet.
  "net/fabricmc/fabric/api/message/v1/ServerMessageDecoratorEvent",
  "net/fabricmc/fabric/api/networking/v1/ClientboundPlayChannelEvents",
  "net/fabricmc/fabric/api/client/networking/v1/C2SPlayChannelEvents",
  "net/fabricmc/fabric/api/client/rendering/v1/BuiltInBlockModelsCallback",
  "net/fabricmc/fabric/api/client/rendering/v1/InvalidateRenderStateCallback",
  "net/fabricmc/fabric/api/client/rendering/v1/ExtractItemDecorationsCallback",
  "net/fabricmc/fabric/api/event/client/player/ClientHotbarScrollEvents",
];
/** Client command builders and their source (see JClientCommandSource). */
const COMMAND_OWNERS = [CLIENT_COMMANDS, COMMAND_SOURCE];
/**
 * Content registries and server-side hooks of library mods: accepted with no effect here (game
 * content comes from the integrated server and the client's own registries). Calls return stand-ins.
 */
const NO_EFFECT_OWNERS = [
  "net/fabricmc/fabric/api/resource/v1/",
  "net/fabricmc/fabric/api/registry/",
  "net/fabricmc/fabric/api/event/registry/",
  "net/fabricmc/fabric/api/command/v2/ArgumentTypeRegistry",
  "net/fabricmc/fabric/api/recipe/v1/",
  "net/fabricmc/fabric/api/attachment/v1/",
  "net/fabricmc/fabric/api/biome/v1/",
  "net/fabricmc/fabric/api/object/builder/v1/",
  "net/fabricmc/fabric/api/client/particle/v1/",
  "net/fabricmc/fabric/api/particle/v1/",
  "net/fabricmc/fabric/api/datagen/v1/",
  "net/fabricmc/fabric/api/networking/v1/PlayerLookup",
  "net/fabricmc/fabric/api/lookup/v1/",
  "net/fabricmc/fabric/api/transfer/v1/",
  // Client content registries (renderers, model layers, colors, fluids, models): mod content needs
  // a catalog build; accepted so the rest of the mod runs.
  "net/fabricmc/fabric/api/client/rendering/v1/ModelLayerRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/EntityRendererRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/BlockEntityRendererRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/BlockColorRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/ItemColorRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/ColorProviderRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/PictureInPictureRendererRegistry",
  "net/fabricmc/fabric/api/client/rendering/v1/ArmorRenderer",
  "net/fabricmc/fabric/api/client/render/fluid/v1/",
  "net/fabricmc/fabric/api/client/model/loading/v1/",
  "net/fabricmc/fabric/api/blockrenderlayer/v1/",
  "net/fabricmc/fabric/api/client/rendering/v1/BlockRenderLayerMap",
  "net/fabricmc/fabric/api/tag/convention/v2/",
  "net/fabricmc/fabric/api/menu/v1/",
  "net/fabricmc/fabric/api/screenhandler/v1/",
  "net/fabricmc/fabric/api/networking/v1/FriendlyByteBufs",
  "net/fabricmc/fabric/api/networking/v1/PayloadTypeRegistry",
  "net/fabricmc/fabric/api/resource/conditions/v1/",
  "net/fabricmc/fabric/api/gamerule/v1/",
  "net/fabricmc/fabric/api/item/v1/",
  // Mods reaching into Fabric's own networking registry (impl): accepted like the API.
  "net/fabricmc/fabric/impl/networking/PayloadTypeRegistryImpl",
  // Session 3 census gaps: Fabric's renderer API (meshes, quads, custom block/item models: they don't
  // draw here, models render as vanilla), data generation (never runs in a client), Fabric's resource
  // pack and model-loading internals, colour resolvers.
  RENDERER_API,
  "net/fabricmc/fabric/impl/client/indigo/",
  "net/fabricmc/fabric/api/client/rendering/v1/BlockTintsFactory",
  "net/fabricmc/fabric/api/client/datagen/v1/",
  "net/fabricmc/fabric/impl/datagen/",
  "net/fabricmc/fabric/impl/resource/pack/",
  "net/fabricmc/fabric/impl/resource/ResourceLoaderImpl",
  "net/fabricmc/fabric/impl/client/model/loading/",
  "net/fabricmc/fabric/impl/client/rendering/ColorResolverRegistryImpl",
  "net/fabricmc/fabric/api/client/rendering/v1/ColorResolverRegistry",
  // Server configuration tasks (Puzzles Lib): added from server-side configuration events, which run
  // with the integrated server in its worker, never here.
  "net/fabricmc/fabric/api/networking/v1/FabricServerConfigurationPacketListenerImpl",
  // Reload-listener ordering keys (Traveler's Backpack), the transfer API's implementation (Tom's Simple
  // Storage) and resource conditions' registry access (SuperMartijn642's Core Lib): content and datapack
  // machinery that has no effect here.
  "net/fabricmc/fabric/api/resource/ResourceReloadListenerKeys",
  "net/fabricmc/fabric/impl/transfer/",
  "net/fabricmc/fabric/mixin/resource/conditions/",
];
/** Registration calls that are accepted and do nothing here (the thing they register can't run live). */
const ACCEPTED_STATIC_OWNERS = [
  "net/fabricmc/fabric/api/client/networking/v1/ClientPlayNetworking",
  "net/fabricmc/fabric/api/networking/v1/ServerPlayNetworking",
  "net/fabricmc/fabric/api/client/networking/v1/ClientConfigurationNetworking",
  "net/fabricmc/fabric/api/networking/v1/ServerConfigurationNetworking",
  "net/fabricmc/fabric/api/client/networking/v1/ClientLoginNetworking",
  "net/fabricmc/fabric/api/networking/v1/ServerLoginNetworking",
  "net/fabricmc/fabric/api/networking/v1/LoginPacketSender",
];

export const RENDER_STATE_KEY = "net/fabricmc/fabric/api/client/rendering/v1/RenderStateDataKey";
export const FABRIC_RENDER_STATE = "net/fabricmc/fabric/api/client/rendering/v1/FabricRenderState";
const CLIENT_TAGS = "net/fabricmc/fabric/api/tag/client/v1/ClientTags";

/**
 * Fabric's render-state data methods, which Fabric adds to the game's render states (interface
 * injection: mods call them on EntityRenderState...): answered on the page, not by the game.
 */
export function isRenderStateData(name: string, desc: string): boolean {
  return desc.includes(`L${RENDER_STATE_KEY};`) ? ["setData", "getData", "getDataOrDefault"].includes(name) : name === "clearExtraData" && desc === "()V";
}

/** Fabric Loader's default language adapter (DefaultLanguageAdapter.INSTANCE.create): makes a mod object by class name. */
export class JLanguageAdapter {}
const ADAPTER = new JLanguageAdapter();
const LANG_ADAPTER = "net/fabricmc/loader/impl/util/DefaultLanguageAdapter";

/** RenderStateDataKey.create(...): a key; render-state data lives per game object (Interp side table). */
export class JRenderStateKey {
  constructor(readonly name: string) {}
}

/** Census-driven additions (fabric-extra.ts). */
const EXTRA_OWNERS = [
  "net/fabricmc/fabric/api/util/TriState",
  "net/fabricmc/loader/api/metadata/CustomValue",
  "net/fabricmc/loader/api/metadata/ModOrigin",
  "net/fabricmc/loader/api/metadata/ModEnvironment",
  "net/fabricmc/loader/api/metadata/ContactInformation",
  "net/fabricmc/loader/api/ObjectShare",
  "net/fabricmc/loader/api/SemanticVersion",
  "net/fabricmc/fabric/api/networking/v1/PacketSender",
  "net/fabricmc/fabric/api/resource/ResourcePackActivationType",
];

/**
 * Fabric parts accepted with a limit the scan should report: events that never fire here, and
 * registrations that have no effect (client content: renderers, colors, models...). null otherwise.
 */
export function fabricMemberLimit(owner: string): string | null {
  if (owner === BLOCK_GETTER) return "reads biomes through Fabric's block-getter interface; it answers \"no biome data\" here";
  if (owner === CLIENT_TAGS) return "reads client-side tags, which are empty here (no local tag files are loaded)";
  if (owner.startsWith(RENDERER_API) || owner.startsWith("net/fabricmc/fabric/impl/client/indigo/")) return "draws custom block/item models through Fabric's renderer API, which has no effect here (those models render as vanilla)";
  if (SILENT_EVENT_OWNERS.some((p) => owner.startsWith(p)) && !owner.startsWith("net/fabricmc/fabric/api/client/command/")) return "uses Fabric events that never fire here (the integrated server runs separately, or the event isn't wired yet)";
  if (NO_EFFECT_OWNERS.some((p) => owner.startsWith(p))) return "registers game content or resources through Fabric API, which has no effect here (only code runs live)";
  return null;
}

/** Members the scanner accepts (everything else under net/fabricmc/fabric/api is "not live yet"). */
export function fabricMemberSupported(owner: string, name: string): boolean {
  if (owner === "net/fabricmc/loader/api/FabricLoader") return LOADER_METHODS.includes(name);
  // The pre-0.4 loader class (deprecated, still in Fabric Loader): INSTANCE is the same loader
  // (SuperMartijn642's Core Lib).
  if (owner === OLD_LOADER) return name === "INSTANCE" || name === "getInstance" || LOADER_METHODS.includes(name);
  if (owner === BLOCK_GETTER) return name === "hasBiomes" || name === "getBiomeFabric" || name === "getBlockEntityRenderData";
  // Version.parse never fails here; mods still name the exception in their catch blocks (Carpet).
  if (owner === VERSION_PARSE_EX) return true;
  // The loader's error/status window (Kiwi builds one for its config errors): no window here, no effect.
  if (owner === STATUS_TREE || owner.startsWith(`${STATUS_TREE}$`)) return true;
  if (owner === "net/fabricmc/loader/api/ModContainer") return ["getMetadata", "findPath", "getRootPath", "getRootPaths", "getRoot", "getPath", "getOrigin", "getContainingMod", "getContainedMods"].includes(name);
  if (EXTRA_OWNERS.some((p) => owner === p || owner.startsWith(`${p}$`))) return true;
  if (owner === "net/fabricmc/loader/api/MappingResolver") return true;
  if (owner === "net/fabricmc/loader/api/metadata/ModMetadata") return META_METHODS.includes(name);
  if (owner === "net/fabricmc/loader/api/Version" || owner === "net/fabricmc/loader/api/metadata/Person") return true;
  if (owner === "net/fabricmc/loader/api/entrypoint/EntrypointContainer") return ["getEntrypoint", "getProvider", "getDefinition"].includes(name);
  // A mod's preLaunch entrypoint class (an interface it implements): accepted; preLaunch runs before
  // the game starts, which a live mod never sees (it doesn't run here: limit).
  if (owner === "net/fabricmc/loader/api/entrypoint/PreLaunchEntrypoint") return true;
  // Fabric's game-test switch (Bookshelf reads it): no game tests here, false.
  if (owner === "net/fabricmc/fabric/impl/gametest/FabricGameTestRunner") return name === "ENABLED";
  // The loader's implementation singleton (Fabric's FabricLoaderImpl.INSTANCE): the same loader object.
  if (owner === "net/fabricmc/loader/impl/FabricLoaderImpl") return name === "INSTANCE" || LOADER_METHODS.includes(name);
  // The default language adapter (SuperMartijn642's Core Lib makes its modules' objects with it).
  if (owner === LANG_ADAPTER) return name === "INSTANCE" || name === "create";
  if (owner === "net/fabricmc/loader/api/LanguageAdapter") return name === "create";
  if (owner === "net/fabricmc/api/EnvType") return true;
  if (owner === "net/fabricmc/api/ClientModInitializer" || owner === "net/fabricmc/api/ModInitializer") return true;
  if (owner === "net/fabricmc/fabric/api/event/EventFactory") return name === "createArrayBacked" || name === "createWithPhases";
  if (owner === "net/fabricmc/fabric/api/event/Event") return ["register", "invoker", "addPhaseOrdering", "DEFAULT_PHASE"].includes(name);
  if (`${owner}.${name}` in BUILTIN_EVENTS) return true;
  if (owner.startsWith(`${CLIENT_TICK}$`) || owner.startsWith(`${CLIENT_LIFE}$`) || owner === ITEM_TOOLTIP) return true; // listener interfaces
  if (SILENT_EVENT_OWNERS.some((p) => owner.startsWith(p))) return true;
  if (COMMAND_OWNERS.includes(owner) || NO_EFFECT_OWNERS.some((p) => owner.startsWith(p))) return true;
  if (owner === SCREEN_EVENTS) return true; // BEFORE/AFTER_INIT fire; per-screen events (remove, render, tick) are accepted and don't fire yet
  if (PER_SCREEN_EVENTS.includes(owner) || PER_SCREEN_EVENTS.some((o) => owner.startsWith(`${o}$`))) return true;
  if (owner.startsWith(`${SCREEN_EVENTS}$`)) return true; // listener interfaces
  if (owner === SCREENS) return ["getWidgets", "getButtons", "getClient", "getMinecraft", "getTextRenderer", "getFont"].includes(name);
  if (owner === HUD_REGISTRY) return ["addFirst", "addLast", "attachElementBefore", "attachElementAfter", "replaceElement", "removeElement"].includes(name);
  if (owner.startsWith("net/fabricmc/fabric/api/client/rendering/v1/hud/") || owner.startsWith(`${HUD_CALLBACK}`)) return true;
  if (owner === "net/fabricmc/fabric/api/event/Event" && name === "DEFAULT_PHASE") return true;
  if (owner === "net/fabricmc/loader/api/ModContainer") return ["findPath", "getRootPath", "getRootPaths", "getOrigin", "getContainedMods", "getContainingMod"].includes(name);
  if (owner === "net/fabricmc/loader/api/metadata/ContactInformation") return true;
  if (owner === "net/fabricmc/fabric/api/networking/v1/PayloadTypeRegistry") return true;
  if (ACCEPTED_STATIC_OWNERS.some((p) => owner.startsWith(p))) return true;
  if (owner === "net/fabricmc/loader/api/metadata/version/VersionPredicate") return name === "parse" || name === "test";
  // Resource reload listeners: accepted; they run on no reload here (limit).
  if (owner === "net/fabricmc/fabric/api/resource/ResourceManagerHelper") return name === "get" || name === "registerReloadListener" || name === "registerBuiltinResourcePack";
  // Render-state data (Fabric's extra data on the game's render states): keys, and the data methods
  // on render states (FabricRenderState is an interface Fabric adds to them; here a page-side table).
  if (owner === RENDER_STATE_KEY) return name === "create";
  if (owner === FABRIC_RENDER_STATE) return ["setData", "getData", "getDataOrDefault", "clearExtraData"].includes(name);
  // Client tags: read from the game's tags here, which hold no local (client-only) tag files: empty (limit).
  if (owner === CLIENT_TAGS) return ["getOrCreateLocalTag", "isInLocal", "isInWithLocalFallback"].includes(name);
  // Key mappings: KeyMapping's constructor already makes the key work; it isn't added to the Controls screen.
  if (owner === "net/fabricmc/fabric/api/client/keymapping/v1/KeyMappingHelper" || owner === "net/fabricmc/fabric/api/client/keybinding/v1/KeyBindingHelper") return ["registerKeyMapping", "registerKeyBinding", "getBoundKeyOf"].includes(name);
  return false;
}

const OLD_LOADER = "net/fabricmc/loader/FabricLoader";
const VERSION_PARSE_EX = "net/fabricmc/loader/api/VersionParsingException";
const STATUS_TREE = "net/fabricmc/loader/impl/gui/FabricStatusTree";
const LOADER_METHODS = ["getRawGameVersion", "invokeEntrypoints", "getInstance", "isModLoaded", "getModContainer", "getAllMods", "getEnvironmentType", "isDevelopmentEnvironment", "getEntrypointContainers", "getEntrypoints", "getConfigDir", "getGameDir", "getConfigDirectory", "getGameDirectory", "getMappingResolver", "getObjectShare", "getLaunchArguments"];
const META_METHODS = ["getContact", "getId", "getName", "getVersion", "getDescription", "getAuthors", "getContributors", "getType", "getEnvironment", "containsCustomValue", "getCustomValue", "getCustomValues", "getProvides", "getLicense", "getIconPath", "getDependencies"];
const LOADER = new JFabricLoader();

/** Screens.getWidgets(screen): a live view; add/remove go through the screen's own widget methods. */
export class JScreenWidgets {
  constructor(readonly screen: unknown) {}
}

export const isFabricObject = (v: unknown): boolean =>
  v instanceof JScreenWidgets || v instanceof JBlockEntityTypeBuilder || v instanceof JFabricEvent || v instanceof JFabricLoader || v instanceof JFabricStub || v instanceof JEnvType ||
  v instanceof JRenderStateKey || v instanceof JLanguageAdapter || v instanceof JModContainer || v instanceof JModMetadata || v instanceof JFabricVersion || v instanceof JPerson || v instanceof JEntrypointContainer || v instanceof JVersionPredicate || v instanceof JClientCommandSource || v instanceof JMappingResolver || extra.isExtraObject(v);

export function fabricInstanceOf(v: unknown, cls: string): boolean | undefined {
  const L = "net/fabricmc/loader/api/";
  if (v instanceof JClientCommandSource) return cls === COMMAND_SOURCE || cls === "net/minecraft/commands/SharedSuggestionProvider";
  if (v instanceof JMappingResolver) return cls === "net/fabricmc/loader/api/MappingResolver";
  if (extra.isExtraObject(v)) return extra.extraInstanceOf(v, cls);
  if (v instanceof JFabricLoader) return cls === `${L}FabricLoader` || cls === OLD_LOADER;
  if (v instanceof JFabricStub && v.what.startsWith(STATUS_TREE)) return cls === STATUS_TREE || cls.startsWith(`${STATUS_TREE}$`);
  if (v instanceof JFabricStub && v.type) return cls === v.type || cls === "java/lang/Object";
  if (v instanceof JModContainer) return cls === `${L}ModContainer`;
  if (v instanceof JModMetadata) return cls === `${L}metadata/ModMetadata`;
  if (v instanceof JFabricVersion) return cls === `${L}Version` || cls === `${L}SemanticVersion` || cls === "java/lang/Comparable";
  if (v instanceof JPerson) return cls === `${L}metadata/Person`;
  if (v instanceof JEntrypointContainer) return cls === `${L}entrypoint/EntrypointContainer`;
  if (v instanceof JFabricEvent) return cls === "net/fabricmc/fabric/api/event/Event";
  if (v instanceof JScreenWidgets) return cls === "java/util/List" || cls === "java/util/Collection" || cls === "java/lang/Iterable";
  if (v instanceof JEnvType) return cls === "net/fabricmc/api/EnvType" || cls === "java/lang/Enum";
  if (v instanceof JBlockEntityTypeBuilder) return cls === BE_BUILDER;
  return undefined;
}

export function fabricToString(v: unknown): string | null {
  if (v instanceof JFabricVersion) return v.s;
  if (v instanceof JEnvType) return v.name;
  if (v instanceof JPerson) return v.name;
  if (v instanceof JModContainer) return `${v.info.id} ${v.info.version}`;
  return null;
}
const ENV = { CLIENT: new JEnvType("CLIENT"), SERVER: new JEnvType("SERVER") };
export const NOT_FABRIC = Symbol("not fabric");

function services(vm: VM): FabricServices {
  const s = (vm as { fabric?: FabricServices }).fabric;
  if (!s) throw new HostError("UNSUPPORTED", "Fabric API is not available in this runtime");
  return s;
}

function eventFor(vm: VM, key: string, builtin: BuiltinEvent | null): JFabricEvent {
  const s = services(vm);
  let e = s.events.get(key);
  if (!e) s.events.set(key, (e = new JFabricEvent(key, null, builtin)));
  return e;
}

let customEvents = 0;

export function fabricGetStatic(owner: string, name: string, vm: VM): unknown {
  if (owner === "net/fabricmc/api/EnvType") return name === "CLIENT" ? ENV.CLIENT : name === "SERVER" ? ENV.SERVER : NOT_FABRIC;
  {
    const r = extra.extraGetStatic(owner, name);
    if (r !== extra.NOT_EXTRA) return r;
  }
  if (owner === "net/fabricmc/fabric/api/event/Event" && name === "DEFAULT_PHASE") {
    // Fabric's own value, fabric:default: mods cast it to Identifier (Balm's mapPhase, run 48978382008).
    try {
      const id = vm.invokeStaticGame?.("net/minecraft/resources/Identifier", "fromNamespaceAndPath", "(Ljava/lang/String;Ljava/lang/String;)Lnet/minecraft/resources/Identifier;", ["fabric", "default"]);
      if (id) return id;
    } catch {
      // the stand-in below
    }
    return new JFabricStub("Event.DEFAULT_PHASE");
  }
  if (owner === "net/fabricmc/fabric/impl/gametest/FabricGameTestRunner" && name === "ENABLED") return 0;
  if (owner === "net/fabricmc/loader/impl/FabricLoaderImpl" && name === "INSTANCE") return LOADER;
  if (owner === OLD_LOADER && name === "INSTANCE") return LOADER;
  if (owner.startsWith(STATUS_TREE) && /^[A-Z_]+$/.test(name)) return new JFabricStub(`${owner}.${name}`);
  if (owner === LANG_ADAPTER && name === "INSTANCE") return ADAPTER;
  // The vanilla HUD parts' ids: what HudElementRegistry's attach/replace take (vanilla parts stay as they are).
  // Fabric's ids for the vanilla HUD layers are Identifiers ("minecraft:hotbar"...): mods cast them and
  // hand them back (Puzzles Lib's GuiLayersContext, Pick Up Notifier, run 48999130076).
  if (owner === "net/fabricmc/fabric/api/client/rendering/v1/hud/VanillaHudElements" && /^[A-Z_]+$/.test(name)) {
    try {
      const id = vm.invokeStaticGame?.("net/minecraft/resources/Identifier", "withDefaultNamespace", "(Ljava/lang/String;)Lnet/minecraft/resources/Identifier;", [name.toLowerCase()]);
      if (id) return id;
    } catch {
      // the stand-in below
    }
    return new JFabricStub(`${owner}.${name}`, "net/minecraft/resources/Identifier");
  }
  if (NO_EFFECT_OWNERS.some((p) => owner.startsWith(p))) return new JFabricStub(`${owner}.${name}`);
  const key = `${owner}.${name}`;
  const builtin = BUILTIN_EVENTS[key];
  if (builtin) return eventFor(vm, key, builtin);
  if (SILENT_EVENT_OWNERS.some((p) => owner.startsWith(p))) return eventFor(vm, key, null);
  return NOT_FABRIC;
}

const BLOCK_GETTER = "net/fabricmc/fabric/api/blockgetter/v2/FabricBlockGetter";

/**
 * Methods Fabric API adds to game classes through its interfaces, called on a game object, that the
 * page answers. FabricBlockGetter: its default answers (no biome data, Fabric's documented default for
 * getters that don't provide it): mods check hasBiomes() first (Fusion's connected textures).
 */
export function fabricOnGameObject(owner: string, name: string, desc: string): unknown {
  if (owner === BLOCK_GETTER) {
    if (name === "hasBiomes" && desc === "()Z") return 0;
    if (name === "getBiomeFabric") return null;
    // Callers must check the value (Fabric's docs); null here: their fallback path runs.
    if (name === "getBlockEntityRenderData") return null;
  }
  return NOT_FABRIC;
}

/** `new` of a Fabric class the runtime stands in for (the loader's status window: no window here). */
export function fabricConstruct(owner: string, _desc: string, _args: unknown[], _vm: VM): unknown {
  if (owner === STATUS_TREE || owner.startsWith(`${STATUS_TREE}$`)) return new JFabricStub(owner);
  return NOT_FABRIC;
}

export function fabricInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  switch (owner) {
    case "net/fabricmc/fabric/api/event/EventFactory": {
      if (name !== "createArrayBacked" && name !== "createWithPhases") break;
      // createArrayBacked(Class, Function) | (Class, emptyInvoker, Function); createWithPhases(Class, Function, Identifier[])
      const factory = name === "createWithPhases" ? args[1] : args[args.length - 1];
      return new JFabricEvent(`custom#${++customEvents}`, { fn: factory, vm, type: args[0] }, null);
    }
    case "net/fabricmc/loader/api/FabricLoader":
    case OLD_LOADER:
      if (name === "getInstance") return LOADER;
      break;
    case "net/fabricmc/fabric/api/networking/v1/PayloadTypeRegistry":
      return new JFabricStub(`PayloadTypeRegistry.${name}`);
    case "net/fabricmc/fabric/api/resource/ResourceManagerHelper":
      // A mod's built-in resource pack: offered in the Resource Packs screen (the page finds the jar's
      // resourcepacks/<path>/ folder itself, src/web/page.ts modPackPath; ModPacks.java): true.
      if (name === "registerBuiltinResourcePack") return 1;
      return new JFabricStub(`ResourceManagerHelper.${name}`);
    case "net/fabricmc/fabric/api/client/keymapping/v1/KeyMappingHelper":
    case "net/fabricmc/fabric/api/client/keybinding/v1/KeyBindingHelper":
      if (name === "registerKeyMapping" || name === "registerKeyBinding") return args[0];
      // The key a mapping is bound to now (Fabric reads KeyMapping's own field; the build bridges it).
      if (name === "getBoundKeyOf" && vm.getGameField) return vm.getGameField("net/minecraft/client/KeyMapping", "key", "Lcom/mojang/blaze3d/platform/InputConstants$Key;", args[0]);
      break;
    case CLIENT_COMMANDS:
      // literal(name) / argument(name, type): brigadier's own builders, made by the game.
      if (!vm.invokeStaticGame) break;
      if (name === "literal") return vm.invokeStaticGame("com/mojang/brigadier/builder/LiteralArgumentBuilder", "literal", "(Ljava/lang/String;)Lcom/mojang/brigadier/builder/LiteralArgumentBuilder;", args);
      if (name === "argument") return vm.invokeStaticGame("com/mojang/brigadier/builder/RequiredArgumentBuilder", "argument", "(Ljava/lang/String;Lcom/mojang/brigadier/arguments/ArgumentType;)Lcom/mojang/brigadier/builder/RequiredArgumentBuilder;", args);
      if (name === "getActiveDispatcher") return services(vm).commandDispatcher?.() ?? null;
      break;
    case "net/fabricmc/loader/api/metadata/version/VersionPredicate":
      if (name === "parse") return new JVersionPredicate(String(args[0]));
      break;
    case "net/fabricmc/loader/api/SemanticVersion":
    case "net/fabricmc/loader/api/Version":
      if (name === "parse") return new JFabricVersion(vm.str(args[0]));
      break;
    case SCREEN_EVENTS:
    case PER_SCREEN_EVENTS[0]:
    case PER_SCREEN_EVENTS[1]:
      if (desc.endsWith(")Lnet/fabricmc/fabric/api/event/Event;")) return eventFor(vm, `${owner}.${name}#screen`, null);
      break;
    case SCREENS: {
      if (name === "getWidgets" || name === "getButtons") return new JScreenWidgets(args[0]);
      if (name === "getClient" || name === "getMinecraft") return services(vm).minecraft();
      if ((name === "getTextRenderer" || name === "getFont") && vm.invokeVirtual) return vm.invokeVirtual(SCREEN, "getFont", "()Lnet/minecraft/client/gui/Font;", args[0], []);
      break;
    }
    case HUD_REGISTRY: {
      // addFirst(id, element); addLast(id, element); attachElementBefore/After(anchor, id, element).
      const s = services(vm);
      if (name === "addFirst" || name === "addLast" || name === "attachElementBefore" || name === "attachElementAfter") {
        const key = `${HUD_REGISTRY}#${name === "addFirst" || name === "attachElementBefore" ? "first" : "last"}`;
        eventFor(vm, key, BUILTIN_EVENTS[key]).listeners.push({ fn: args[args.length - 1], vm, modId: s.modId });
        s.listenersChanged();
        return undefined;
      }
      if (name === "replaceElement" || name === "removeElement") return undefined; // vanilla HUD parts stay
      break;
    }
    case "net/fabricmc/fabric/api/resource/v1/ResourceLoader":
      // Fabric's resource loader v1 (26.x mods): a built-in pack, offered as above: true.
      if (name === "registerBuiltinPack" && desc.endsWith(")Z")) return 1;
      break;
    case "net/fabricmc/fabric/api/creativetab/v1/CreativeModeTabEvents":
      // modifyOutputEvent(key) etc.: an event that never fires here.
      if (desc.endsWith(")Lnet/fabricmc/fabric/api/event/Event;")) return eventFor(vm, `${owner}.${name}#${vm.str(args[0] ?? "")}`, null);
      break;
  }
  {
    const r = extra.extraInvokeStatic(owner, name, desc, args, vm);
    if (r !== extra.NOT_EXTRA) return r;
  }
  if (ACCEPTED_STATIC_OWNERS.some((p) => owner.startsWith(p))) {
    return desc.endsWith(")Z") ? 0 : desc.endsWith(")V") ? undefined : null; // nothing is sent or received
  }
  if (owner === RENDER_STATE_KEY && name === "create") return new JRenderStateKey(typeof args[0] === "string" ? args[0] : "data");
  if (owner === CLIENT_TAGS) {
    if (name === "getOrCreateLocalTag") return newStringSet([]);
    if (desc.endsWith(")Z")) return 0;
  }
  // FabricCreativeModeTab.builder(): the game's own tab builder (Fabric places its tabs on extra pages;
  // here: the top row, column 0). Registering the tab needs the registry window of entrypoints.
  if (owner === "net/fabricmc/fabric/api/creativetab/v1/FabricCreativeModeTab" && name === "builder" && desc === "()Lnet/minecraft/world/item/CreativeModeTab$Builder;" && vm.invokeStaticGame && vm.getGameField) {
    const row = vm.getGameField("net/minecraft/world/item/CreativeModeTab$Row", "TOP", "Lnet/minecraft/world/item/CreativeModeTab$Row;", null);
    return vm.invokeStaticGame("net/minecraft/world/item/CreativeModeTab", "builder", "(Lnet/minecraft/world/item/CreativeModeTab$Row;I)Lnet/minecraft/world/item/CreativeModeTab$Builder;", [row, 0]);
  }
  // FabricParticleTypes.simple(): a real game particle type, so Registry.register and casts to
  // ParticleType work (Falling Leaves, Particle Rain: "object cannot be cast to ParticleType"). The
  // registry stays frozen (the type isn't registered); spawning one is then the mod's own part.
  // complex(...) (a ParticleType with the mod's own options codec; Falling Leaves, run 48978382008): a
  // SimpleParticleType stands in. It is a ParticleType, so the casts pass; the mod's own options carry
  // the data, and the codecs only matter for sending particles over the network.
  if (owner === "net/fabricmc/fabric/api/particle/v1/FabricParticleTypes" && (name === "simple" || name === "complex") && /\)Lnet\/minecraft\/core\/particles\/(Simple)?ParticleType;$/.test(desc) && vm.newGameObject) {
    try {
      const always = name === "simple" && args.length && typeof args[0] === "number" ? args[0] : desc.startsWith("(Z") && typeof args[0] === "number" ? args[0] : 0;
      return vm.newGameObject("net/minecraft/core/particles/SimpleParticleType", "(Z)V", [always]);
    } catch {
      // A build without that constructor (TeaVM inlines most constructors: run 48978382008 still gave the
      // stand-in): a vanilla particle type of the same class instead, so casts and registration pass.
      for (const f of ["CHERRY_LEAVES", "POOF"]) {
        try {
          const t = vm.getGameField?.("net/minecraft/core/particles/ParticleTypes", f, "Lnet/minecraft/core/particles/SimpleParticleType;", null);
          if (t) return t;
        } catch {
          // next one
        }
      }
    }
  }
  if (owner === BE_BUILDER && name === "create") {
    const blocks = args[1] instanceof JArray ? Array.from(args[1].data as ArrayLike<unknown>) : args.slice(1);
    return new JBlockEntityTypeBuilder(args[0], blocks);
  }
  if (NO_EFFECT_OWNERS.some((p) => owner.startsWith(p))) return stubResult(name, desc, vm);
  return NOT_FABRIC;
}

/** What a no-effect Fabric call returns: nothing, false, an empty Optional/list, or another stand-in. */
function stubResult(name: string, desc: string, vm: VM): unknown {
  const ret = desc.slice(desc.indexOf(")") + 1);
  if (ret === "V") return undefined;
  if (ret.length === 1) return 0;
  if (ret === "Ljava/util/Optional;") return new JOptional(null);
  if (ret === "Ljava/util/List;" || ret === "Ljava/util/Collection;" || ret === "Ljava/lang/Iterable;" || ret === "Ljava/util/Set;") return vm.newList([]);
  if (ret === "Ljava/lang/String;") return "";
  return new JFabricStub(name, ret.startsWith("Lnet/fabricmc/") ? ret.slice(1, -1) : null);
}

export function fabricInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (self instanceof JBlockEntityTypeBuilder) {
    switch (name) {
      case "addBlock":
        self.blocks.push(args[0]);
        return self;
      case "addBlocks":
        for (const x of args[0] instanceof JArray ? Array.from(args[0].data as ArrayLike<unknown>) : args) self.blocks.push(x);
        return self;
      case "build":
        return buildBlockEntityType(self, vm);
    }
    return NOT_FABRIC;
  }
  if (extra.isExtraObject(self)) {
    const r = extra.extraInvokeVirtual(self, name, desc, args, vm, null);
    return r === extra.NOT_EXTRA ? NOT_FABRIC : r;
  }
  if (self instanceof JMappingResolver) {
    switch (name) {
      case "mapClassName":
      case "unmapClassName":
        return args[1];
      case "mapFieldName":
      case "mapMethodName":
        return args[2];
      case "getCurrentRuntimeNamespace":
        return "named";
      case "getNamespaces":
        return vm.newList(["named", "official", "intermediary"]);
    }
    return NOT_FABRIC;
  }
  if (self instanceof JClientCommandSource) {
    const s = services(vm);
    const mc = () => s.minecraft();
    const mcField = (field: string, type: string) => {
      const m = mc();
      return m && vm.getGameField ? vm.getGameField("net/minecraft/client/Minecraft", field, type, m) : null;
    };
    switch (name) {
      case "sendFeedback":
        self.chat(args[0], false);
        return undefined;
      case "sendError":
        self.chat(args[0], true);
        return undefined;
      case "getClient":
        return mc();
      case "getPlayer":
      case "getEntity":
        return mcField("player", "Lnet/minecraft/client/player/LocalPlayer;");
      case "getWorld":
        return mcField("level", "Lnet/minecraft/client/multiplayer/ClientLevel;");
      case "getMeta":
        return null;
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
      case "toString":
        return "FabricClientCommandSource";
      case "getOnlinePlayerNames":
      case "getAllTeams":
      case "getCustomTabSugggestions":
      case "getSelectedEntities":
        return vm.newList([]);
      case "hasPermission":
        return 1;
    }
    if (name === "getPosition" || name === "getRotation") {
      const p = mcField("player", "Lnet/minecraft/client/player/LocalPlayer;");
      if (!p || !vm.invokeVirtual) return null;
      return name === "getPosition" ? vm.invokeVirtual("net/minecraft/world/entity/Entity", "position", "()Lnet/minecraft/world/phys/Vec3;", p, []) : vm.invokeVirtual("net/minecraft/world/entity/Entity", "getRotationVector", "()Lnet/minecraft/world/phys/Vec2;", p, []);
    }
    throw new HostError("UNSUPPORTED", `FabricClientCommandSource.${name} is not available live`);
  }
  if (self instanceof JFabricEvent) {
    if (name === "register") {
      const fn = args[args.length - 1];
      const s = services(vm);
      self.listeners.push({ fn, vm, modId: s.modId });
      if (self.builtin) s.listenersChanged();
      if (self.builtin?.fireOnRegister) {
        const mc = s.minecraft();
        s.call(s.modId, () => callListener(vm, fn, self.builtin!, [mc]));
      }
      return undefined;
    }
    if (name === "addPhaseOrdering") return undefined;
    if (name === "invoker") {
      if (!self.factory) throw new HostError("UNSUPPORTED", `invoker() of built-in Fabric event ${self.key}`);
      // The factory turns the listener array into one invoker (mod code). Listeners of other mods
      // live in other VMs and are left out.
      const own = self.listeners.filter((l) => l.vm === self.factory!.vm).map((l) => l.fn);
      const t = self.factory.type instanceof JClassRef ? self.factory.type.name : "java/lang/Object";
      return self.factory.vm.callLambda(self.factory.fn, [new JArray(t.startsWith("[") ? `[${t}` : `[L${t};`, own)]);
    }
  }
  if (self instanceof JFabricLoader) {
    const s = services(vm);
    switch (name) {
      case "isModLoaded":
        return s.isModLoaded(String(args[0])) ? 1 : 0;
      case "getEnvironmentType":
        return ENV.CLIENT;
      case "isDevelopmentEnvironment":
        return 0;
      case "getAllMods":
        return vm.newList(s.mods().map((i) => new JModContainer(i)));
      case "getModContainer": {
        const info = s.mods().find((i) => i.id === String(args[0]));
        return new JOptional(info ? new JModContainer(info) : null);
      }
      case "getEntrypoints":
        return vm.newList(s.ownEntrypoints(String(args[0])));
      case "invokeEntrypoints":
        // invokeEntrypoints(key, type, Consumer): each of this mod's entrypoints for `key`.
        for (const e of s.ownEntrypoints(String(args[0]))) vm.callLambda(args[2], [e]);
        return undefined;
      case "getEntrypointContainers": {
        const own = s.mods().find((i) => i.id === s.modId) ?? { id: s.modId, name: s.modId, version: "0", description: "", authors: [] };
        return vm.newList(s.ownEntrypoints(String(args[0])).map((e) => new JEntrypointContainer(e, new JModContainer(own))));
      }
      case "getMappingResolver":
        return MAPPINGS;
      case "getObjectShare":
        return extra.objectShare();
      case "getLaunchArguments":
        return new JArray("[Ljava/lang/String;", []);
      case "getRawGameVersion":
        return "26.2";
      // Folders in the virtual mod storage (vfs.ts): nothing here reaches the device's disk.
      case "getConfigDir":
        return new JPath("/config");
      case "getGameDir":
        return new JPath("/");
      case "getConfigDirectory":
        return new JFile("/config");
      case "getGameDirectory":
        return new JFile("/");
    }
  }
  if (self instanceof JModContainer) {
    if (name === "getMetadata") return new JModMetadata(self.info);
    if (name === "toString") return fabricToString(self);
    // The jar's own files aren't a file system here.
    if (name === "findPath" || name === "getContainingMod") return new JOptional(null);
    if (name === "getRootPath" || name === "getRoot") return new JPath("/");
    if (name === "getPath") return new JPath(`/${vm.str(args[0]).replace(/^\/+/, "")}`);
    if (name === "getOrigin") return new extra.JModOrigin();
    if (name === "getRootPaths" || name === "getContainedMods") return vm.newList(name === "getRootPaths" ? [new JPath("/")] : []);
  }
  if (self instanceof JScreenWidgets) {
    const GEL = "Lnet/minecraft/client/gui/components/events/GuiEventListener;";
    if (!vm.invokeVirtual) return NOT_FABRIC;
    if ((name === "add" && desc === "(Ljava/lang/Object;)Z") || (name === "add" && desc === "(ILjava/lang/Object;)V")) {
      vm.invokeVirtual(SCREEN, "addRenderableWidget", `(${GEL})${GEL}`, self.screen, [args[args.length - 1]]);
      return desc.endsWith("Z") ? 1 : undefined;
    }
    if (name === "remove" && desc === "(Ljava/lang/Object;)Z") {
      vm.invokeVirtual(SCREEN, "removeWidget", `(${GEL})V`, self.screen, [args[0]]);
      return 1;
    }
    // Everything else reads the screen's children (a game list).
    const list = vm.invokeVirtual(SCREEN, "children", "()Ljava/util/List;", self.screen, []);
    return vm.invokeVirtual("java/util/List", name, desc, list, args);
  }
  if (self instanceof JModMetadata) {
    const i = self.info;
    switch (name) {
      case "getId":
        return i.id;
      case "getName":
        return i.name || i.id;
      case "getVersion":
        return new JFabricVersion(i.version);
      case "getDescription":
        return i.description;
      case "getAuthors":
        return vm.newList(i.authors.map((a) => new JPerson(a)));
      case "getLicense":
        return vm.newList(i.license ?? []);
      case "getContributors":
      case "getProvides":
        return vm.newList([]);
      case "getType":
        return "fabric";
      case "getEnvironment":
        return extra.fabricEnum("net/fabricmc/loader/api/metadata/ModEnvironment", "UNIVERSAL");
      case "containsCustomValue":
        return i.custom && Object.hasOwn(i.custom, vm.str(args[0])) ? 1 : 0;
      case "getCustomValue":
        return i.custom && Object.hasOwn(i.custom, vm.str(args[0])) ? new extra.JCustomValue(i.custom[vm.str(args[0])]) : null;
      case "getCustomValues": {
        const m = new JMap(true);
        for (const [k, x] of Object.entries(i.custom ?? {})) m.m.set("S" + k, [k, new extra.JCustomValue(x)]);
        return m;
      }
      case "getContact":
        return new extra.JContact(i.contact ?? {});
      case "getIconPath":
        return new JOptional(i.icon ?? null);
      case "getDependencies":
        return vm.newList([]);
    }
  }
  if (self instanceof JFabricVersion) {
    if (name === "getFriendlyString" || name === "toString") return self.s;
    const core = self.s.split(/[-+]/)[0].split(".");
    if (name === "getVersionComponentCount") return core.length;
    if (name === "getVersionComponent") return Number(core[args[0] as number] ?? 0) | 0;
    if (name === "getPrereleaseKey") return new JOptional(/-([^+]+)/.exec(self.s)?.[1] ?? null);
    if (name === "getBuildKey") return new JOptional(/\+(.+)$/.exec(self.s)?.[1] ?? null);
    if (name === "hasWildcard") return 0;
    if (name === "compareTo") return compareVersions(self.s, args[0] instanceof JFabricVersion ? args[0].s : String(args[0]));
    if (name === "equals") return args[0] instanceof JFabricVersion && args[0].s === self.s ? 1 : 0;
    if (name === "hashCode") return self.s.length;
  }
  if (self instanceof JPerson) {
    if (name === "getName" || name === "toString") return self.name;
    if (name === "getContact") return NOT_FABRIC;
  }
  if (self instanceof JVersionPredicate) {
    if (name === "test") {
      const v = args[0] instanceof JFabricVersion ? args[0].s : vm.str(args[0]);
      return satisfies(v, [self.src]) === true ? 1 : 0;
    }
    if (name === "toString") return self.src;
  }
  if (self instanceof JLanguageAdapter && name === "create") {
    // create(ModContainer mod, String value, Class<T> type): "pkg.Cls" -> new Cls(); "pkg.Cls::field" isn't supported here.
    const value = vm.str(args[1]);
    if (value.includes("::")) throw new HostError("UNSUPPORTED", `language adapter value ${value} (a static member) is not supported live`);
    if (!vm.newObject) throw new HostError("UNSUPPORTED", "the language adapter needs a mod runtime");
    return vm.newObject(value.replace(/\./g, "/"), "()V", []);
  }
  if (self instanceof JEntrypointContainer) {
    if (name === "getEntrypoint") return self.value;
    if (name === "getProvider") return self.provider;
    if (name === "getDefinition") return "";
  }
  if (self instanceof JFabricStub) return stubResult(name, desc, vm);
  if (self instanceof JEnvType) {
    if (name === "name" || name === "toString") return self.name;
    if (name === "ordinal") return self === ENV.CLIENT ? 0 : 1;
  }
  return NOT_FABRIC;
}

/** Built-in event keys fired by a game hook (owner, method, at). */
export function eventsForHook(owner: string, method: string, at: string): string[] {
  return Object.entries(BUILTIN_EVENTS)
    .filter(([, e]) => e.hook && e.hook.owner === owner && e.hook.at === at && (e.hook.method === method || (!e.hook.method.includes("(") && method.startsWith(`${e.hook.method}(`))))
    .map(([k]) => k);
}

function compareVersions(a: string, b: string): number {
  const pa = a.split(/[.+-]/), pb = b.split(/[.+-]/);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] ?? "0", y = pb[i] ?? "0";
    const nx = Number(x), ny = Number(y);
    const c = Number.isFinite(nx) && Number.isFinite(ny) ? nx - ny : x < y ? -1 : x > y ? 1 : 0;
    if (c) return c < 0 ? -1 : 1;
  }
  return 0;
}

/** Hooks the built-in events need ("owner", "method name", "HEAD"/"TAIL"): requested in every post-link weave. */
export function builtinEventHooks(): { owner: string; method: string; at: "HEAD" | "TAIL" }[] {
  const seen = new Set<string>();
  const out: { owner: string; method: string; at: "HEAD" | "TAIL" }[] = [];
  for (const e of Object.values(BUILTIN_EVENTS)) {
    if (!e.hook) continue;
    const k = `${e.hook.owner}.${e.hook.method}@${e.hook.at}`;
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...e.hook });
  }
  return out;
}
