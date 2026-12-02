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
import { HostError, HostRef, JArray, JClassRef, JOptional } from "./values.ts";
import type { VM } from "./classlib.ts";
import { JFile, JPath } from "./vfs.ts";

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
  /** Installed mods: provided ones (minecraft, java, fabricloader, Fabric API) and loaded jars. */
  mods(): FabricModInfo[];
  /** This mod's entrypoints of one key, as objects of its own VM (class instances or static members). */
  ownEntrypoints(key: string): unknown[];
}

export interface FabricModInfo {
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string[];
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
export class JEntrypointContainer {
  constructor(
    readonly value: unknown,
    readonly provider: JModContainer,
  ) {}
}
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
  if (owner === "net/fabricmc/loader/api/FabricLoader") return LOADER_METHODS.includes(name);
  if (owner === "net/fabricmc/loader/api/ModContainer") return ["getMetadata"].includes(name);
  if (owner === "net/fabricmc/loader/api/metadata/ModMetadata") return META_METHODS.includes(name);
  if (owner === "net/fabricmc/loader/api/Version" || owner === "net/fabricmc/loader/api/metadata/Person") return true;
  if (owner === "net/fabricmc/loader/api/entrypoint/EntrypointContainer") return ["getEntrypoint", "getProvider"].includes(name);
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

const LOADER_METHODS = ["getInstance", "isModLoaded", "getModContainer", "getAllMods", "getEnvironmentType", "isDevelopmentEnvironment", "getEntrypointContainers", "getEntrypoints", "getConfigDir", "getGameDir", "getConfigDirectory", "getGameDirectory"];
const META_METHODS = ["getId", "getName", "getVersion", "getDescription", "getAuthors", "getContributors", "getType", "getEnvironment", "containsCustomValue", "getCustomValue", "getProvides", "getLicense"];
const LOADER = new JFabricLoader();

export const isFabricObject = (v: unknown): boolean =>
  v instanceof JFabricEvent || v instanceof JFabricLoader || v instanceof JFabricStub || v instanceof JEnvType ||
  v instanceof JModContainer || v instanceof JModMetadata || v instanceof JFabricVersion || v instanceof JPerson || v instanceof JEntrypointContainer;

export function fabricInstanceOf(v: unknown, cls: string): boolean | undefined {
  const L = "net/fabricmc/loader/api/";
  if (v instanceof JFabricLoader) return cls === `${L}FabricLoader`;
  if (v instanceof JModContainer) return cls === `${L}ModContainer`;
  if (v instanceof JModMetadata) return cls === `${L}metadata/ModMetadata`;
  if (v instanceof JFabricVersion) return cls === `${L}Version` || cls === `${L}SemanticVersion` || cls === "java/lang/Comparable";
  if (v instanceof JPerson) return cls === `${L}metadata/Person`;
  if (v instanceof JEntrypointContainer) return cls === `${L}entrypoint/EntrypointContainer`;
  if (v instanceof JFabricEvent) return cls === "net/fabricmc/fabric/api/event/Event";
  if (v instanceof JEnvType) return cls === "net/fabricmc/api/EnvType" || cls === "java/lang/Enum";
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
      case "getAllMods":
        return vm.newList(s.mods().map((i) => new JModContainer(i)));
      case "getModContainer": {
        const info = s.mods().find((i) => i.id === String(args[0]));
        return new JOptional(info ? new JModContainer(info) : null);
      }
      case "getEntrypoints":
        return vm.newList(s.ownEntrypoints(String(args[0])));
      case "getEntrypointContainers": {
        const own = s.mods().find((i) => i.id === s.modId) ?? { id: s.modId, name: s.modId, version: "0", description: "", authors: [] };
        return vm.newList(s.ownEntrypoints(String(args[0])).map((e) => new JEntrypointContainer(e, new JModContainer(own))));
      }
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
      case "getContributors":
      case "getProvides":
      case "getLicense":
        return vm.newList([]);
      case "getType":
        return "fabric";
      case "getEnvironment":
        return NOT_FABRIC; // ModEnvironment enum: not provided
      case "containsCustomValue":
        return 0;
      case "getCustomValue":
        return null;
    }
  }
  if (self instanceof JFabricVersion) {
    if (name === "getFriendlyString" || name === "toString") return self.s;
    if (name === "compareTo") return compareVersions(self.s, args[0] instanceof JFabricVersion ? args[0].s : String(args[0]));
    if (name === "equals") return args[0] instanceof JFabricVersion && args[0].s === self.s ? 1 : 0;
    if (name === "hashCode") return self.s.length;
  }
  if (self instanceof JPerson) {
    if (name === "getName" || name === "toString") return self.name;
    if (name === "getContact") return NOT_FABRIC;
  }
  if (self instanceof JEntrypointContainer) {
    if (name === "getEntrypoint") return self.value;
    if (name === "getProvider") return self.provider;
    if (name === "getDefinition") return "";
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
