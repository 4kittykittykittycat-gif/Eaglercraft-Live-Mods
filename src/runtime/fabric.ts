/**
 * Fabric API, live edition: the small part of Fabric API and Fabric Loader that mods use most,
 * implemented in the runtime so those mods can load without the real Fabric API.
 *
 *   events      EventFactory.createArrayBacked, Event.register/invoker (mods' own events)
 *               ClientTickEvents START/END_CLIENT_TICK (fired from hooks on Minecraft.tick)
 *               ClientLifecycleEvents.CLIENT_STARTED (fires on registration: the client is running)
 *               server-side events (the integrated server runs in a worker): accepted, never fire
 *   networking  payload registration and receivers: accepted, nothing is sent or received
 *   loader      FabricLoader.getInstance(): isModLoaded, getEnvironmentType, getEntrypointContainers,
 *               getAllMods (empty), isDevelopmentEnvironment. Config and game folders: blocked (no files).
 *
 * Anything else under net/fabricmc/fabric/api is reported by the scanner as not provided live.
 * Clean-room: written from Fabric's public API surface (names and descriptors), not its sources.
 */
import { HostError, HostRef, JArray, JClassRef } from "./values.ts";
import type { VM } from "./classlib.ts";

export const FABRIC_API_VERSION = "0.0.0+livemods.1";
/** Mod ids the runtime provides because of this file. */
export const FABRIC_PROVIDED: Record<string, string> = {
  "fabric-api": FABRIC_API_VERSION,
  "fabric-api-base": FABRIC_API_VERSION,
  "fabric-lifecycle-events-v1": FABRIC_API_VERSION,
  "fabric-networking-api-v1": FABRIC_API_VERSION,
};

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
  }
  return NOT_FABRIC;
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
  hook?: { owner: string; method: string; at: "HEAD" | "TAIL" };
  fireOnRegister?: boolean;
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
/** A stand-in object whose methods do nothing (networking registries). */
export class JFabricStub {
  constructor(readonly what: string) {}
}
export class JEnvType {
  constructor(readonly name: string) {}
}

const MC = "net/minecraft/client/Minecraft";
const MC_ARG = `(L${MC};)V`;
const CLIENT_TICK = "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientTickEvents";
const CLIENT_LIFE = "net/fabricmc/fabric/api/client/event/lifecycle/v1/ClientLifecycleEvents";

export const BUILTIN_EVENTS: Record<string, BuiltinEvent> = {
  [`${CLIENT_TICK}.START_CLIENT_TICK`]: { sam: "onStartTick", desc: MC_ARG, hook: { owner: MC, method: "tick()V", at: "HEAD" } },
  [`${CLIENT_TICK}.END_CLIENT_TICK`]: { sam: "onEndTick", desc: MC_ARG, hook: { owner: MC, method: "tick()V", at: "TAIL" } },
  [`${CLIENT_LIFE}.CLIENT_STARTED`]: { sam: "onClientStarted", desc: MC_ARG, fireOnRegister: true },
  [`${CLIENT_LIFE}.CLIENT_STOPPING`]: { sam: "onClientStopping", desc: MC_ARG },
};
/** Events that exist but never fire here (the integrated server runs in another worker). */
const SILENT_EVENT_OWNERS = [
  "net/fabricmc/fabric/api/event/lifecycle/v1/Server",
  "net/fabricmc/fabric/api/networking/v1/Server",
  "net/fabricmc/fabric/api/client/networking/v1/ClientPlayConnectionEvents",
  "net/fabricmc/fabric/api/client/networking/v1/ClientConfigurationConnectionEvents",
];

/** Members the scanner accepts (everything else under net/fabricmc/fabric/api is "not live yet"). */
export function fabricMemberSupported(owner: string, name: string): boolean {
  if (owner === "net/fabricmc/loader/api/FabricLoader") return ["getInstance", "isModLoaded", "getEnvironmentType", "isDevelopmentEnvironment", "getEntrypointContainers", "getEntrypoints", "getAllMods"].includes(name);
  if (owner === "net/fabricmc/api/EnvType") return true;
  if (owner === "net/fabricmc/api/ClientModInitializer" || owner === "net/fabricmc/api/ModInitializer") return true;
  if (owner === "net/fabricmc/fabric/api/event/EventFactory") return name === "createArrayBacked" || name === "createWithPhases";
  if (owner === "net/fabricmc/fabric/api/event/Event") return ["register", "invoker", "addPhaseOrdering"].includes(name);
  if (`${owner}.${name}` in BUILTIN_EVENTS) return true;
  if (owner.startsWith(`${CLIENT_TICK}$`) || owner.startsWith(`${CLIENT_LIFE}$`)) return true; // listener interfaces
  if (SILENT_EVENT_OWNERS.some((p) => owner.startsWith(p))) return true;
  if (owner === "net/fabricmc/fabric/api/networking/v1/PayloadTypeRegistry") return true;
  if (owner.startsWith("net/fabricmc/fabric/api/client/networking/v1/ClientPlayNetworking")) return true;
  if (owner.startsWith("net/fabricmc/fabric/api/networking/v1/ServerPlayNetworking")) return true;
  return false;
}

const LOADER = new JFabricLoader();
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
  const key = `${owner}.${name}`;
  const builtin = BUILTIN_EVENTS[key];
  if (builtin) return eventFor(vm, key, builtin);
  if (SILENT_EVENT_OWNERS.some((p) => owner.startsWith(p))) return eventFor(vm, key, null);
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
      if (name === "getInstance") return LOADER;
      break;
    case "net/fabricmc/fabric/api/networking/v1/PayloadTypeRegistry":
      return new JFabricStub(`PayloadTypeRegistry.${name}`);
  }
  if (owner.startsWith("net/fabricmc/fabric/api/client/networking/v1/ClientPlayNetworking") || owner.startsWith("net/fabricmc/fabric/api/networking/v1/ServerPlayNetworking")) {
    return desc.endsWith(")Z") ? 0 : desc.endsWith(")V") ? undefined : null; // nothing is sent or received
  }
  return NOT_FABRIC;
}

export function fabricInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (self instanceof JFabricEvent) {
    if (name === "register") {
      const fn = args[args.length - 1];
      const s = services(vm);
      self.listeners.push({ fn, vm, modId: s.modId });
      if (self.builtin) s.listenersChanged();
      if (self.builtin?.fireOnRegister) {
        const mc = s.minecraft();
        s.call(s.modId, () => vm.callVirtual(fn, self.builtin!.sam, self.builtin!.desc, [mc]));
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
      case "getEntrypointContainers":
      case "getEntrypoints":
      case "getAllMods":
        return vm.newList([]);
      case "getConfigDir":
      case "getGameDir":
      case "getConfigDirectory":
      case "getGameDirectory":
        throw new HostError("SECURITY", `blocked: FabricLoader.${name} (mods have no file access here)`, `net/fabricmc/loader/api/FabricLoader.${name}`);
    }
  }
  if (self instanceof JFabricStub) return desc.endsWith(")V") ? undefined : desc.endsWith(")Z") ? 0 : null;
  if (self instanceof JEnvType) {
    if (name === "name" || name === "toString") return self.name;
    if (name === "ordinal") return self === ENV.CLIENT ? 0 : 1;
  }
  return NOT_FABRIC;
}

/** Built-in event keys fired by a game hook (owner, method, at). */
export function eventsForHook(owner: string, method: string, at: string): string[] {
  return Object.entries(BUILTIN_EVENTS)
    .filter(([, e]) => e.hook && e.hook.owner === owner && e.hook.method === method && e.hook.at === at)
    .map(([k]) => k);
}
