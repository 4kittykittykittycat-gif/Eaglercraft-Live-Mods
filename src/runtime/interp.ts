/**
 * v0 back-end: a JVM bytecode interpreter for mod handler code, written in TypeScript.
 *
 * Correct first, fast later (v1 = translator). It runs on the main thread next to the game.
 * Safety properties, enforced here rather than trusted to the mod:
 *  - No JS interop: mod code reaches only the class-library subset (classlib.ts) and the game
 *    bridge. There is no path to eval, fetch, DOM, storage or cookies.
 *  - Instruction budget per call (endless loops), call-depth limit (runaway recursion),
 *    allocation budget per call and array-length cap (memory floods).
 *  - Engine errors (HostError) cannot be caught by mod code.
 */
import { NOT_GSON, gsonInvoke } from "./gsonshim.ts";
import type { WovenCode } from "../weave/code.ts";
import { JParamType, genericSuperclass } from "./reflect.ts";
import { fabricOnGameObject, isRenderStateData, NOT_FABRIC } from "./fabric.ts";
import { ACC, parseClass, type ClassFile, type ExceptionHandler, type Member } from "../classfile.ts";
import type { MixinClass } from "../mixin.ts";
import * as lib from "./classlib.ts";
import * as more from "./jmore.ts";
import { JNativeFn, JStream, items as jItems, samFor } from "./jutil.ts";
import { insnLength } from "../hookgen/code.ts";
import {
  GameThrow,
  HostError,
  HostRef,
  JArray,
  JBox,
  JClassRef,
  JLambda,
  JObject,
  JavaThrow,
  PendingNew,
  TOP,
  defaultValue,
  dotted,
  isWide,
  parseMethodDesc,
  PEER_NONE,
  type ArrayData,
  type MethodHandleRef,
  type RClass,
} from "./values.ts";

/** How mod code reaches the game. Implemented by the client build (generated) or by a test double. */
/**
 * Classes Class.forName reports missing even when a mod ships them: Kotlin's full reflection
 * (kotlin-reflect) would read every class through Java reflection; without it the Kotlin standard
 * library uses its built-in light reflection, as on a JVM without kotlin-reflect.
 */
const NO_FORNAME = new Set(["kotlin/reflect/jvm/internal/ReflectionFactoryImpl", "kotlin/reflect/jvm/internal/impl/load/kotlin/reflect/ReflectKotlinClassFinder"]);

/**
 * The mixins an interpreter knows: its own, then (as for classes) those of the mods it imports. A library
 * mod's classes run in its users' interpreters, so its accessor mixins must be seen there too (YACL's
 * TabNavigationBarAccessor in Dynamic Crosshair's config screen, run 49045084209).
 */
class MixinTable extends Map<string, MixinView> {
  constructor(private readonly imports: () => readonly Interp[]) {
    super();
  }
  override get(k: string): MixinView | undefined {
    const v = super.get(k);
    if (v !== undefined) return v;
    for (const other of this.imports()) {
      const m = other.ownMixin(k);
      if (m) return m;
    }
    return undefined;
  }
  override has(k: string): boolean {
    return this.get(k) !== undefined;
  }
  private cache: { sig: string; all: MixinView[] } | null = null;
  /** Own views first, then each import's own (no duplicates by name); cached until any of them changes. */
  override values(): MapIterator<MixinView> {
    const imports = this.imports();
    const sig = `${super.size}|${imports.map((o) => o.ownMixinCount()).join(",")}`;
    if (!this.cache || this.cache.sig !== sig) {
      const out = new Map<string, MixinView>(super.entries());
      for (const other of imports) for (const m of other.ownMixins()) if (!out.has(m.name)) out.set(m.name, m);
      this.cache = { sig, all: [...out.values()] };
    }
    return this.cache.all.values();
  }
  ownSize(): number {
    return super.size;
  }
  ownGet(k: string): MixinView | undefined {
    return super.get(k);
  }
  ownValues(): MapIterator<MixinView> {
    return super.values();
  }
}

/**
 * The classes an interpreter knows: its own (parsed, or bytes parsed on first use) and, after
 * those, other mods' classes (library mods), looked up in load order and cached here.
 */
class ClassTable extends Map<string, RClass> {
  readonly pending = new Map<string, Uint8Array>();
  readonly imports: Interp[] = [];
  private readonly missing = new Set<string>();
  constructor(private readonly owner: Interp) {
    super();
  }
  override get(k: string): RClass | undefined {
    const v = super.get(k);
    return v !== undefined ? v : this.resolve(k);
  }
  override has(k: string): boolean {
    return super.has(k) || this.resolve(k) !== undefined;
  }
  override set(k: string, v: RClass): this {
    this.missing.clear();
    return super.set(k, v);
  }
  hasOwn(k: string): boolean {
    const v = super.get(k);
    return (v !== undefined && v.vm === this.owner) || this.pending.has(k);
  }
  /** Own lookup only (parses pending bytes), no imports: what another interpreter sees. */
  ownGet(k: string): RClass | undefined {
    const v = super.get(k);
    if (v !== undefined) return v.vm === this.owner ? v : undefined;
    const bytes = this.pending.get(k);
    if (!bytes) return undefined;
    this.pending.delete(k);
    this.owner.addClass(parseClass(bytes));
    return super.get(k);
  }
  ownValues(): IterableIterator<RClass> {
    return super.values();
  }
  private resolve(k: string): RClass | undefined {
    if (this.missing.has(k)) return undefined;
    const own = this.ownGet(k);
    if (own) return own;
    for (const other of this.imports) {
      const rc = other.ownClass(k);
      if (rc) {
        super.set(k, rc);
        return rc;
      }
    }
    if (this.missing.size > 50_000) this.missing.clear();
    this.missing.add(k);
    return undefined;
  }
  /** New imports or classes: forget negative answers. */
  changed(): void {
    this.missing.clear();
  }
}

export interface Bridge {
  /** Call a game method. self is null for static methods. Throw HostError("UNSUPPORTED") if not provided. */
  invoke(owner: string, name: string, desc: string, self: HostRef | null, args: unknown[], vm?: Interp): unknown;
  getField(owner: string, name: string, desc: string, self: HostRef | null): unknown;
  setField(owner: string, name: string, desc: string, self: HostRef | null, value: unknown, vm?: Interp): void;
  /** Optional: game-side instanceof for host objects. */
  isInstance?(ref: HostRef, cls: string): boolean;
  /** Optional: `new GameClass(...)` from mod code. */
  construct?(owner: string, desc: string, args: unknown[], vm?: Interp): unknown;
  /** Optional: mod classes extending/implementing game types (runtime/peers.ts). */
  peer?: PeerBridge;
  /** Optional: the mod object a game reference stands for (a peer the game handed back), if any. */
  modObjectOf?(ref: HostRef): unknown;
  /** Optional: a game object's runtime class name, dotted (Object.getClass()); null if the build can't tell. */
  classNameOf?(ref: HostRef): string | null;
  /** Optional: whether the build bridges a game member ("name(desc)", "<init>(desc)V", "name:desc"; "name:desc=": writable). */
  has?(owner: string, member: string): boolean;
  /** Optional: a game method's own body, not dispatched (super.m() from woven game code); throws UNSUPPORTED if not bridged. */
  invokeDirect?(owner: string, name: string, desc: string, self: HostRef, args: unknown[], vm?: Interp): unknown;
}

/** Game objects behind mod objects: subclasses compiled into the client (hookgen/peers.ts). */
export interface PeerBridge {
  /** `super(...)` from a mod class into game class `owner`: makes the game object behind `self`. Throws UNSUPPORTED if the build can't. */
  construct(vm: Interp, self: JObject, owner: string, desc: string, args: unknown[]): HostRef;
  /** The game object behind a mod object (made on demand for classes implementing game interfaces), or null. */
  hostOf(vm: Interp, self: JObject): HostRef | null;
  /** The game's own implementation of an instance method (super.m(), or one the mod doesn't override); PEER_NONE if the peer has none. */
  invokeSuper(vm: Interp, self: JObject, name: string, desc: string, args: unknown[]): unknown;
  /** A game field of a mod object: PEER_NONE if the peer has none. */
  getField(vm: Interp, self: JObject, name: string, desc: string): unknown;
  /** false if the peer has no such (writable) field. */
  setField(vm: Interp, self: JObject, name: string, desc: string, value: unknown): boolean;
  /** Supertypes of a game class or interface that peers know (instanceof on mod objects), or null. */
  supertypes(cls: string): readonly string[] | null;
  /**
   * The game's own object to use in place of mod object `target` when its method `name` fails (a
   * renderer provider the mod registered over the game's own): the game gets a working value, not null.
   */
  setFallback?(target: object, game: HostRef, name: string): void;
}

/**
 * Registries where a mod's object replaces the game's own one for a key; a failing mod provider
 * returned null and the game's ImmutableMap.put threw (BetterBlockEntities over the chest renderer,
 * run 49045084209: the whole shard's game crashed). The provider registered before is the fallback.
 */
const PROVIDER_REGISTRIES: Record<string, { field: string; iface: string; method: string }> = {
  "net/minecraft/client/renderer/blockentity/BlockEntityRenderers.register": { field: "PROVIDERS", iface: "net/minecraft/client/renderer/blockentity/BlockEntityRendererProvider", method: "create" },
  "net/minecraft/client/renderer/entity/EntityRenderers.register": { field: "PROVIDERS", iface: "net/minecraft/client/renderer/entity/EntityRendererProvider", method: "create" },
};

/** Protected fields of Java base classes mod classes extend (java.util.AbstractList.modCount). */
const JDK_PROTECTED_FIELDS = new Set(["modCount:I"]);

/** Which Java interface declares a method the class library calls on any object (bridged under that owner). */
const JDK_IFACE_OF: Record<string, string> = {
  "iterator()Ljava/util/Iterator;": "java/lang/Iterable",
  "hasNext()Z": "java/util/Iterator",
  "next()Ljava/lang/Object;": "java/util/Iterator",
  "size()I": "java/util/Collection",
  "isEmpty()Z": "java/util/Collection",
  "contains(Ljava/lang/Object;)Z": "java/util/Collection",
  "get(I)Ljava/lang/Object;": "java/util/List",
  "getKey()Ljava/lang/Object;": "java/util/Map$Entry",
  "getValue()Ljava/lang/Object;": "java/util/Map$Entry",
  "entrySet()Ljava/util/Set;": "java/util/Map",
  "keySet()Ljava/util/Set;": "java/util/Map",
  "values()Ljava/util/Collection;": "java/util/Map",
};

/** Java collection types whose unbridged default methods are emulated over iterator() on game objects. */
const COLLECTION_OWNERS = new Set(["java/util/List", "java/util/Collection", "java/util/Set", "java/lang/Iterable", "java/util/ArrayList", "java/util/Queue", "java/util/Deque", "java/util/SequencedCollection", "java/util/SortedSet", "java/util/NavigableSet", "java/util/SequencedSet", "java/util/HashSet", "java/util/LinkedHashSet", "java/util/TreeSet", "java/util/LinkedList", "java/util/ArrayDeque"]);
/** Collection methods the build bridges on java/util/Collection (and iterator() on Iterable), for any collection type. */
const VIA_COLLECTION = new Set(["size()I", "isEmpty()Z", "contains(Ljava/lang/Object;)Z", "add(Ljava/lang/Object;)Z", "remove(Ljava/lang/Object;)Z", "clear()V"]);

export interface InterpLimits {
  maxInstructions: number; // per top-level call
  maxDepth: number;
  maxArrayLength: number;
  maxAllocBytes: number; // per top-level call (approximate)
}

export const DEFAULT_LIMITS: InterpLimits = {
  maxInstructions: 2_000_000, // an endless loop is stopped in tens of ms; slow-but-finishing code meets the frame budget
  maxDepth: 200,
  maxArrayLength: 1 << 24,
  maxAllocBytes: 32 * 1024 * 1024,
};

export interface MixinView {
  name: string;
  targets: string[];
  shadowFields: Set<string>; // field names
  shadowMethods: Set<string>; // name+desc
  accessors: Map<string, { kind: "get" | "set" | "invoke"; member: string }>; // handler name+desc
  interfaces: string[];
}

export function mixinView(mx: MixinClass): MixinView {
  const accessors = new Map<string, { kind: "get" | "set" | "invoke"; member: string }>();
  for (const inj of mx.injectors) {
    if (inj.kind !== "accessor" && inj.kind !== "invoker") continue;
    const sig = parseMethodDesc(inj.handler.desc);
    const kind = inj.kind === "invoker" ? "invoke" : sig.params.length === 0 ? "get" : "set";
    accessors.set(inj.handler.name + inj.handler.desc, { kind, member: inj.methods[0].name });
  }
  return {
    name: mx.className,
    targets: mx.targets,
    shadowFields: new Set(mx.shadows.filter((s) => s.kind === "field").map((s) => s.name)),
    shadowMethods: new Set(mx.shadows.filter((s) => s.kind === "method").map((s) => s.name + s.desc)),
    accessors,
    interfaces: mx.addedInterfaces,
  };
}

const NO = lib.NOT_BUILTIN;
const JDK_PREFIXES = ["java/", "javax/", "jdk/", "sun/", "com/sun/"];
const isJdk = (owner: string) => JDK_PREFIXES.some((p) => owner.startsWith(p));
const dvCache = new WeakMap<Uint8Array, DataView>();

type FieldPlan =
  | { kind: "mod"; ref: { owner: string; name: string; desc: string }; wide: boolean; rc: RClass; sideKey: string }
  | { kind: "mixin"; ref: { owner: string; name: string; desc: string }; wide: boolean; mv: MixinView; rc: RClass; sideKey: string }
  | { kind: "shadow"; ref: { owner: string; name: string; desc: string }; wide: boolean; mv: MixinView }
  | { kind: "external"; ref: { owner: string; name: string; desc: string }; wide: boolean };

/** A case label of a pattern-matching switch (SwitchBootstraps). */
type SwitchLabel = { cls: string } | { str: string } | { int: number } | { enumCls: string; name: string };

interface IndySite {
  desc: string;
  kind: "lambda" | "concat" | "record" | "switch";
  labels?: SwitchLabel[];
  enumSwitch?: boolean;
  recordMethod?: string;
  recordClass?: string;
  getters?: { owner: string; name: string; desc: string }[];
  iface?: string;
  sam?: string;
  samDesc?: string;
  impl?: MethodHandleRef;
  recipe?: string;
  consts?: unknown[];
}

const TYPE_TOKEN = "com/google/gson/reflect/TypeToken";

const LAB_NO_IMPORTED_RESOURCES = true;

export class Interp implements lib.VM {
  /** Mod TypeToken subclasses (`new TypeToken<X>() {}`) and their X. */
  private readonly typeTokens = new WeakMap<JObject, unknown>();
  private readonly classes = new ClassTable(this);
  private readonly builtins = new Map<string, RClass>();
  private readonly mixins = new MixinTable(() => this.classes.imports);

  /** This interpreter's own mixin view of a class (not an import's): what another interpreter sees. */
  ownMixin(name: string): MixinView | undefined {
    return this.mixins.ownGet(name);
  }
  ownMixins(): MapIterator<MixinView> {
    return this.mixins.ownValues();
  }
  ownMixinCount(): number {
    return this.mixins.ownSize();
  }
  /** Game GsonBuilders that asked for pretty printing, and the Gsons they made (by reference key). */
  private readonly prettyGson = new Set<string | number>();
  /** Fields that mixins add to game objects: HostRef.key -> (mixinClass.field -> value). */
  private readonly side = new Map<string | number, Map<string, unknown>>();
  private readonly hashes = new WeakMap<object, number>();
  private hashState = 0x2545f491;
  private budget = 0;
  private depth = 0;
  /** The running methods, outermost first (class, method pairs), for Thread.getStackTrace. */
  private readonly frameCls: string[] = [];
  private readonly frameName: string[] = [];
  private allocated = 0;
  private active = false;
  /** Total instructions executed (for stats). */
  instructions = 0;

  constructor(
    readonly bridge: Bridge,
    readonly limits: InterpLimits = DEFAULT_LIMITS,
    readonly logSink: (text: string) => void = () => {},
  ) {}

  // ------------------------------------------------------------------------------------------
  // Loading

  addClass(cf: ClassFile): void {
    const methods = new Map<string, Member>();
    for (const m of cf.methods) methods.set(m.name + m.desc, m);
    const fieldDescs = new Map<string, string>();
    for (const f of cf.fields) fieldDescs.set(f.name, f.desc);
    this.classes.set(cf.name, {
      name: cf.name,
      superName: cf.superName,
      interfaces: cf.interfaces,
      cf,
      isInterface: (cf.access & ACC.INTERFACE) !== 0,
      methods,
      fieldDescs,
      statics: new Map(),
      init: 0,
      cpCache: new Map(),
      vm: this,
    });
  }

  addMixin(view: MixinView): void {
    this.mixins.set(view.name, view);
  }

  hasClass(name: string): boolean {
    return this.classes.has(name);
  }

  /** A class to parse on first use (big bundled libraries: most of their classes never run). */
  addLazyClass(name: string, bytes: Uint8Array): void {
    if (!this.classes.hasOwn(name)) this.classes.pending.set(name, bytes);
    this.classes.changed();
  }

  /**
   * Lookup.defineClass / defineHiddenClass: class bytes the mod made at run time become one more of
   * its own classes, interpreted in the same sandbox (Cardinal Components, LambDynamicLights...).
   * Defining the same name again keeps the first (a hidden class per call is one class here).
   */
  defineModClass(bytes: Uint8Array): string {
    let name: string;
    try {
      name = parseClass(bytes).name;
    } catch (err) {
      this.throwJava("java/lang/ClassFormatError", (err as Error).message);
    }
    if (this.mixins.has(name) || isJdk(name) || name.startsWith("net/minecraft/") || name.startsWith("com/mojang/")) this.throwJava("java/lang/LinkageError", `can't define ${dotted(name)} here`);
    if (!this.classes.hasOwn(name)) this.addLazyClass(name, bytes.slice());
    return name;
  }

  /** This mod's own classes (not mixins), parsed or not: what other mods can call (a library mod's API). */
  ownClassNames(): string[] {
    const out: string[] = [...this.classes.pending.keys()];
    for (const rc of this.classes.ownValues()) if (rc.cf && rc.vm === this && !this.mixins.has(rc.name)) out.push(rc.name);
    return out;
  }

  /** One of this mod's own classes (parsing it if needed), or undefined; never another mod's. */
  ownClass(name: string): RClass | undefined {
    if (this.mixins.has(name)) return undefined;
    const rc = this.classes.ownGet(name);
    return rc?.cf && rc.vm === this ? rc : undefined;
  }

  /** Another mod's classes become callable from this one (same records: statics are shared). Own classes win; earlier imports win. */
  importFrom(other: Interp): void {
    if (other !== this && !this.classes.imports.includes(other)) this.classes.imports.push(other);
    this.classes.changed();
  }

  /** This mod's own classes (not mixins), parsed so far. */
  ownClassRecords(): RClass[] {
    return [...this.classes.ownValues()].filter((rc) => rc.cf && rc.vm === this && !this.mixins.has(rc.name));
  }

  /** Forget side-table fields for a game object that no longer exists. */
  forget(key: string | number): void {
    this.side.delete(key);
  }

  // ------------------------------------------------------------------------------------------
  // Entry points (each one is a "top-level call" with fresh budgets)

  /** Call a method declared in `owner` non-virtually. self = undefined for static methods. */
  call(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown {
    return this.topLevel(() => {
      const rc = this.classes.get(owner);
      const m = rc?.methods.get(name + desc);
      if (!rc || !m || !m.code) throw new HostError("INTERNAL", `no method ${owner}.${name}${desc}`);
      if (m.access & ACC.STATIC) this.ensureInit(rc);
      return this.execute(rc, m, this.makeLocals(m, self, args));
    });
  }

  /** `new cls()` from outside (entrypoints). */
  newInstance(cls: string): JObject {
    return this.topLevel(() => {
      const rc = this.classes.get(cls);
      if (!rc) throw new HostError("UNSUPPORTED", `class ${dotted(cls)} is not in the jar`);
      this.ensureInit(rc);
      const o = new JObject(rc);
      this.construct(cls, "()V", o, [], [], []);
      return o;
    });
  }

  /**
   * Class.forName: mod classes (loaded and, by default, initialized), game classes the client has,
   * and Java classes the class library knows give a Class; anything else is a ClassNotFoundException
   * the mod can catch (optional-integration checks). A Class object only names a class: reflection
   * into game and Java classes stays blocked.
   */
  private forName(arg: unknown, init: boolean): unknown {
    if (arg === null || arg === undefined) this.throwJava("java/lang/NullPointerException", null);
    const dottedName = this.str(arg);
    const n = dottedName.replace(/\./g, "/");
    const rc = this.classes.get(n);
    if (rc?.cf && !this.mixins.has(n) && !NO_FORNAME.has(n)) {
      if (init) this.ensureInit(rc);
      return new JClassRef(n);
    }
    // Game classes all exist in the client (whether or not the bridge exposes them); reflection on them still strikes.
    const game = n.startsWith("net/minecraft/") || n.startsWith("com/mojang/") || n.startsWith("com/google/") || n.startsWith("it/unimi/");
    if (n.startsWith("[") || game || lib.knownJdkClass(n) || (!NO_FORNAME.has(n) && this.gameClass?.(n))) return new JClassRef(n);
    this.throwJava("java/lang/ClassNotFoundException", dottedName);
  }

  /** Set by the runtime: whether the client has this game/library class (Class.forName). */
  gameClass: ((name: string) => boolean) | null = null;
  private readonly gameEnums = new Set<string>();
  noteGameEnum(cls: string): void {
    this.gameEnums.add(cls);
  }
  private static readonly ENUM_SUPERS = new Set(["java/lang/Enum", "java/lang/Comparable", "java/io/Serializable", "java/lang/constant/Constable"]);
  /** Set by ModRuntime: a game enum's constants the build bridges (its static fields of its own type), or null. */
  gameEnumConstants: ((name: string) => unknown[] | null) | null = null;

  /** Set by the runtime: ServiceLoader providers (META-INF/services of the loaded mods). */
  serviceProviders: ((service: string) => string[]) | undefined = undefined;

  /** Set by the runtime: a resource of the mod's own jar (ClassLoader.getResourceAsStream), or null. */
  ownResource: ((name: string) => Uint8Array | null) | undefined = undefined;

  /**
   * A resource of the mod's jar, else of a library mod it imports (whose classes run here too): Forge
   * Config API Port's ForgeConfigApiPortConfig.loadFrom reads its default config with
   * getClass().getResourceAsStream("/forgeconfigapiport.toml") while Cut Through, Visual Workbench...
   * load it (run 49198757832: requireNonNull threw, 6 mods' setup failed).
   */
  resource: ((name: string) => Uint8Array | null) | undefined = (name) => {
    const own = this.ownResource?.(name) ?? null;
    // Bisect (lab/eighty, run 49221062639): every shard's ClientboundLoginPacket failed with a
    // ClassCastException once Forge Config API Port's dependents got further into their setup.
    if (own || LAB_NO_IMPORTED_RESOURCES) return own;
    for (const other of this.classes.imports) {
      const b = other.ownResource?.(name) ?? null;
      if (b) return b;
    }
    return null;
  };

  /** ClassLoader.loadClass: Class.forName without running static initializers. */
  forNameNoInit(name: string): unknown {
    return this.forName(name, false);
  }

  /** A game field read from runtime code (Fabric's command source: Minecraft.player...). */
  getGameField(owner: string, name: string, desc: string, self: unknown): unknown {
    return this.fromHost(desc, this.bridge.getField(owner, name, desc, self instanceof HostRef ? self : null));
  }

  /** Live weaving: `new owner(args)` as the interpreter makes it (a NEW site's original). */
  newObjectLive(owner: string, desc: string, args: unknown[]): unknown {
    const pending = new PendingNew(owner);
    const st: unknown[] = [pending];
    this.construct(owner, desc, pending, args, st, []);
    return st[0];
  }

  /** Live weaving: a game field write from woven game code (a FIELD site's original access). */
  setGameField(owner: string, name: string, desc: string, self: unknown, value: unknown): void {
    this.bridge.setField(owner, name, desc, self instanceof HostRef ? self : null, value, this);
  }

  /** A static game method from runtime code (Fabric's ClientCommands.literal -> brigadier). */
  invokeStaticGame(owner: string, name: string, desc: string, args: unknown[]): unknown {
    return this.bridgeInvoke(owner, name, desc, null, args);
  }

  /** An instance method of a game object, through the bridge (peers' fallback to the game's own provider). */
  invokeGame(owner: string, name: string, desc: string, self: HostRef, args: unknown[]): unknown {
    return this.bridgeInvoke(owner, name, desc, self, args);
  }

  /** Before a mod's provider replaces the game's own (PROVIDER_REGISTRIES), keep the old one as its fallback. */
  private keepProviderFallback(owner: string, name: string, args: unknown[]): void {
    const reg = PROVIDER_REGISTRIES[`${owner}.${name}`];
    const provider = args[1];
    if (!reg || !this.bridge.peer?.setFallback || provider == null || typeof provider !== "object" || provider instanceof HostRef) return;
    try {
      const map = this.bridge.getField(owner, reg.field, "Ljava/util/Map;", null);
      if (!(map instanceof HostRef)) return;
      const old = this.bridge.invoke("java/util/Map", "get", "(Ljava/lang/Object;)Ljava/lang/Object;", map, [args[0]], this);
      if (old instanceof HostRef) this.bridge.peer.setFallback(provider, old, reg.method);
    } catch (e) {
      // Not exposed in this build: the mod's provider runs without a fallback, as before.
      if (!(e instanceof HostError)) throw e;
    }
  }

  /** A mod-defined class (not a mixin), for reflection; null for game, library and Java classes. */
  modClass(name: string): RClass | null {
    const rc = this.classes.get(name);
    return rc?.cf && !this.mixins.has(name) ? rc : null;
  }

  /** Reflective `new` (Constructor.newInstance, Class.newInstance) from inside running mod code. */
  /** `new owner(args)` of a game class (through the bridge), from runtime code (Fabric API stand-ins). */
  newGameObject(owner: string, desc: string, args: unknown[]): unknown {
    if (!this.bridge.construct) throw new HostError("UNSUPPORTED", `new ${dotted(owner)} (game object construction)`, `${owner}.<init>${desc}`);
    return this.fromHost("L", this.bridge.construct(owner, desc, args, this));
  }

  newObject(cls: string, desc: string, args: unknown[]): unknown {
    const rc = this.modClass(cls);
    if (!rc) throw new HostError("UNSUPPORTED", `reflective new ${dotted(cls)}`);
    if (rc.cf!.access & (ACC.ABSTRACT | ACC.INTERFACE)) this.throwJava("java/lang/InstantiationException", dotted(cls));
    this.ensureInit(rc);
    const o = new JObject(rc);
    this.construct(cls, desc, o, args, [], []);
    return o;
  }

  /** A mod class's static fields (initialized first). */
  statics(rc: RClass): Map<string, unknown> {
    this.ensureInit(rc);
    return rc.statics;
  }

  /** The game called a method of a mod value through its peer: run it (JObject method, lambda, or class-library object). */
  peerInvoke(target: unknown, iface: string, name: string, desc: string, args: unknown[]): unknown {
    return this.topLevel(() => {
      if (target instanceof JObject) return this.invokeVirtual(target.cls.name, name, desc, target, args);
      if (target instanceof JLambda || target instanceof JNativeFn) return this.callLambda(target, args);
      const r = lib.invokeVirtual(target, iface, name, desc, args, this);
      if (r === NO) throw new HostError("UNSUPPORTED", `${dotted(iface)}.${name}${desc} on ${this.className(target)}`);
      return r;
    });
  }

  /** Whether a mod object's own classes implement this method (its peer then routes the game's calls to it). */
  modImplements(obj: JObject, name: string, desc: string): boolean {
    return !!obj.cls.cf && this.findMethod(obj.cls, name + desc, true) !== null;
  }

  /** Game types a mod class directly extends or implements, walking its mod superclasses: [superclass or null, interfaces]. */
  gameSupertypes(rc: RClass): { superName: string | null; interfaces: string[] } {
    const interfaces = new Set<string>();
    let superName: string | null = null;
    const seen = new Set<string>();
    const walkIface = (n: string) => {
      if (seen.has(n)) return;
      seen.add(n);
      const c = this.classes.get(n);
      if (c?.cf) c.interfaces.forEach(walkIface);
      else interfaces.add(n);
    };
    for (let c: RClass | undefined = rc; c; ) {
      c.interfaces.forEach(walkIface);
      const s = c.superName;
      if (!s || s === "java/lang/Object") break;
      const next = this.classes.get(s);
      if (!next?.cf) {
        if (!isJdk(s)) superName = s;
        break;
      }
      c = next;
    }
    return { superName, interfaces: [...interfaces].filter((i) => !i.startsWith("java/") || i.startsWith("java/util/function/") || i === "java/lang/Runnable" || i === "java/util/Comparator" || i === "java/util/concurrent/Callable") };
  }

  /** A static field of a mod class, after class init (Fabric "Class::FIELD" entrypoints). */
  getStaticField(cls: string, name: string): unknown {
    return this.topLevel(() => {
      const rc = this.classes.get(cls);
      if (!rc) throw new HostError("UNSUPPORTED", `class ${dotted(cls)} is not in the jar`);
      this.ensureInit(rc);
      return rc.statics.get(name) ?? null;
    });
  }

  /** The functional-interface method a mod class implements (its class, superclasses, interfaces). */
  private samOf(rc: RClass): { name: string; desc: string } | null {
    const seen = new Set<string>();
    const walk = (name: string | null): { name: string; desc: string } | null => {
      if (!name || seen.has(name)) return null;
      seen.add(name);
      const sam = samFor(name);
      if (sam) return sam;
      const c = this.classes.get(name);
      if (!c) return null;
      for (const i of c.interfaces) {
        const r = walk(i);
        if (r) return r;
      }
      return walk(c.superName);
    };
    return walk(rc.name);
  }

  /** Virtual call from outside. */
  invokeTop(self: unknown, name: string, desc: string, args: unknown[]): unknown {
    return this.topLevel(() => this.invokeVirtual("java/lang/Object", name, desc, self, args));
  }

  /**
   * Live weaving (src/weave/live.ts): runs a game method's woven code here. Its class record is detached
   * (not one of this VM's classes), so the method's own class and every other game class resolve through
   * the game bridge, as they do for mod code.
   */
  runDetached(rc: RClass, m: Member, self: unknown, args: unknown[]): unknown {
    return this.topLevel(() => this.execute(rc, m, this.makeLocals(m, self, args)));
  }

  /** Live weaving: game lambda bodies ("owner.lambda$x(desc)") this VM runs from their bytecode (detached class). */
  private readonly liveBodies = new Map<string, { rc: RClass; m: Member }>();
  setLiveBody(key: string, rc: RClass, m: Member): void {
    this.liveBodies.set(key, { rc, m });
  }

  /** Call a lambda or any object's method from outside (e.g. game invoking a mod callback). */
  callLambdaTop(fn: unknown, args: unknown[]): unknown {
    return this.topLevel(() => this.callLambda(fn, args));
  }

  /** Runs code of this mod for another mod's call: its own budgets if not already running; exceptions pass as they are. */
  nested<T>(fn: () => T): T {
    if (this.active) return fn();
    this.active = true;
    this.budget = this.limits.maxInstructions;
    this.depth = 0;
    this.allocated = 0;
    try {
      return fn();
    } finally {
      this.instructions += this.limits.maxInstructions - this.budget;
      this.active = false;
    }
  }

  private topLevel<T>(fn: () => T): T {
    if (this.active) return fn(); // re-entrant (game called back into mod code): share the budget
    this.active = true;
    this.budget = this.limits.maxInstructions;
    this.depth = 0;
    this.allocated = 0;
    try {
      return fn();
    } catch (err) {
      if (err instanceof JavaThrow) {
        const o = err.obj;
        const e = new HostError("UNCAUGHT", `uncaught ${dotted(o.cls.name)}${o.fields.get("@message") ? `: ${String(o.fields.get("@message"))}` : ""}`);
        e.trace = err.trace;
        throw e;
      }
      if (err instanceof RangeError && /call stack/i.test(err.message)) throw new HostError("DEPTH", "JS stack exhausted");
      throw err;
    } finally {
      this.instructions += this.limits.maxInstructions - this.budget;
      this.active = false;
    }
  }

  // ------------------------------------------------------------------------------------------
  // VM interface used by the class library

  log(text: string): void {
    this.logSink(text);
  }
  str(v: unknown): string {
    if (v instanceof JObject) {
      const s = this.invokeVirtual("java/lang/Object", "toString", "()Ljava/lang/String;", v, []);
      return s === null ? "null" : (s as string);
    }
    if (v instanceof HostRef) {
      // The game's own toString() when the build exposes Object.toString (hook list "jdk").
      try {
        const s = this.bridge.invoke("java/lang/Object", "toString", "()Ljava/lang/String;", v, []);
        if (typeof s === "string") return s;
      } catch (e) {
        if (!(e instanceof HostError)) throw e;
      }
    }
    return lib.builtinToString(v, this);
  }
  callVirtual(self: unknown, name: string, desc: string, args: unknown[]): unknown {
    // The class library calling a game object (new ArrayList<>(gameList), addAll, String.join...):
    // under the interface the build bridges that method on, not java/lang/Object.
    if (self instanceof HostRef) {
      const via = JDK_IFACE_OF[name + desc];
      if (via) return this.invokeVirtual(via, name, desc, self, args);
    }
    return this.invokeVirtual("java/lang/Object", name, desc, self, args);
  }
  throwJava(cls: string, message: string | null): never {
    const o = new JObject(this.builtinClass(cls));
    o.fields.set("@message", message);
    throw new JavaThrow(o);
  }
  builtinClass(name: string): RClass {
    const mod = this.classes.get(name);
    if (mod) return mod;
    let rc = this.builtins.get(name);
    if (!rc) {
      rc = {
        name,
        superName: lib.BUILTIN_SUPER[name] === undefined ? (name === "java/lang/Object" ? null : "java/lang/Object") : lib.BUILTIN_SUPER[name],
        interfaces: [],
        cf: null,
        isInterface: false,
        methods: new Map(),
        fieldDescs: new Map(),
        statics: new Map(),
        init: 2,
        cpCache: new Map(),
      };
      this.builtins.set(name, rc);
    }
    return rc;
  }
  alloc(bytes: number): void {
    this.allocated += bytes;
    if (this.allocated > this.limits.maxAllocBytes) throw new HostError("ALLOC", `allocation budget exceeded (${this.limits.maxAllocBytes} bytes per call)`);
  }
  /** Set by ModRuntime: Fabric API / Loader services for this mod. */
  fabric?: import("./fabric.ts").FabricServices;
  vfs?: import("./vfs.ts").Vfs;

  private readonly noValueSeen = new Set<string>();
  /** A library method that should return a value returned nothing: null/0 instead (reported once per method). */
  private noValue(owner: string, name: string, desc: string, ret: string): unknown {
    const k = `${owner}.${name}${desc}`;
    if (!this.noValueSeen.has(k) && this.noValueSeen.size < 200) {
      this.noValueSeen.add(k);
      this.log(`engine: ${dotted(owner)}.${name} returned no value; using ${ret.length === 1 ? "0" : "null"}`);
    }
    return defaultValue(ret);
  }

  newList(items: unknown[]): unknown {
    return new lib.JList(items);
  }

  identityHash(o: object): number {
    let h = this.hashes.get(o);
    if (h === undefined) {
      let x = this.hashState;
      x ^= x << 13;
      x ^= x >>> 17;
      x ^= x << 5;
      this.hashState = x | 0;
      h = x & 0x7fffffff;
      this.hashes.set(o, h);
    }
    return h;
  }
  classInfo(cls: string): { superName: string | null; interfaces: string[]; isInterface: boolean; isEnum: boolean; values: unknown[] | null } | null {
    const rc = this.classes.get(cls);
    if (!rc || !rc.cf) return null;
    const isEnum = rc.superName === "java/lang/Enum";
    let values: unknown[] | null = null;
    if (isEnum) {
      this.ensureInit(rc);
      const v = rc.statics.get("$VALUES");
      if (v instanceof JArray) values = [...(v.data as unknown[])];
      // No $VALUES (other compilers): the enum constants are its static fields marked ACC_ENUM, in order.
      else values = rc.cf.fields.filter((f) => f.access & 0x4000 && f.access & ACC.STATIC).map((f) => rc.statics.get(f.name) ?? null);
    }
    return { superName: rc.superName, interfaces: rc.interfaces, isInterface: rc.isInterface, isEnum, values };
  }

  enumValueOf(cls: string, name: string): unknown {
    const rc = this.classes.get(cls);
    if (!rc) {
      // A game enum: its bridged constants, by name.
      const values = this.gameEnumConstants?.(cls);
      if (!values) throw new HostError("UNSUPPORTED", `Enum.valueOf on non-mod class ${cls}`);
      this.noteGameEnum(cls);
      for (const v of values) if (v instanceof HostRef && this.gameEnumMethod("java/lang/Enum", "name", "()Ljava/lang/String;", v, []) === name) return v;
      this.throwJava("java/lang/IllegalArgumentException", `No enum constant ${dotted(cls)}.${name}`);
    }
    this.ensureInit(rc);
    const values = rc.statics.get("$VALUES");
    if (values instanceof JArray) {
      for (const v of values.data as unknown[]) if (v instanceof JObject && v.fields.get("@name") === name) return v;
    }
    this.throwJava("java/lang/IllegalArgumentException", `No enum constant ${dotted(cls)}.${name}`);
  }

  // ------------------------------------------------------------------------------------------
  // Class model

  private ensureInit(rc: RClass): void {
    if (rc.init !== 0 || !rc.cf) return;
    rc.init = 1;
    const sup = rc.superName ? this.classes.get(rc.superName) : undefined;
    if (sup) this.ensureInit(sup);
    const clinit = rc.methods.get("<clinit>()V");
    if (clinit?.code) this.execute(rc, clinit, new Array(clinit.code.maxLocals));
    rc.init = 2;
  }

  private superOf(rc: RClass): RClass | null {
    if (!rc.superName) return null;
    return this.classes.get(rc.superName) ?? this.builtinClass(rc.superName);
  }

  /** Method lookup starting at rc, walking superclasses, then default methods in interfaces. */
  /** Whether a mod interface has a method with a body (a default) under this name+desc. */
  private hasDefault(iface: string, key: string): boolean {
    const rc = this.classes.get(iface);
    if (!rc?.cf) return false;
    const t = this.findMethod(rc, key, true);
    return !!t && !(t.m.access & 0x0400);
  }

  private findMethod(start: RClass, key: string, virtual: boolean): { rc: RClass; m: Member } | null {
    for (let rc: RClass | null = start; rc && rc.cf; rc = this.superOf(rc)) {
      const m = rc.methods.get(key);
      if (m && (!virtual || m.code || m.access & ACC.NATIVE)) return { rc, m };
    }
    // default methods
    const seen = new Set<string>();
    const queue: string[] = [];
    for (let rc: RClass | null = start; rc && rc.cf; rc = this.superOf(rc)) queue.push(...rc.interfaces);
    while (queue.length) {
      const n = queue.shift()!;
      if (seen.has(n)) continue;
      seen.add(n);
      const irc = this.classes.get(n);
      if (!irc) continue;
      const m = irc.methods.get(key);
      if (m && m.code && !(m.access & ACC.STATIC)) return { rc: irc, m };
      queue.push(...irc.interfaces);
    }
    return null;
  }

  /** Class that declares field `name`, searching from `owner` (mod classes only). */
  private fieldOwner(owner: string, name: string): RClass | null {
    const queue = [owner];
    while (queue.length) {
      const rc = this.classes.get(queue.shift()!);
      if (!rc) continue;
      if (rc.fieldDescs.has(name)) return rc;
      queue.push(...rc.interfaces);
      if (rc.superName) queue.push(rc.superName);
    }
    return null;
  }

  private classAssignable(rc: RClass, target: string): boolean {
    const seen = new Set<string>();
    const queue: string[] = [rc.name];
    while (queue.length) {
      const n = queue.shift()!;
      if (n === target) return true;
      if (seen.has(n)) continue;
      seen.add(n);
      const c = this.classes.get(n);
      if (c) {
        queue.push(...c.interfaces);
        if (c.superName) queue.push(c.superName);
      } else {
        const sup = this.bridge.peer?.supertypes(n);
        if (sup?.includes(target)) return true;
        if (lib.builtinSubclassOf(n, target)) return true;
        if ((n === "java/lang/Enum" || lib.builtinSubclassOf(n, "java/lang/Throwable")) && target === "java/io/Serializable") return true;
        if (n === "java/lang/Enum" && target === "java/lang/Comparable") return true;
        const s = lib.BUILTIN_SUPER[n];
        if (s) queue.push(s);
        const ifs = lib.JDK_INTERFACE_SUPERS[n];
        if (ifs) queue.push(...ifs);
      }
    }
    return false;
  }

  isInstance(v: unknown, cls: string): boolean {
    if (v === null || v === undefined) return false;
    if (cls === "java/lang/Object") return true;
    if (v instanceof JObject) {
      if (this.classAssignable(v.cls, cls)) return true;
      // A mod class extending a game class that a mixin gives an interface (an accessor): as on the JVM,
      // where the mixed-in interface is on the game class (Entity Culling's screen as ScreenAccessor).
      if (v.host && this.mixinInterfaceOf(v.host, cls)) return true;
      // The same before its game part is made (a cast in its own constructor, or a peer the build lacks):
      // by the game superclass the class file names (YACL's ScrollableNavigationBar as its
      // TabNavigationBarAccessor, in its constructor: Dynamic Crosshair, Controlling..., run 49045084209).
      if (!v.host) {
        const sup = this.gameSupertypes(v.cls).superName;
        if (sup && this.mixinInterfaceOfClass(sup, cls)) return true;
      }
      // A mod class extending a Java collection: what its class-library collection is (Map, List...).
      const d = lib.delegateOf(v);
      return d !== undefined && d !== v ? this.isInstance(d, cls) : false;
    }
    if (v instanceof JArray) {
      if (cls === v.type || cls === "java/lang/Cloneable" || cls === "java/io/Serializable") return true;
      return this.arrayAssignable(v.type, cls);
    }
    if (v instanceof HostRef) {
      if (v.cls === cls) return true;
      if (this.gameEnums.has(v.cls) && Interp.ENUM_SUPERS.has(cls)) return true;
      if (this.mixinInterfaceOf(v, cls)) return true;
      return this.bridge.isInstance?.(v, cls) ?? false;
    }
    if (v instanceof JLambda) {
      if (v.iface === cls || cls === "java/lang/Object") return true;
      // A mod interface's superinterfaces (interface Src extends Supplier<String>).
      const seen = new Set<string>();
      const queue = [v.iface];
      while (queue.length) {
        const n = queue.shift()!;
        if (seen.has(n)) continue;
        seen.add(n);
        if (n === cls) return true;
        const rc = isJdk(n) ? undefined : this.classes.get(n);
        if (rc?.cf) queue.push(...rc.interfaces);
      }
      return false;
    }
    return lib.builtinInstanceOf(v, cls) ?? false;
  }

  /** Whether a mixin of this game object's class or one of its game superclasses makes it a `cls`. */
  private mixinInterfaceOf(v: HostRef, cls: string): boolean {
    for (const mv of this.mixins.values()) {
      if (mv.name !== cls && !mv.interfaces.includes(cls)) continue;
      for (const t of mv.targets) if (t === v.cls || this.bridge.isInstance?.(v, t)) return true;
    }
    return false;
  }

  /** Whether a mixin of game class `owner` or one of its known game supertypes makes its objects a `cls`. */
  private mixinInterfaceOfClass(owner: string, cls: string): boolean {
    const supers = new Set([owner, ...(this.bridge.peer?.supertypes(owner) ?? [])]);
    for (const mv of this.mixins.values()) {
      if (mv.name !== cls && !mv.interfaces.includes(cls)) continue;
      if (mv.targets.some((t) => supers.has(t))) return true;
    }
    return false;
  }

  /** Array types are covariant: Foo[] is an Object[], a mod enum's array an Enum[] (JVMS checkcast). */
  private arrayAssignable(from: string, to: string): boolean {
    if (!to.startsWith("[") || !from.startsWith("[")) return false;
    const f = from.slice(1), t = to.slice(1);
    if (f === t) return true;
    if (f.startsWith("[")) return t === "Ljava/lang/Object;" || t === "Ljava/lang/Cloneable;" || t === "Ljava/io/Serializable;" || this.arrayAssignable(f, t);
    if (!f.startsWith("L") || !t.startsWith("L")) return false;
    const fc = f.slice(1, -1), tc = t.slice(1, -1);
    if (tc === "java/lang/Object") return true;
    const rc = this.classes.get(fc);
    if (rc) return this.classAssignable(rc, tc);
    if (this.gameEnums.has(fc) && Interp.ENUM_SUPERS.has(tc)) return true;
    return lib.builtinSubclassOf(fc, tc);
  }

  // ------------------------------------------------------------------------------------------
  // Invocation

  private makeLocals(m: Member, self: unknown, args: unknown[]): unknown[] {
    const locals = new Array<unknown>(m.code?.maxLocals ?? 0); // none: a native method (execute throws UnsatisfiedLinkError)
    let i = 0;
    if (!(m.access & ACC.STATIC)) locals[i++] = self;
    const { params } = parseMethodDesc(m.desc);
    for (let k = 0; k < params.length; k++) {
      locals[i++] = args[k];
      if (isWide(params[k])) locals[i++] = TOP;
    }
    return locals;
  }

  private fromHost(desc: string, v: unknown): unknown {
    switch (desc[0]) {
      case "V":
        return undefined;
      case "Z":
        return v ? 1 : 0;
      case "I":
      case "S":
      case "B":
      case "C":
        return Number(v) | 0;
      case "F":
        return Math.fround(Number(v));
      case "D":
        return Number(v);
      case "J":
        return typeof v === "bigint" ? BigInt.asIntN(64, v) : BigInt(Math.trunc(Number(v)));
      default:
        return v === undefined ? null : v;
    }
  }

  /**
   * Collection methods on a game-owned list or set the build doesn't bridge (stream, forEach,
   * toArray, removeIf...): the JDK's own definitions, over the bridged iterator() (and size/get).
   */
  private collectionDefault(owner: string, name: string, desc: string, self: HostRef, args: unknown[]): unknown {
    const O = "Ljava/lang/Object;";
    const it = () => this.bridgeInvoke("java/lang/Iterable", "iterator", "()Ljava/util/Iterator;", self, []);
    const all = (): unknown[] => {
      const i = it();
      const out: unknown[] = [];
      while (this.bridgeInvoke("java/util/Iterator", "hasNext", "()Z", i as HostRef, []) !== 0) out.push(this.bridgeInvoke("java/util/Iterator", "next", `()${O}`, i as HostRef, []));
      return out;
    };
    // The same method under a supertype the build does bridge (a NavigableSet's iterator()).
    if (name + desc === "iterator()Ljava/util/Iterator;" && owner !== "java/lang/Iterable") return it();
    if (VIA_COLLECTION.has(name + desc) && owner !== "java/util/Collection") return this.bridgeInvoke("java/util/Collection", name, desc, self, args);
    // Map defaults over a game map (Skyboxify's containsValue, Fusion's forEach): through entrySet().
    if (owner === "java/util/Map" || owner.endsWith("Map")) {
      const entries = (): [unknown, unknown][] => {
        const es = this.bridgeInvoke("java/util/Map", "entrySet", "()Ljava/util/Set;", self, []) as HostRef;
        const i = this.bridgeInvoke("java/lang/Iterable", "iterator", "()Ljava/util/Iterator;", es, []) as HostRef;
        const out: [unknown, unknown][] = [];
        while (this.bridgeInvoke("java/util/Iterator", "hasNext", "()Z", i, []) !== 0) {
          const e = this.bridgeInvoke("java/util/Iterator", "next", `()${O}`, i, []) as HostRef;
          out.push([this.bridgeInvoke("java/util/Map$Entry", "getKey", `()${O}`, e, []), this.bridgeInvoke("java/util/Map$Entry", "getValue", `()${O}`, e, [])]);
        }
        return out;
      };
      switch (name + desc) {
        case "forEach(Ljava/util/function/BiConsumer;)V":
          for (const [k, v] of entries()) this.callLambda(args[0], [k, v]);
          return undefined;
        case `containsValue(${O})Z`:
          return entries().some(([, v]) => lib.javaEquals(v, args[0], this)) ? 1 : 0;
      }
    }
    switch (name + desc) {
      case "stream()Ljava/util/stream/Stream;":
      case "parallelStream()Ljava/util/stream/Stream;":
        return new JStream(all());
      case `first()${O}`:
      case `last()${O}`: {
        const xs = all();
        if (!xs.length) this.throwJava("java/util/NoSuchElementException", null);
        return name === "first" ? xs[0] : xs[xs.length - 1];
      }
      case "forEach(Ljava/util/function/Consumer;)V":
        for (const x of all()) this.callLambda(args[0], [x]);
        return undefined;
      case `toArray()[${O}`:
        return new JArray(`[${O}`, all());
      case `toArray([${O})[${O}`: {
        const xs = all();
        const a = args[0] as JArray | null;
        if (a && (a.data as unknown[]).length >= xs.length) {
          xs.forEach((x, k) => ((a.data as unknown[])[k] = x));
          if ((a.data as unknown[]).length > xs.length) (a.data as unknown[])[xs.length] = null;
          return a;
        }
        return new JArray(a?.type ?? `[${O}`, xs);
      }
      case "removeIf(Ljava/util/function/Predicate;)Z": {
        const i = it() as HostRef;
        let any = false;
        while (this.bridgeInvoke("java/util/Iterator", "hasNext", "()Z", i, []) !== 0) {
          const x = this.bridgeInvoke("java/util/Iterator", "next", `()${O}`, i, []);
          const t = this.callLambda(args[0], [x]);
          if (t === 1 || t === true) {
            this.bridgeInvoke("java/util/Iterator", "remove", "()V", i, []);
            any = true;
          }
        }
        return any ? 1 : 0;
      }
      case "containsAll(Ljava/util/Collection;)Z": {
        const xs = all();
        const want = jItems(args[0], this);
        return want.every((w) => xs.some((x) => lib.javaEquals(x, w, this))) ? 1 : 0;
      }
      case `getFirst()${O}`:
      case `getLast()${O}`: {
        const xs = all();
        if (!xs.length) this.throwJava("java/util/NoSuchElementException", null);
        return name === "getFirst" ? xs[0] : xs[xs.length - 1];
      }
      case `lastIndexOf(${O})I`: {
        const xs = all();
        for (let k = xs.length - 1; k >= 0; k--) if (lib.javaEquals(xs[k], args[0], this)) return k;
        return -1;
      }
    }
    if (owner === "java/util/List" && name === "isEmpty" && desc === "()Z") return all().length === 0 ? 1 : 0;
    return NO;
  }

  /**
   * Map default methods on a game-owned map the build doesn't bridge (computeIfAbsent...): the JDK's
   * own definitions, over the bridged get/put/containsKey/remove.
   */
  private mapDefault(name: string, desc: string, self: HostRef, args: unknown[]): unknown {
    const M = "java/util/Map";
    const O = "Ljava/lang/Object;";
    const get = (k: unknown) => this.bridgeInvoke(M, "get", `(${O})${O}`, self, [k]);
    const put = (k: unknown, v: unknown) => this.bridgeInvoke(M, "put", `(${O}${O})${O}`, self, [k, v]);
    const has = (k: unknown) => this.bridgeInvoke(M, "containsKey", `(${O})Z`, self, [k]) !== 0;
    const remove = (k: unknown) => this.bridgeInvoke(M, "remove", `(${O})${O}`, self, [k]);
    const [k, a, b] = args;
    switch (name + desc) {
      case `getOrDefault(${O}${O})${O}`: {
        const v = get(k);
        return v !== null || has(k) ? v : a;
      }
      case `putIfAbsent(${O}${O})${O}`: {
        const v = get(k);
        if (v === null) put(k, a);
        return v;
      }
      case `computeIfAbsent(${O}Ljava/util/function/Function;)${O}`: {
        let v = get(k);
        if (v === null) {
          v = this.callLambda(a, [k]);
          if (v !== null && v !== undefined) put(k, v);
        }
        return v ?? null;
      }
      case `computeIfPresent(${O}Ljava/util/function/BiFunction;)${O}`: {
        const v = get(k);
        if (v === null) return null;
        const n = this.callLambda(a, [k, v]);
        if (n === null || n === undefined) remove(k);
        else put(k, n);
        return n ?? null;
      }
      case `compute(${O}Ljava/util/function/BiFunction;)${O}`: {
        const old = get(k);
        const n = this.callLambda(a, [k, old]);
        if (n === null || n === undefined) {
          if (old !== null || has(k)) remove(k);
          return null;
        }
        put(k, n);
        return n;
      }
      case `merge(${O}${O}Ljava/util/function/BiFunction;)${O}`: {
        const old = get(k);
        const n = old === null ? a : this.callLambda(b, [old, a]);
        if (n === null || n === undefined) remove(k);
        else put(k, n);
        return n ?? null;
      }
    }
    return NO;
  }

  private bridgeInvoke(owner: string, name: string, desc: string, self: HostRef | null, args: unknown[]): unknown {
    lib.checkBlocked(owner, name, this);
    if (owner === "com/google/gson/Gson" && self) {
      // The game's Gson can't see mod classes: a mod config object is (de)serialized here, pretty
      // only when the Gson came from a builder that asked for it (as Gson does).
      const r = gsonInvoke(name, desc, args, this, this.prettyGson.has(self.key));
      if (r !== NOT_GSON) return r;
    }
    if (owner === "com/google/gson/GsonBuilder" && self && (name === "setPrettyPrinting" || name === "create")) {
      const r = this.bridge.invoke(owner, name, desc, self, args, this);
      if (name === "setPrettyPrinting") this.prettyGson.add(self.key);
      else if (this.prettyGson.has(self.key) && r instanceof HostRef) this.prettyGson.add(r.key);
      return this.fromHost(parseMethodDesc(desc).ret, r);
    }
    if (owner === "com/google/gson/GsonBuilder" && self && name.startsWith("registerType") && args.some((a) => this.isModType(a) || a instanceof JLambda || a instanceof JObject || a instanceof JClassRef)) {
      // A type adapter for a mod class (MidnightLib, Prickle): the game's GsonBuilder can't take mod
      // classes or page-side types (it threw ClassCastException, run 47391196470). Not registered: mod
      // objects go through gsonshim's default field rules instead (a limit, logged).
      // Class literals and mod adapter objects can't cross to the game's builder either (still a
      // ClassCastException in run 47429283748 with a game class and a mod TypeAdapter).
      this.log(`limit: ${name} for ${args.map((a) => (a instanceof JClassRef ? dotted(a.name) : this.isModType(a) ? "a mod type" : a instanceof JLambda ? "a lambda" : "an adapter")).join(", ")} not registered; mod objects use Gson's default field rules here`);
      return self;
    }
    if (self && isJdk(owner) && /Map$/.test(owner) && !["get", "put", "containsKey", "remove"].includes(name)) {
      try {
        return this.fromHost(parseMethodDesc(desc).ret, this.bridge.invoke(owner, name, desc, self, args, this));
      } catch (e) {
        if (!(e instanceof HostError) || e.code !== "UNSUPPORTED") throw e;
        const r = this.mapDefault(name, desc, self, args);
        if (r !== NO) return r;
        // containsValue / forEach(BiConsumer) through entrySet(): Skyboxify's containsValue still failed
        // in run 49045084209 because only the collection path reached collectionDefault.
        const r2 = this.collectionDefault(owner, name, desc, self, args);
        if (r2 !== NO) return r2;
        throw e;
      }
    }
    if (self && isJdk(owner) && COLLECTION_OWNERS.has(owner)) {
      try {
        return this.fromHost(parseMethodDesc(desc).ret, this.bridge.invoke(owner, name, desc, self, args, this));
      } catch (e) {
        if (!(e instanceof HostError) || e.code !== "UNSUPPORTED") throw e;
        const r = this.collectionDefault(owner, name, desc, self, args);
        if (r !== NO) return r;
        throw e;
      }
    }
    if (!self && PROVIDER_REGISTRIES[`${owner}.${name}`]) this.keepProviderFallback(owner, name, args);
    // Java library methods on game-owned objects (a game List, Map, Iterator...) go through the
    // bridge when the build exposes them (hook list "jdk" section); static JDK calls never do.
    if (isJdk(owner) && !self) {
      this.headless(owner);
      throw new HostError("UNSUPPORTED", `Java library method ${dotted(owner)}.${name}${desc} is not available`, `${owner}.${name}${desc}`);
    }
    return this.fromHost(parseMethodDesc(desc).ret, this.bridge.invoke(owner, name, desc, self, args, this));
  }

  invokeStatic(owner: string, name: string, desc: string, args: unknown[]): unknown {
    if (this.mixins.has(owner)) return this.invokeMixinMember(owner, name, desc, undefined, args);
    if (owner === "java/lang/Class" && name === "forName") return this.forName(args[0], desc.startsWith("(Ljava/lang/String;Z") ? !!args[1] : true);
    const rc = this.classes.get(owner);
    if (rc) {
      this.ensureInit(rc);
      const t = this.findMethod(rc, name + desc, false);
      if (t && (t.m.code || t.m.access & ACC.NATIVE)) return this.execute(t.rc, t.m, this.makeLocals(t.m, undefined, args));
      // Inherited from a game superclass (MyScreen.hasShiftDown()): the game's static.
      const g = this.gameOwner(owner);
      if (g) return this.bridgeInvoke(g, name, desc, null, args);
      throw new HostError("INTERNAL", `no static method ${owner}.${name}${desc}`);
    }
    const r = lib.invokeStatic(owner, name, desc, args, this);
    if (r !== NO) return r;
    return this.bridgeInvoke(owner, name, desc, null, args);
  }

  invokeVirtual(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown {
    if (self === null || self === undefined) this.throwJava("java/lang/NullPointerException", `Cannot invoke "${dotted(owner)}.${name}()" because value is null`);
    if (this.mixins.has(owner)) {
      // An accessor/duck interface a mixin puts on a game class, called on a mod subclass of it
      // (TRender's CottonClientScreen through ScreenAccessor, Entity Culling's config screen, run
      // 47446899180): the mod object's game part answers (its peer), never a null game object.
      if (self instanceof JObject && self.host && !this.classes.get(owner)?.methods.get(name + desc)?.code) return this.invokeMixinMember(owner, name, desc, self.host, args);
      if (self instanceof JObject && !self.host && (this.mixins.get(owner)!.accessors.has(name + desc) || this.mixins.get(owner)!.shadowMethods.has(name + desc)))
        throw new HostError("UNSUPPORTED", `${dotted(owner)}.${name} on a mod object (${dotted(self.cls.name)}) with no game part yet`, `${owner}.${name}${desc}`);
      return this.invokeMixinMember(owner, name, desc, self, args);
    }
    if (self instanceof JObject && self.cls.cf) {
      const t = this.findMethod(self.cls, name + desc, true);
      if (t) return this.execute(t.rc, t.m, this.makeLocals(t.m, self, args));
      const tt = this.typeTokens.get(self);
      if (tt !== undefined) {
        if (name === "getType") return tt;
        if (name === "getRawType") return tt instanceof JParamType ? new JClassRef(tt.raw) : tt;
        if (name === "hashCode") return lib.javaHash(tt, this);
        if (name === "equals") return args[0] instanceof JObject && this.typeTokens.get(args[0]) === tt ? 1 : 0;
        if (name === "toString") return tt instanceof JClassRef ? tt.name.replace(/\//g, ".") : String(lib.invokeVirtual(tt, "java/lang/reflect/Type", "getTypeName", "()Ljava/lang/String;", [], this));
      }
    }
    // The lambda's own method: same name and (erased) arity. A default overload of the same name
    // (Puzzles Lib EventInvoker.register(T) next to register(EventPhase, T), run 48978382008) is the
    // interface's own code below, not the lambda body with the arguments shifted.
    if (self instanceof JLambda && name === self.sam && (!self.samDesc || parseMethodDesc(desc).params.length === parseMethodDesc(self.samDesc).params.length || !this.hasDefault(self.iface, name + desc))) return this.callLambda(self, args);
    if (self instanceof JLambda && !isJdk(self.iface)) {
      // A default method of the mod's own functional interface (JsonSource.or), run on the lambda,
      // in the mod that made it.
      const home = self.vm instanceof Interp ? self.vm : this;
      if (home !== this) return home.nested(() => home.invokeVirtual(owner, name, desc, self, args));
      const irc = this.classes.get(self.iface);
      const t = irc?.cf ? this.findMethod(irc, name + desc, true) : null;
      if (t) return this.execute(t.rc, t.m, this.makeLocals(t.m, self, args));
    }
    if (self instanceof HostRef && name === "andThen" && owner.startsWith("java/util/function/")) {
      // A game-made Consumer/BiConsumer (Language Reload, run 48978382008): composed here, each part
      // called through the bridge's own accept.
      const any = more.moreAnyVirtual(self, name, desc, this, args);
      if (any !== more.NOT_MORE) return any;
    }
    if (self instanceof HostRef) {
      // A mod class's method on a game reference (not a mixin, accessor or duck interface): it
      // should be a mod object the game handed back.
      const oc = this.classes.get(owner);
      if (oc?.cf && !(oc.cf.access & 0x0200) && !this.mixins.has(owner)) {
        const mine = this.bridge.modObjectOf?.(self);
        if (mine !== undefined && mine !== null) return this.invokeVirtual(owner, name, desc, mine, args);
        throw new HostError("UNSUPPORTED", `a game object (${dotted(self.cls)} #${String(self.handle)}) reached mod code as ${dotted(owner)}`, `${owner}.${name}${desc}`);
      }
      const added = this.findAddedMethod(self, name + desc);
      if (added) return this.execute(added.rc, added.m, this.makeLocals(added.m, self, args));
      const e = this.gameEnumMethod(owner, name, desc, self, args);
      if (e !== NO) return e;
      if (isRenderStateData(name, desc)) return this.renderStateData(self, name, args);
      if (owner.startsWith("net/fabricmc/")) {
        const f = fabricOnGameObject(owner, name, desc);
        if (f !== NOT_FABRIC) return f;
      }
      const om = this.gameObjectMethod(owner, name, desc, self, args);
      if (om !== NO) return om;
      return this.bridgeInvoke(owner, name, desc, self, args);
    }
    // An accessor/duck interface a mixin puts on a game class, called on a mod subclass of it: the
    // mod object's game part answers (its peer).
    if (self instanceof JObject && self.host && this.mixins.has(owner)) return this.invokeVirtual(owner, name, desc, self.host, args);
    if (self instanceof JObject && !isJdk(owner)) {
      const p = this.peerCall(self, owner, name, desc, args, true);
      if (p !== PEER_NONE) return p;
    }
    const r = lib.invokeVirtual(self, owner, name, desc, args, this);
    if (r !== NO) return r;
    if (self instanceof JObject && isJdk(owner)) {
      const p = this.peerCall(self, owner, name, desc, args, true);
      if (p !== PEER_NONE) return p;
    }
    if (self instanceof JObject && self.cls.cf) {
      const d = this.jdkDefault(self, name, desc, args);
      if (d !== NO) return d;
    }
    // Defaults every object has: Collection/Iterable.spliterator, Object.notify (runtime/jmore.ts).
    const any = more.moreAnyVirtual(self, name, desc, this, args);
    if (any !== more.NOT_MORE) return any;
    this.headless(owner);
    throw new HostError("UNSUPPORTED", `${dotted(owner)}.${name}${desc} is not available`, `${owner}.${name}${desc}`);
  }

  /**
   * Fabric's render-state data on a game render state (FabricRenderState.setData/getData...): kept
   * in this mod's side table for that object (freed with forget(handle), like mixin fields).
   */
  private renderStateData(self: HostRef, name: string, args: unknown[]): unknown {
    let fields = this.side.get(self.key);
    if (!fields) this.side.set(self.key, (fields = new Map()));
    let data = fields.get("@fabricRenderData") as Map<unknown, unknown> | undefined;
    if (!data) fields.set("@fabricRenderData", (data = new Map()));
    switch (name) {
      case "setData":
        if (args[1] === null || args[1] === undefined) data.delete(args[0]);
        else data.set(args[0], args[1]);
        return undefined;
      case "getData":
        return data.get(args[0]) ?? null;
      case "getDataOrDefault":
        return data.has(args[0]) ? data.get(args[0]) : args[1];
      default:
        data.clear();
        return undefined;
    }
  }

  /**
   * java.lang.Object's own methods on a game object, whatever class the call names (Controlling's and
   * Paginated Advancements' screen.getClass(), run 47264063504): getClass() answers here (the runtime
   * class when the build can tell, lmClassOf; else the reference's declared type, so a comparison
   * with a subclass literal is false), equals/hashCode/toString go to the game when the build bridges them and are
   * identity-based otherwise. NO for everything else.
   */
  private gameObjectMethod(owner: string, name: string, desc: string, self: HostRef, args: unknown[]): unknown {
    const key = name + desc;
    if (key === "getClass()Ljava/lang/Class;") {
      const real = this.bridge.classNameOf?.(self);
      return new JClassRef(real ? real.replace(/\./g, "/") : self.cls);
    }
    if (key !== "hashCode()I" && key !== "equals(Ljava/lang/Object;)Z" && key !== "toString()Ljava/lang/String;") return NO;
    try {
      return this.bridgeInvoke(owner, name, desc, self, args);
    } catch (err) {
      if (!(err instanceof HostError) || err.code !== "UNSUPPORTED") throw err;
      if (key === "equals(Ljava/lang/Object;)Z") return args[0] === self ? 1 : 0;
      if (key === "hashCode()I") return Number(self.handle) | 0;
      return `${dotted(self.cls)}@${(Number(self.handle) >>> 0).toString(16)}`;
    }
  }

  /**
   * java.lang.Enum's methods on a game enum constant (ChatFormatting.RED.name(), getDeclaringClass()...),
   * whatever class the call names: name/ordinal through the build's jdk bridge, the rest here.
   */
  private gameEnumMethod(owner: string, name: string, desc: string, self: HostRef, args: unknown[]): unknown {
    const enumKey = name + desc;
    if (enumKey === "getDeclaringClass()Ljava/lang/Class;") return new JClassRef(self.cls);
    if (enumKey !== "name()Ljava/lang/String;" && enumKey !== "ordinal()I" && enumKey !== "compareTo(Ljava/lang/Enum;)I" && enumKey !== "compareTo(Ljava/lang/Object;)I") return NO;
    if (owner !== "java/lang/Enum" && this.bridgeHas(owner, enumKey)) return NO; // the game class's own method
    const ord = (v: unknown) => this.fromHost("I", this.bridge.invoke("java/lang/Enum", "ordinal", "()I", v as HostRef, [], this)) as number;
    try {
      if (name === "compareTo") return ord(self) - ord(args[0]);
      return this.fromHost(desc.slice(2), this.bridge.invoke("java/lang/Enum", name, desc, self, [], this));
    } catch (e) {
      if (e instanceof HostError && e.code === "UNSUPPORTED") return NO;
      throw e;
    }
  }

  private bridgeHas(owner: string, key: string): boolean {
    try {
      return !!this.gameClass?.(owner) && this.bridgeKnows?.(`${owner}.${key}`) === true;
    } catch {
      return false;
    }
  }
  /** Live weaving's interpreter: invokespecial on a game object runs the method's own body (Bridge.invokeDirect). */
  directSuper = false;
  /** Set by ModRuntime: whether the build bridges "owner.name(desc)". */
  bridgeKnows: ((key: string) => boolean) | null = null;

  /** First game class above a mod class (MyScreen -> Screen), or null if `owner` isn't a mod class reaching one. */
  private gameOwner(owner: string): string | null {
    let n: string | null = owner;
    let rc = this.classes.get(owner);
    if (!rc?.cf) return null;
    while (rc?.cf) {
      n = rc.superName;
      if (!n) return null;
      rc = this.classes.get(n);
    }
    return n && !isJdk(n) ? n : null;
  }

  /**
   * An instance method of a mod object that its mod classes don't implement: the game's own code,
   * through the object's peer (super$ helpers), or a bridged member of the game superclass.
   * `virtual` false (super.m()) never falls back to a virtual call, which would come back to the mod.
   */
  private peerCall(self: JObject, owner: string, name: string, desc: string, args: unknown[], virtual: boolean): unknown {
    const peer = this.bridge.peer;
    if (!peer) return PEER_NONE;
    const host = self.host ?? peer.hostOf(this, self);
    if (!host) return PEER_NONE;
    const r = peer.invokeSuper(this, self, name, desc, args);
    if (r !== PEER_NONE) return r;
    // A mod object behind a plain peer (a mod enum the game held as an Object) has no game superclass:
    // its Enum/Object methods are the class library's, not the game's.
    const game = this.gameOwner(self.cls.name);
    if (!game && (isJdk(owner) || this.classes.get(owner)?.cf)) return PEER_NONE;
    if (!virtual) throw new HostError("UNSUPPORTED", `super.${name}${desc} (${dotted(owner)}) is not available in this build`, `${owner}.${name}${desc}`);
    return this.bridgeInvoke(this.gameOwner(owner) ?? owner, name, desc, host, args);
  }

  /** invokespecial (not <init>): private methods and super.foo() calls. */
  private invokeExact(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown {
    if (self === null || self === undefined) this.throwJava("java/lang/NullPointerException", `Cannot invoke "${dotted(owner)}.${name}()" because value is null`);
    if (this.mixins.has(owner)) return this.invokeMixinMember(owner, name, desc, self, args);
    const rc = this.classes.get(owner);
    if (rc) {
      const t = this.findMethod(rc, name + desc, true);
      if (t) return this.execute(t.rc, t.m, this.makeLocals(t.m, self, args));
    }
    // Live weaving: super.m() in woven game code runs the superclass's own body, never a virtual call
    // (that would come back to the override being run).
    if (self instanceof HostRef && this.directSuper && !isJdk(owner) && this.bridge.invokeDirect && this.bridge.has?.(owner, `${name}${desc}#direct`)) {
      lib.checkBlocked(owner, name, this);
      return this.fromHost(parseMethodDesc(desc).ret, this.bridge.invokeDirect(owner, name, desc, self, args, this));
    }
    if (self instanceof HostRef) return this.bridgeInvoke(owner, name, desc, self, args);
    if (self instanceof JObject && !isJdk(owner) && (self.host || this.bridge.peer)) {
      const p = this.peerCall(self, owner, name, desc, args, false);
      if (p !== PEER_NONE) return p;
    }
    const r = lib.invokeVirtual(self, owner, name, desc, args, this);
    if (r !== NO) return r;
    if (self instanceof JObject && self.cls.cf) {
      const d = this.jdkDefault(self, name, desc, args);
      if (d !== NO) return d;
    }
    // Defaults every object has: Collection/Iterable.spliterator, Object.notify (runtime/jmore.ts).
    const any = more.moreAnyVirtual(self, name, desc, this, args);
    if (any !== more.NOT_MORE) return any;
    this.headless(owner);
    throw new HostError("UNSUPPORTED", `${dotted(owner)}.${name}${desc} is not available`, `${owner}.${name}${desc}`);
  }

  /**
   * Default methods of JDK interfaces a mod class implements without declaring them (e4mc's config
   * keys: Iterable.forEach), built on the object's own methods as the JDK's defaults are.
   */
  private jdkDefault(self: JObject, name: string, desc: string, args: unknown[]): unknown {
    const has = (k: string) => !!this.findMethod(self.cls, k, true);
    const drain = (it: unknown, fn: unknown) => {
      while (this.invokeVirtual("java/util/Iterator", "hasNext", "()Z", it, []) === 1) this.callLambda(fn, [this.invokeVirtual("java/util/Iterator", "next", "()Ljava/lang/Object;", it, [])]);
    };
    if (name === "forEach" && desc === "(Ljava/util/function/Consumer;)V" && has("iterator()Ljava/util/Iterator;")) {
      if (args[0] === null) this.throwJava("java/lang/NullPointerException", null);
      drain(this.invokeVirtual("java/lang/Iterable", "iterator", "()Ljava/util/Iterator;", self, []), args[0]);
      return undefined;
    }
    if (name === "forEachRemaining" && desc === "(Ljava/util/function/Consumer;)V" && has("hasNext()Z") && has("next()Ljava/lang/Object;")) {
      drain(self, args[0]);
      return undefined;
    }
    if (name === "getOrDefault" && desc === "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;" && has("get(Ljava/lang/Object;)Ljava/lang/Object;")) {
      const v = this.invokeVirtual("java/util/Map", "get", "(Ljava/lang/Object;)Ljava/lang/Object;", self, [args[0]]);
      if (v !== null && v !== undefined) return v;
      return has("containsKey(Ljava/lang/Object;)Z") && this.invokeVirtual("java/util/Map", "containsKey", "(Ljava/lang/Object;)Z", self, [args[0]]) === 1 ? v : args[1];
    }
    return NO;
  }

  /**
   * A method that one of our mixins merged into this game object's class or one of its game
   * superclasses (Entity Culling's Cullable on Entity, called on a player: run 47446899180). A mixin
   * on the object's own class comes first.
   */
  private findAddedMethod(self: HostRef, key: string): { rc: RClass; m: Member } | null {
    // Only mixins that have this method (or an added interface with it) are asked about the
    // object's class: this runs before every game call on a game object.
    const has = (mv: MixinView): boolean => {
      if (mv.shadowMethods.has(key) || mv.accessors.has(key)) return false;
      if (this.classes.get(mv.name)?.methods.get(key)?.code) return true;
      return mv.interfaces.some((i) => {
        const irc = this.classes.get(i);
        return !!irc && !!this.findMethod(irc, key, true)?.m.code;
      });
    };
    const all = [...this.mixins.values()].filter(has);
    if (!all.length) return null;
    const own = all.filter((mv) => mv.targets.includes(self.cls));
    const inherited = all.filter((mv) => !mv.targets.includes(self.cls) && mv.targets.some((t) => this.bridge.isInstance?.(self, t)));
    const views = [...own, ...inherited];
    for (const mv of views) {
      if (mv.shadowMethods.has(key) || mv.accessors.has(key)) continue;
      const rc = this.classes.get(mv.name);
      const m = rc?.methods.get(key);
      if (rc && m?.code && !(m.access & ACC.STATIC)) return { rc, m };
    }
    // Default methods of interfaces that mixins add to this game class.
    for (const mv of views) {
      for (const iface of mv.interfaces) {
        const irc = this.classes.get(iface);
        const t = irc ? this.findMethod(irc, key, true) : null;
        if (t && (t.m.code || t.m.access & ACC.NATIVE) && !(t.m.access & ACC.STATIC)) return t;
      }
    }
    return null;
  }

  private invokeMixinMember(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown {
    const mv = this.mixins.get(owner)!;
    const key = name + desc;
    // The member lives on the mixin's target. A game object that reached mod code typed as a supertype
    // (Object, from a generic collection) keeps that type on the page, so its class only counts when it
    // is one of the targets (AttributeFix set "java/lang/Object.maxValue" on a RangedAttribute through its
    // accessor, run 47565209156). With several targets, the one the object is an instance of.
    const fieldOwner =
      self instanceof HostRef && mv.targets.includes(self.cls)
        ? self.cls
        : self instanceof HostRef && mv.targets.length > 1
          ? (mv.targets.find((t) => this.bridge.isInstance?.(self, t)) ?? mv.targets[0])
          : mv.targets[0];
    // Methods keep the object's own class (the bridge finds an inherited method's declaring class).
    const target = self instanceof HostRef ? self.cls : mv.targets[0];
    const host = self instanceof HostRef ? self : null;
    if (mv.shadowMethods.has(key)) return this.bridgeInvoke(target, name, desc, host, args);
    const acc = mv.accessors.get(key);
    if (acc) {
      const sig = parseMethodDesc(desc);
      if (acc.kind === "get") return this.fromHost(sig.ret, this.bridge.getField(fieldOwner, acc.member, sig.ret, host));
      if (acc.kind === "set") {
        this.bridge.setField(fieldOwner, acc.member, sig.params[0], host, args[0], this);
        return undefined;
      }
      return this.bridgeInvoke(target, acc.member, desc, host, args);
    }
    const rc = this.classes.get(owner);
    const m = rc?.methods.get(key);
    if (rc && m?.code) return this.execute(rc, m, this.makeLocals(m, self, args));
    // Inherited from the target's own hierarchy.
    return this.bridgeInvoke(target, name, desc, host, args);
  }

  callLambda(fn: unknown, args: unknown[]): unknown {
    if (fn instanceof JNativeFn) return fn.f(args);
    if (!(fn instanceof JLambda)) {
      if (fn instanceof JObject) {
        // A mod class implementing a functional interface (Comparator, Function, Runnable...).
        const sam = this.samOf(fn.cls);
        if (sam) return this.invokeVirtual("java/lang/Object", sam.name, sam.desc, fn, args);
        throw new HostError("UNSUPPORTED", `calling ${dotted(fn.cls.name)} as a function from the class library`);
      }
      if (fn instanceof HostRef) throw new HostError("UNSUPPORTED", `calling a game object (${dotted(fn.cls)}) as a function from the class library`);
      this.throwJava("java/lang/NullPointerException", `Cannot call a function because it is ${fn === null || fn === undefined ? "null" : typeof fn}`);
    }
    const l = fn as JLambda;
    // A lambda runs in the mod that made it (its classes), whoever calls it.
    if (l.vm instanceof Interp && l.vm !== this) {
      const other = l.vm;
      return other.nested(() => other.callLambda(fn, args));
    }
    const impl = l.impl;
    const samSig = parseMethodDesc(l.samDesc);
    const implSig = parseMethodDesc(impl.desc);
    const all = [...l.captured, ...args];
    // Types we have (captured: erased to their value; call args: SAM param types) vs. types impl wants.
    const haveTypes = [...l.captured.map(() => "?"), ...samSig.params];
    const receiver = impl.kind === 5 || impl.kind === 9 || impl.kind === 7;
    const wantTypes = receiver ? [`L${impl.owner};`, ...implSig.params] : implSig.params;
    const adapted = all.map((v, i) => this.adapt(v, haveTypes[i] ?? "?", wantTypes[i] ?? "Ljava/lang/Object;"));
    let r: unknown;
    const live = this.liveBodies.size ? this.liveBodies.get(`${impl.owner}.${impl.name}${impl.desc}`) : undefined;
    if (live) {
      const isStatic = (live.m.access & 0x0008) !== 0;
      return this.adapt(this.execute(live.rc, live.m, this.makeLocals(live.m, isStatic ? null : adapted[0], isStatic ? adapted : adapted.slice(1))), implSig.ret, samSig.ret);
    }
    switch (impl.kind) {
      case 6:
        r = this.invokeStatic(impl.owner, impl.name, impl.desc, adapted);
        break;
      case 5:
      case 9:
        r = this.invokeVirtual(impl.owner, impl.name, impl.desc, adapted[0], adapted.slice(1));
        break;
      case 7:
        r = this.invokeExact(impl.owner, impl.name, impl.desc, adapted[0], adapted.slice(1));
        break;
      case 8: {
        const rc = this.classes.get(impl.owner);
        if (rc) {
          this.ensureInit(rc);
          const o = new JObject(rc);
          this.alloc(16);
          this.invokeExact(impl.owner, "<init>", impl.desc, o, adapted);
          r = o;
        } else {
          r = lib.construct(impl.owner, impl.desc, adapted, this);
          // A game or library class (fastutil's Int2ObjectOpenHashMap::new, run 48978382008): through the
          // bridge, as `new` in mod code does.
          if (r === NO && this.bridge.construct && !isJdk(impl.owner)) r = this.newGameObject(impl.owner, impl.desc, adapted);
          if (r === NO) throw new HostError("UNSUPPORTED", `constructor reference ${dotted(impl.owner)}::new`);
        }
        return r;
      }
      default:
        throw new HostError("UNSUPPORTED", `method handle kind ${impl.kind}`);
    }
    return this.adapt(r, implSig.ret, samSig.ret);
  }

  /** Box/unbox/widen between a value's static type and the type a callee expects. */
  private adapt(v: unknown, have: string, want: string): unknown {
    if (want === "V") return undefined;
    const wantPrim = want.length === 1;
    if (wantPrim) {
      if (v instanceof JBox) return lib.unbox(want, v, this);
      if (have.length === 1 && have !== want) {
        if (want === "J") return typeof v === "bigint" ? v : BigInt(v as number);
        if (want === "D" || want === "F") return typeof v === "bigint" ? Number(v) : v;
      }
      return v;
    }
    if (have.length === 1 && have !== "?" && have !== "V") return lib.box(have, v);
    return v;
  }

  // ------------------------------------------------------------------------------------------
  // The interpreter loop

  private execute(rc: RClass, m: Member, locals: unknown[]): unknown {
    const code = m.code;
    if (!code) {
      // A mod's native method: as on a JVM where its library didn't load.
      if (m.access & ACC.NATIVE) this.throwJava("java/lang/UnsatisfiedLinkError", `${dotted(rc.name)}.${m.name}${m.desc}: native code can't run in the browser`);
      throw new HostError("INTERNAL", `${rc.name}.${m.name} has no code (abstract or native)`);
    }
    if (++this.depth > this.limits.maxDepth) {
      this.depth--;
      throw new HostError("DEPTH", `call depth above ${this.limits.maxDepth} in ${dotted(rc.name)}.${m.name}`);
    }
    const frame = this.frameCls.length;
    this.frameCls.push(rc.name);
    this.frameName.push(m.name);
    const b = code.bytes;
    let dv = dvCache.get(b);
    if (!dv) dvCache.set(b, (dv = new DataView(b.buffer, b.byteOffset, b.byteLength)));
    const cf = rc.cf!;
    const cp = cf.cp;
    const st: unknown[] = [];
    let pc = 0;
    let ipc = 0;

    const u1 = (o: number) => b[o];
    const u2 = (o: number) => (b[o] << 8) | b[o + 1];
    const s2 = (o: number) => (((b[o] << 8) | b[o + 1]) << 16) >> 16;
    const push2 = (v: unknown) => st.push(v, TOP);
    const pop2 = () => {
      st.pop();
      return st.pop();
    };
    const popI = () => st.pop() as number;
    const popL = () => pop2() as bigint;
    const popD = () => pop2() as number;
    const npe = (what: string): never => this.throwJava("java/lang/NullPointerException", `Cannot ${what} because ${nullSource(b, ipc, cp)} is null`);
    const arr = (ref: unknown, i: number): JArray => {
      if (ref === null) npe("load from array");
      const a = ref as JArray;
      if (i < 0 || i >= a.length) this.throwJava("java/lang/ArrayIndexOutOfBoundsException", `Index ${i} out of bounds for length ${a.length}`);
      return a;
    };
    const idiv = (x: number, y: number, rem: boolean) => {
      if (y === 0) this.throwJava("java/lang/ArithmeticException", "/ by zero");
      return rem ? x % y | 0 : (x / y) | 0;
    };
    const ldiv = (x: bigint, y: bigint, rem: boolean) => {
      if (y === 0n) this.throwJava("java/lang/ArithmeticException", "/ by zero");
      return BigInt.asIntN(64, rem ? x % y : x / y);
    };
    const fcmp = (x: number, y: number, nan: number) => (x > y ? 1 : x === y ? 0 : x < y ? -1 : nan);
    const L = (x: bigint) => BigInt.asIntN(64, x);

    try {
      for (;;) {
        try {
          for (;;) {
            if (--this.budget < 0) throw new HostError("BUDGET", `instruction budget (${this.limits.maxInstructions}) exceeded in ${dotted(rc.name)}.${m.name}`);
            ipc = pc;
            const op = b[pc];
            switch (op) {
              case 0x00: pc += 1; break; // nop
              case 0x01: st.push(null); pc += 1; break;
              case 0x02: case 0x03: case 0x04: case 0x05: case 0x06: case 0x07: case 0x08:
                st.push(op - 0x03); pc += 1; break; // iconst_m1..5
              case 0x09: case 0x0a: push2(BigInt(op - 0x09)); pc += 1; break;
              case 0x0b: case 0x0c: case 0x0d: st.push(op - 0x0b); pc += 1; break; // fconst
              case 0x0e: case 0x0f: push2(op - 0x0e); pc += 1; break; // dconst
              case 0x10: st.push((u1(pc + 1) << 24) >> 24); pc += 2; break; // bipush
              case 0x11: st.push(s2(pc + 1)); pc += 3; break; // sipush
              case 0x12: this.ldc(cp, u1(pc + 1), st); pc += 2; break;
              case 0x13: case 0x14: this.ldc(cp, u2(pc + 1), st); pc += 3; break;
              // loads
              case 0x15: case 0x17: case 0x19: st.push(locals[u1(pc + 1)]); pc += 2; break;
              case 0x16: case 0x18: push2(locals[u1(pc + 1)]); pc += 2; break;
              case 0x1a: case 0x1b: case 0x1c: case 0x1d: st.push(locals[op - 0x1a]); pc += 1; break;
              case 0x1e: case 0x1f: case 0x20: case 0x21: push2(locals[op - 0x1e]); pc += 1; break;
              case 0x22: case 0x23: case 0x24: case 0x25: st.push(locals[op - 0x22]); pc += 1; break;
              case 0x26: case 0x27: case 0x28: case 0x29: push2(locals[op - 0x26]); pc += 1; break;
              case 0x2a: case 0x2b: case 0x2c: case 0x2d: st.push(locals[op - 0x2a]); pc += 1; break;
              case 0x2e: case 0x30: case 0x32: case 0x33: case 0x34: case 0x35: { // iaload faload aaload baload caload saload
                const i = popI();
                st.push(arr(st.pop(), i).data[i]);
                pc += 1;
                break;
              }
              case 0x2f: case 0x31: { // laload daload
                const i = popI();
                push2(arr(st.pop(), i).data[i]);
                pc += 1;
                break;
              }
              // stores
              case 0x36: case 0x38: case 0x3a: locals[u1(pc + 1)] = st.pop(); pc += 2; break;
              case 0x37: case 0x39: { const i = u1(pc + 1); locals[i] = pop2(); locals[i + 1] = TOP; pc += 2; break; }
              case 0x3b: case 0x3c: case 0x3d: case 0x3e: locals[op - 0x3b] = st.pop(); pc += 1; break;
              case 0x3f: case 0x40: case 0x41: case 0x42: { const i = op - 0x3f; locals[i] = pop2(); locals[i + 1] = TOP; pc += 1; break; }
              case 0x43: case 0x44: case 0x45: case 0x46: locals[op - 0x43] = st.pop(); pc += 1; break;
              case 0x47: case 0x48: case 0x49: case 0x4a: { const i = op - 0x47; locals[i] = pop2(); locals[i + 1] = TOP; pc += 1; break; }
              case 0x4b: case 0x4c: case 0x4d: case 0x4e: locals[op - 0x4b] = st.pop(); pc += 1; break;
              case 0x4f: case 0x51: case 0x53: case 0x54: case 0x55: case 0x56: { // iastore fastore aastore bastore castore sastore
                const v = st.pop();
                const i = popI();
                const a = arr(st.pop(), i);
                (a.data as unknown[])[i] = op === 0x51 ? Math.fround(v as number) : v;
                pc += 1;
                break;
              }
              case 0x50: case 0x52: { // lastore dastore
                const v = pop2();
                const i = popI();
                (arr(st.pop(), i).data as unknown[])[i] = v;
                pc += 1;
                break;
              }
              // stack
              case 0x57: st.pop(); pc += 1; break;
              case 0x58: st.pop(); st.pop(); pc += 1; break;
              case 0x59: st.push(st[st.length - 1]); pc += 1; break;
              case 0x5a: { const v1 = st.pop(), v2 = st.pop(); st.push(v1, v2, v1); pc += 1; break; }
              case 0x5b: { const v1 = st.pop(), v2 = st.pop(), v3 = st.pop(); st.push(v1, v3, v2, v1); pc += 1; break; }
              case 0x5c: { const n = st.length; st.push(st[n - 2], st[n - 1]); pc += 1; break; }
              case 0x5d: { const v1 = st.pop(), v2 = st.pop(), v3 = st.pop(); st.push(v2, v1, v3, v2, v1); pc += 1; break; }
              case 0x5e: { const v1 = st.pop(), v2 = st.pop(), v3 = st.pop(), v4 = st.pop(); st.push(v2, v1, v4, v3, v2, v1); pc += 1; break; }
              case 0x5f: { const v1 = st.pop(), v2 = st.pop(); st.push(v1, v2); pc += 1; break; }
              // int arithmetic
              case 0x60: { const y = popI(); st.push((popI() + y) | 0); pc += 1; break; }
              case 0x64: { const y = popI(); st.push((popI() - y) | 0); pc += 1; break; }
              case 0x68: { const y = popI(); st.push(Math.imul(popI(), y)); pc += 1; break; }
              case 0x6c: { const y = popI(); st.push(idiv(popI(), y, false)); pc += 1; break; }
              case 0x70: { const y = popI(); st.push(idiv(popI(), y, true)); pc += 1; break; }
              case 0x74: st.push(-popI() | 0); pc += 1; break;
              case 0x78: { const y = popI(); st.push(popI() << y); pc += 1; break; }
              case 0x7a: { const y = popI(); st.push(popI() >> y); pc += 1; break; }
              case 0x7c: { const y = popI(); st.push((popI() >>> y) | 0); pc += 1; break; }
              case 0x7e: { const y = popI(); st.push(popI() & y); pc += 1; break; }
              case 0x80: { const y = popI(); st.push(popI() | y); pc += 1; break; }
              case 0x82: { const y = popI(); st.push(popI() ^ y); pc += 1; break; }
              // long arithmetic
              case 0x61: { const y = popL(); push2(L(popL() + y)); pc += 1; break; }
              case 0x65: { const y = popL(); push2(L(popL() - y)); pc += 1; break; }
              case 0x69: { const y = popL(); push2(L(popL() * y)); pc += 1; break; }
              case 0x6d: { const y = popL(); push2(ldiv(popL(), y, false)); pc += 1; break; }
              case 0x71: { const y = popL(); push2(ldiv(popL(), y, true)); pc += 1; break; }
              case 0x75: push2(L(-popL())); pc += 1; break;
              case 0x79: { const s = BigInt(popI() & 63); push2(L(popL() << s)); pc += 1; break; }
              case 0x7b: { const s = BigInt(popI() & 63); push2(popL() >> s); pc += 1; break; }
              case 0x7d: { const s = BigInt(popI() & 63); push2(L(BigInt.asUintN(64, popL()) >> s)); pc += 1; break; }
              case 0x7f: { const y = popL(); push2(L(popL() & y)); pc += 1; break; }
              case 0x81: { const y = popL(); push2(L(popL() | y)); pc += 1; break; }
              case 0x83: { const y = popL(); push2(L(popL() ^ y)); pc += 1; break; }
              // float arithmetic
              case 0x62: { const y = popI(); st.push(Math.fround(popI() + y)); pc += 1; break; }
              case 0x66: { const y = popI(); st.push(Math.fround(popI() - y)); pc += 1; break; }
              case 0x6a: { const y = popI(); st.push(Math.fround(popI() * y)); pc += 1; break; }
              case 0x6e: { const y = popI(); st.push(Math.fround(popI() / y)); pc += 1; break; }
              case 0x72: { const y = popI(); st.push(Math.fround(popI() % y)); pc += 1; break; }
              case 0x76: st.push(-popI()); pc += 1; break;
              // double arithmetic
              case 0x63: { const y = popD(); push2(popD() + y); pc += 1; break; }
              case 0x67: { const y = popD(); push2(popD() - y); pc += 1; break; }
              case 0x6b: { const y = popD(); push2(popD() * y); pc += 1; break; }
              case 0x6f: { const y = popD(); push2(popD() / y); pc += 1; break; }
              case 0x73: { const y = popD(); push2(popD() % y); pc += 1; break; }
              case 0x77: push2(-popD()); pc += 1; break;
              case 0x84: { const i = u1(pc + 1); locals[i] = ((locals[i] as number) + ((u1(pc + 2) << 24) >> 24)) | 0; pc += 3; break; }
              // conversions
              case 0x85: push2(BigInt(popI())); pc += 1; break; // i2l
              case 0x86: st.push(Math.fround(popI())); pc += 1; break; // i2f
              case 0x87: push2(popI()); pc += 1; break; // i2d
              case 0x88: st.push(Number(BigInt.asIntN(32, popL()))); pc += 1; break; // l2i
              case 0x89: st.push(Math.fround(Number(popL()))); pc += 1; break; // l2f
              case 0x8a: push2(Number(popL())); pc += 1; break; // l2d
              case 0x8b: st.push(lib.d2i(popI())); pc += 1; break; // f2i
              case 0x8c: push2(lib.d2l(popI())); pc += 1; break; // f2l
              case 0x8d: push2(popI()); pc += 1; break; // f2d
              case 0x8e: st.push(lib.d2i(popD())); pc += 1; break; // d2i
              case 0x8f: push2(lib.d2l(popD())); pc += 1; break; // d2l
              case 0x90: st.push(Math.fround(popD())); pc += 1; break; // d2f
              case 0x91: st.push((popI() << 24) >> 24); pc += 1; break; // i2b
              case 0x92: st.push(popI() & 0xffff); pc += 1; break; // i2c
              case 0x93: st.push((popI() << 16) >> 16); pc += 1; break; // i2s
              // comparisons
              case 0x94: { const y = popL(), x = popL(); st.push(x < y ? -1 : x > y ? 1 : 0); pc += 1; break; }
              case 0x95: { const y = popI(); st.push(fcmp(popI(), y, -1)); pc += 1; break; }
              case 0x96: { const y = popI(); st.push(fcmp(popI(), y, 1)); pc += 1; break; }
              case 0x97: { const y = popD(); st.push(fcmp(popD(), y, -1)); pc += 1; break; }
              case 0x98: { const y = popD(); st.push(fcmp(popD(), y, 1)); pc += 1; break; }
              case 0x99: case 0x9a: case 0x9b: case 0x9c: case 0x9d: case 0x9e: {
                const v = popI();
                const t = op === 0x99 ? v === 0 : op === 0x9a ? v !== 0 : op === 0x9b ? v < 0 : op === 0x9c ? v >= 0 : op === 0x9d ? v > 0 : v <= 0;
                pc = t ? pc + s2(pc + 1) : pc + 3;
                break;
              }
              case 0x9f: case 0xa0: case 0xa1: case 0xa2: case 0xa3: case 0xa4: {
                const y = popI(), x = popI();
                const t = op === 0x9f ? x === y : op === 0xa0 ? x !== y : op === 0xa1 ? x < y : op === 0xa2 ? x >= y : op === 0xa3 ? x > y : x <= y;
                pc = t ? pc + s2(pc + 1) : pc + 3;
                break;
              }
              case 0xa5: case 0xa6: { const y = st.pop(), x = st.pop(); pc = (x === y) === (op === 0xa5) ? pc + s2(pc + 1) : pc + 3; break; }
              case 0xa7: pc += s2(pc + 1); break; // goto
              case 0xc8: pc += dv.getInt32(pc + 1); break; // goto_w
              case 0xa8: case 0xa9: case 0xc9: throw new HostError("UNSUPPORTED", "jsr/ret (pre-Java-6 bytecode)");
              case 0xaa: { // tableswitch
                const key = popI();
                let p = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
                const def = dv.getInt32(p), lo = dv.getInt32(p + 4), hi = dv.getInt32(p + 8);
                p += 12;
                pc = key < lo || key > hi ? pc + def : pc + dv.getInt32(p + (key - lo) * 4);
                break;
              }
              case 0xab: { // lookupswitch
                const key = popI();
                let p = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
                const def = dv.getInt32(p), n = dv.getInt32(p + 4);
                p += 8;
                let target = pc + def;
                for (let k = 0; k < n; k++) {
                  if (dv.getInt32(p + k * 8) === key) {
                    target = pc + dv.getInt32(p + k * 8 + 4);
                    break;
                  }
                }
                pc = target;
                break;
              }
              case 0xfe: { // impdep1 here: a live-weaving action of this method (src/weave/code.ts)
                const act = (m as Member & WovenCode).weave?.[u2(pc + 1)];
                if (!act) throw new HostError("INTERNAL", `${dotted(rc.name)}.${m.name}: weave action ${u2(pc + 1)} missing`);
                const r = act({ stack: st, locals });
                pc += 3;
                if (r && r.ret) return r.value;
                break;
              }
              case 0xac: case 0xae: case 0xb0: return st.pop(); // ireturn freturn areturn
              case 0xad: case 0xaf: return pop2(); // lreturn dreturn
              case 0xb1: return undefined;
              // fields
              case 0xb2: case 0xb3: case 0xb4: case 0xb5: {
                this.fieldOp(op, rc, u2(pc + 1), st, b, ipc);
                pc += 3;
                break;
              }
              // invokes
              case 0xb6: case 0xb7: case 0xb8: case 0xb9: {
                const ref = this.memberRef(rc, u2(pc + 1));
                const sig = parseMethodDesc(ref.desc);
                const args = new Array<unknown>(sig.params.length);
                for (let k = sig.params.length - 1; k >= 0; k--) args[k] = isWide(sig.params[k]) ? pop2() : st.pop();
                let r: unknown;
                if (op === 0xb8) {
                  r = this.invokeStatic(ref.owner, ref.name, ref.desc, args);
                } else {
                  const self = st.pop();
                  if (op === 0xb7 && ref.name === "<init>") {
                    this.construct(ref.owner, ref.desc, self, args, st, locals);
                    pc += 3;
                    break;
                  }
                  r = op === 0xb7 ? this.invokeExact(ref.owner, ref.name, ref.desc, self, args) : this.invokeVirtual(ref.owner, ref.name, ref.desc, self, args);
                }
                if (sig.ret !== "V") {
                  if (r === undefined) r = this.noValue(ref.owner, ref.name, ref.desc, sig.ret);
                  if (isWide(sig.ret)) push2(r);
                  else st.push(r);
                }
                pc += op === 0xb9 ? 5 : 3;
                break;
              }
              case 0xba: {
                this.invokeDynamic(rc, u2(pc + 1), st, pop2);
                pc += 5;
                break;
              }
              case 0xbb: { // new
                const cls = cp.className(u2(pc + 1));
                const target = this.classes.get(cls);
                if (target && !this.mixins.has(cls)) {
                  this.ensureInit(target);
                  this.alloc(16 + target.fieldDescs.size * 8);
                  st.push(new JObject(target));
                } else {
                  st.push(new PendingNew(cls));
                }
                pc += 3;
                break;
              }
              case 0xbc: { // newarray
                const n = popI();
                const t = ["", "", "", "", "[Z", "[C", "[F", "[D", "[B", "[S", "[I", "[J"][u1(pc + 1)];
                st.push(this.newArray(t, n));
                pc += 2;
                break;
              }
              case 0xbd: { // anewarray
                const n = popI();
                const c = cp.className(u2(pc + 1));
                st.push(this.newArray(c.startsWith("[") ? `[${c}` : `[L${c};`, n));
                pc += 3;
                break;
              }
              case 0xbe: { // arraylength
                const a = st.pop();
                if (a === null) npe("read the array length");
                st.push((a as JArray).length);
                pc += 1;
                break;
              }
              case 0xbf: { // athrow
                const t = st.pop();
                if (t === null) npe("throw exception");
                if (t instanceof JObject) throw new JavaThrow(t);
                // A game or library exception the mod made through the bridge (Terralith's config load,
                // run 47869559074: "athrow of a non-object"): thrown as the nearest Java class, like a
                // game exception, so the mod's own catch blocks see it.
                if (t instanceof HostRef) {
                  let msg: string | null = null;
                  try {
                    const m = this.fromHost("Ljava/lang/String;", this.bridge.invoke("java/lang/Throwable", "getMessage", "()Ljava/lang/String;", t, [], this));
                    msg = m === null || m === undefined ? null : this.str(m);
                  } catch {
                    // no message readable in this build
                  }
                  throw this.fromGame(new GameThrow(t.cls, msg, null));
                }
                throw new HostError("INTERNAL", "athrow of a non-object");
              }
              case 0xc0: { // checkcast
                const c = cp.className(u2(pc + 1));
                const v = st[st.length - 1];
                // A game object's HostRef only knows its declared type, not its class: casts to other
                // game types are let through (a wrong one fails safely where the game uses it).
                const hostCast = v instanceof HostRef && !this.classes.has(c);
                if (v !== null && !hostCast && !this.isInstance(v, c)) this.throwJava("java/lang/ClassCastException", `class ${this.className(v)}${this.className(v) === "object" && v && typeof v === "object" ? ` (runtime ${(v as object).constructor?.name ?? "?"})` : ""} cannot be cast to class ${dotted(c)}`);
                pc += 3;
                break;
              }
              case 0xc1: { // instanceof
                const c = cp.className(u2(pc + 1));
                st.push(this.isInstance(st.pop(), c) ? 1 : 0);
                pc += 3;
                break;
              }
              case 0xc2: case 0xc3: { if (st.pop() === null) npe("enter monitor"); pc += 1; break; }
              case 0xc4: { // wide
                const w = b[pc + 1];
                const i = u2(pc + 2);
                if (w === 0x84) { locals[i] = ((locals[i] as number) + s2(pc + 4)) | 0; pc += 6; break; }
                if (w === 0x15 || w === 0x17 || w === 0x19) st.push(locals[i]);
                else if (w === 0x16 || w === 0x18) push2(locals[i]);
                else if (w === 0x36 || w === 0x38 || w === 0x3a) locals[i] = st.pop();
                else if (w === 0x37 || w === 0x39) { locals[i] = pop2(); locals[i + 1] = TOP; }
                else throw new HostError("UNSUPPORTED", `wide ${w}`);
                pc += 4;
                break;
              }
              case 0xc5: { // multianewarray
                const t = cp.className(u2(pc + 1));
                const dims = u1(pc + 3);
                const counts: number[] = [];
                for (let k = 0; k < dims; k++) counts.unshift(popI());
                st.push(this.multiArray(t, counts, 0));
                pc += 4;
                break;
              }
              case 0xc6: case 0xc7: { const v = st.pop(); pc = (v === null) === (op === 0xc6) ? pc + s2(pc + 1) : pc + 3; break; }
              default:
                throw new HostError("INTERNAL", `opcode 0x${op.toString(16)} at ${ipc} in ${dotted(rc.name)}.${m.name}`);
            }
          }
        } catch (err0) {
          const err = err0 instanceof GameThrow ? this.fromGame(err0) : err0;
          if (!(err instanceof JavaThrow)) {
            if (err instanceof HostError && err.trace.length < 8) err.trace.push(`${dotted(rc.name)}.${m.name}`);
            throw err;
          }
          const h = this.findHandler(code.handlers, ipc, err.obj);
          if (!h) {
            if (err.trace.length < 8) err.trace.push(`${dotted(rc.name)}.${m.name}`);
            throw err;
          }
          st.length = 0;
          st.push(err.obj);
          pc = h.handler;
        }
      }
    } finally {
      this.depth--;
      this.frameCls.length = this.frameName.length = frame;
    }
  }

  /** The interpreted methods now running, innermost first, as dotted class and method names. */
  callStack(): { cls: string; method: string }[] {
    const out: { cls: string; method: string }[] = [];
    for (let i = this.frameCls.length - 1; i >= 0; i--) out.push({ cls: dotted(this.frameCls[i]), method: this.frameName[i] });
    return out;
  }

  /**
   * A game exception as a Java exception mod code can catch: Java's own classes as themselves; game
   * classes as the nearest Java class (Error, IOException, or RuntimeException), named in the message.
   */
  private fromGame(g: GameThrow): JavaThrow {
    const known = lib.isBuiltinClass(g.cls) && lib.builtinSubclassOf(g.cls, "java/lang/Throwable");
    const cls = known ? g.cls : /Error$/.test(g.cls) ? "java/lang/Error" : /IOException$|^java\/io\//.test(g.cls) ? "java/io/IOException" : /^com\/mojang\/brigadier\/exceptions\//.test(g.cls) ? "java/lang/Exception" : "java/lang/RuntimeException";
    const o = new JObject(this.builtinClass(cls));
    o.fields.set("@message", known ? g.msg : g.message);
    const t = new JavaThrow(o);
    t.trace.push(`(game) ${dotted(g.cls)}${g.where ? ` in ${g.where}` : ""}`);
    return t;
  }

  private findHandler(handlers: ExceptionHandler[], pc: number, obj: JObject): ExceptionHandler | null {
    for (const h of handlers) {
      if (pc >= h.start && pc < h.end && (h.catchType === null || this.classAssignable(obj.cls, h.catchType))) return h;
    }
    return null;
  }

  private className(v: unknown): string {
    if (v instanceof JObject) return dotted(v.cls.name);
    if (v instanceof HostRef) return dotted(v.cls);
    if (v instanceof JArray) return v.type;
    if (v instanceof JBox) return dotted(v.cls);
    if (typeof v === "string") return "java.lang.String";
    return typeof v;
  }

  private ldc(cp: ClassFile["cp"], i: number, st: unknown[]): void {
    const e = cp.entry(i);
    switch (e.tag) {
      case 3:
        st.push(e.value);
        return;
      case 4:
        st.push(Math.fround(e.value));
        return;
      case 5:
      case 6:
        st.push(e.value, TOP);
        return;
      case 8:
        st.push(cp.utf8(e.string));
        return;
      case 7:
        st.push(new JClassRef(cp.utf8(e.name)));
        return;
      default:
        throw new HostError("UNSUPPORTED", `ldc of constant tag ${e.tag} (method handles/dynamic constants)`);
    }
  }

  private memberRef(rc: RClass, i: number): { owner: string; name: string; desc: string } {
    let r = rc.cpCache.get(i) as { owner: string; name: string; desc: string } | undefined;
    if (!r) rc.cpCache.set(i, (r = rc.cf!.cp.memberRef(i)));
    return r;
  }

  /** Resolution of one field-instruction constant, cached per class + constant index. */
  private fieldPlan(rc: RClass, idx: number): FieldPlan {
    const key = 0x40000000 + idx;
    let plan = rc.cpCache.get(key) as FieldPlan | undefined;
    if (plan) return plan;
    const ref = this.memberRef(rc, idx);
    const mv = this.mixins.get(ref.owner);
    const wide = isWide(ref.desc);
    if (mv) {
      if (mv.shadowFields.has(ref.name)) plan = { kind: "shadow", ref, wide, mv };
      else plan = { kind: "mixin", ref, wide, mv, rc: this.classes.get(ref.owner)!, sideKey: `${ref.owner}.${ref.name}` };
    } else {
      const decl = this.fieldOwner(ref.owner, ref.name);
      if (decl) plan = { kind: "mod", ref, wide, rc: decl, sideKey: `${decl.name}.${ref.name}` };
      else plan = { kind: "external", ref, wide };
    }
    rc.cpCache.set(key, plan);
    return plan;
  }

  private fieldOp(op: number, rc: RClass, idx: number, st: unknown[], code?: Uint8Array, ipc = -1): void {
    const plan = this.fieldPlan(rc, idx);
    const { ref, wide } = plan;
    const isStatic = op === 0xb2 || op === 0xb3;
    const isGet = op === 0xb2 || op === 0xb4;
    let value: unknown;
    if (!isGet) {
      if (wide) st.pop();
      value = st.pop();
    }
    const self = isStatic ? undefined : st.pop();
    if (!isStatic && (self === null || self === undefined)) {
      this.throwJava("java/lang/NullPointerException", `Cannot ${isGet ? "read" : "assign"} field "${ref.name}" because ${isGet && code ? nullSource(code, ipc, rc.cf!.cp) : "value"} is null`);
    }
    let out: unknown;
    switch (plan.kind) {
      case "mod": {
        if (isStatic) {
          if (plan.rc.init !== 2) this.ensureInit(plan.rc);
          if (isGet) out = plan.rc.statics.has(ref.name) ? plan.rc.statics.get(ref.name) : defaultValue(ref.desc);
          else plan.rc.statics.set(ref.name, value);
        } else {
          if (!(self instanceof JObject)) throw new HostError("INTERNAL", `field ${ref.name} on ${this.className(self)}`);
          if (isGet) out = self.fields.has(plan.sideKey) ? self.fields.get(plan.sideKey) : defaultValue(ref.desc);
          else self.fields.set(plan.sideKey, value);
        }
        break;
      }
      case "mixin": {
        // Added by the mixin: statics live on the mixin class, instance fields in a side table keyed by game object.
        if (isStatic) {
          if (plan.rc.init !== 2) this.ensureInit(plan.rc);
          if (isGet) out = plan.rc.statics.has(ref.name) ? plan.rc.statics.get(ref.name) : defaultValue(ref.desc);
          else plan.rc.statics.set(ref.name, value);
          break;
        }
        if (!(self instanceof HostRef)) throw new HostError("INTERNAL", `mixin field ${ref.name} on a non-game object`);
        let fields = this.side.get(self.key);
        if (!fields) this.side.set(self.key, (fields = new Map()));
        if (isGet) out = fields.has(plan.sideKey) ? fields.get(plan.sideKey) : defaultValue(ref.desc);
        else fields.set(plan.sideKey, value);
        break;
      }
      case "shadow": {
        const host = self instanceof HostRef ? self : null;
        const target = host ? host.cls : plan.mv.targets[0];
        if (isGet) out = this.fromHost(ref.desc, this.bridge.getField(target, ref.name, ref.desc, host));
        else this.bridge.setField(target, ref.name, ref.desc, host, value, this);
        break;
      }
      case "external": {
        if (isStatic && isGet) {
          const v = lib.getStatic(ref.owner, ref.name, this);
          if (v !== NO) {
            out = v;
            break;
          }
        }
        lib.checkBlocked(ref.owner, ref.name, this);
        // Public fields of java.awt value classes (Rectangle.x, Dimension.width): runtime/jawt.ts.
        if (!isStatic && isJdk(ref.owner)) {
          const f = more.awtField(self, ref.name, isGet, value);
          if (f) {
            out = f.v;
            break;
          }
        }
        if (isJdk(ref.owner)) throw new HostError("UNSUPPORTED", `Java library field ${dotted(ref.owner)}.${ref.name} is not available`, `${ref.owner}.${ref.name}`);
        const fOwner = this.gameOwner(ref.owner) ?? ref.owner;
        if (self instanceof JObject && this.bridge.peer) {
          // A game field of a mod object (this.width in a mod screen): through its peer.
          const peer = this.bridge.peer;
          const h = self.host ?? peer.hostOf(this, self);
          if (h) {
            if (isGet) {
              const v = peer.getField(this, self, ref.name, ref.desc);
              out = v !== PEER_NONE ? v : this.fromHost(ref.desc, this.bridge.getField(fOwner, ref.name, ref.desc, h));
            } else if (!peer.setField(this, self, ref.name, ref.desc, value)) this.bridge.setField(fOwner, ref.name, ref.desc, h, value, this);
            break;
          }
        }
        const host = self instanceof HostRef ? self : null;
        // A protected field of a Java class a mod class extends (AbstractList.modCount, from Kotlin's
        // ArrayDeque): plain state of the mod object.
        if (!isStatic && !host && self instanceof JObject && JDK_PROTECTED_FIELDS.has(`${ref.name}:${ref.desc}`)) {
          if (isGet) out = self.fields.has(`@jdk:${ref.name}`) ? self.fields.get(`@jdk:${ref.name}`) : defaultValue(ref.desc);
          else self.fields.set(`@jdk:${ref.name}`, value);
          break;
        }
        if (!isStatic && !host) throw new HostError("UNSUPPORTED", `game field ${ref.name} on a non-game object`);
        if (isGet) out = this.fromHost(ref.desc, this.bridge.getField(fOwner, ref.name, ref.desc, host));
        else this.bridge.setField(fOwner, ref.name, ref.desc, host, value, this);
        break;
      }
    }
    if (isGet) {
      st.push(out);
      if (wide) st.push(TOP);
    }
  }

  /** A mod class literal or a page-side generic type (TypeToken.getType of a mod type): no game object stands for it. */
  private isModType(a: unknown): boolean {
    if (a instanceof JClassRef) return this.classes.has(a.name.replace(/^\[+L|;$/g, ""));
    return a instanceof JParamType;
  }

  /**
   * Desktop UI (AWT/Swing) the class library doesn't provide: as a headless JVM, a HeadlessException
   * the mod can catch (MidnightLib's look-and-feel setup), not a strike.
   */
  private headless(owner: string): void {
    if (/^(java\/awt\/|javax\/swing\/)/.test(owner)) this.throwJava("java/awt/HeadlessException", null);
  }

  private construct(owner: string, desc: string, self: unknown, args: unknown[], st: unknown[], locals: unknown[]): void {
    if (self instanceof PendingNew) {
      let obj: unknown;
      if (isJdk(owner)) {
        obj = lib.construct(owner, desc, args, this);
        if (obj === NO) {
          this.headless(owner);
          throw new HostError("UNSUPPORTED", `new ${dotted(owner)}${desc} is not available`, `${owner}.<init>${desc}`);
        }
      } else {
        // Library classes the class library emulates (commons-lang MutableObject...), else the game.
        const emulated = lib.construct(owner, desc, args, this);
        if (emulated !== NO) obj = emulated;
        else {
          if (!this.bridge.construct) throw new HostError("UNSUPPORTED", `new ${dotted(owner)} (game object construction)`, `${owner}.<init>${desc}`);
          obj = this.fromHost("L", this.bridge.construct(owner, desc, args, this));
        }
      }
      // The uninitialized reference can only live in this frame (JVM verifier rule): replace it.
      for (let k = 0; k < st.length; k++) if (st[k] === self) st[k] = obj;
      for (let k = 0; k < locals.length; k++) if (locals[k] === self) locals[k] = obj;
      return;
    }
    if (self === null) this.throwJava("java/lang/NullPointerException", null);
    // Live weaving: super(...) / this(...) in a woven game constructor, on the game object being built:
    // the other constructor's own body (Bridge.invokeDirect, export-all's "#direct").
    if (self instanceof HostRef && this.directSuper && this.bridge.invokeDirect) {
      // Stateless JDK bases (live.ts lets these through): nothing to run.
      if (desc === "()V" && ["java/lang/Object", "java/lang/Record", "java/util/AbstractCollection", "java/util/AbstractList", "java/util/AbstractSet", "java/util/AbstractMap", "java/util/AbstractQueue"].includes(owner)) return;
      this.bridge.invokeDirect(owner, "<init>", desc, self, args, this);
      return;
    }
    if (!(self instanceof JObject)) throw new HostError("UNSUPPORTED", `constructor ${dotted(owner)} on ${this.className(self)}`);
    const rc = this.classes.get(owner);
    if (rc && !this.mixins.has(owner)) {
      const m = rc.methods.get("<init>" + desc);
      if (!m?.code) throw new HostError("INTERNAL", `no constructor ${owner}${desc}`);
      this.execute(rc, m, this.makeLocals(m, self, args));
      return;
    }
    // Gson's `new TypeToken<List<Foo>>() {}`: the type argument from the mod class's generic superclass,
    // kept here (a game TypeToken can't read a mod class's signature; Player Animation Library's config).
    if (owner === TYPE_TOKEN && desc === "()V") {
      let rc: RClass | undefined = self.cls;
      while (rc && rc.superName !== TYPE_TOKEN) rc = rc.superName ? this.classes.get(rc.superName) : undefined;
      const sup = rc ? genericSuperclass(rc) : null;
      if (sup instanceof JParamType && sup.args.length === 1) {
        this.typeTokens.set(self, sup.args[0]);
        return;
      }
    }
    if (!lib.initSuper(owner, desc, self, args, this)) {
      if (this.bridge.peer && !isJdk(owner)) {
        self.host = this.bridge.peer.construct(this, self, owner, desc, args);
        return;
      }
      throw new HostError("UNSUPPORTED", `mod class extends ${dotted(owner)}, which can't be subclassed from mod code`, `${owner}.<init>${desc}`);
    }
  }

  newArray(type: string, n: number): JArray {
    if (n < 0) this.throwJava("java/lang/NegativeArraySizeException", String(n));
    if (n > this.limits.maxArrayLength) throw new HostError("ALLOC", `array of ${n} elements (limit ${this.limits.maxArrayLength})`);
    let data: ArrayData;
    switch (type[1]) {
      case "I": this.alloc(n * 4); data = new Int32Array(n); break;
      case "J": this.alloc(n * 8); data = new BigInt64Array(n); break;
      case "F": this.alloc(n * 4); data = new Float32Array(n); break;
      case "D": this.alloc(n * 8); data = new Float64Array(n); break;
      case "B": case "Z": this.alloc(n); data = new Int8Array(n); break;
      case "S": this.alloc(n * 2); data = new Int16Array(n); break;
      case "C": this.alloc(n * 2); data = new Uint16Array(n); break;
      default: this.alloc(n * 8 + 16); data = new Array<unknown>(n).fill(null);
    }
    return new JArray(type, data);
  }

  private multiArray(type: string, counts: number[], level: number): JArray {
    const n = counts[level];
    if (level === counts.length - 1) return this.newArray(type, n);
    const outer = this.newArray(type, n);
    for (let i = 0; i < n; i++) (outer.data as unknown[])[i] = this.multiArray(type.slice(1), counts, level + 1);
    return outer;
  }

  /** A SwitchBootstraps label from the constant pool: a class, String, Integer, or an enum constant (EnumDesc). */
  private switchLabel(cf: ClassFile, i: number): SwitchLabel {
    const e = cf.cp.entry(i);
    if (e.tag === 7) return { cls: cf.cp.className(i) };
    if (e.tag === 8) return { str: cf.cp.utf8(e.string) };
    if (e.tag === 3) return { int: e.value as number };
    if (e.tag === 17) {
      // EnumDesc.of(ClassDesc.of("pkg.Cls"), "NAME") through ConstantBootstraps.invoke.
      const b = cf.bootstrapMethods[e.bsm];
      const mh = b?.args[0] !== undefined ? cf.cp.entry(b.args[0]) : null;
      if (mh?.tag === 15 && cf.cp.methodHandle(b.args[0]).owner === "java/lang/constant/EnumDesc" && b.args.length === 3) {
        const clsDesc = cf.cp.entry(b.args[1]);
        const nameE = cf.cp.entry(b.args[2]);
        if (clsDesc.tag === 17 && nameE.tag === 8) {
          const cb = cf.bootstrapMethods[clsDesc.bsm];
          const s = cb?.args[1] !== undefined ? cf.cp.entry(cb.args[1]) : null;
          if (s?.tag === 8) return { enumCls: cf.cp.utf8(s.string).replace(/\./g, "/"), name: cf.cp.utf8(nameE.string) };
        }
      }
    }
    throw new HostError("UNSUPPORTED", "pattern switch with a case label of an unknown kind");
  }

  /** An enum constant's name: a mod enum's own, or a game enum's through the bridge. */
  private enumName(v: unknown): unknown {
    if (v instanceof JObject) return v.fields.get("@name");
    if (v instanceof HostRef) return this.gameEnumMethod("java/lang/Enum", "name", "()Ljava/lang/String;", v, []);
    return undefined;
  }

  private switchIndex(site: IndySite, target: unknown, restart: number): number {
    if (target === null || target === undefined) return -1;
    const labels = site.labels!;
    for (let i = restart; i < labels.length; i++) {
      const l = labels[i];
      if ("cls" in l) {
        if (this.isInstance(target, l.cls)) return i;
      } else if ("str" in l) {
        if (site.enumSwitch ? this.enumName(target) === l.str : target === l.str) return i;
      } else if ("int" in l) {
        if (target instanceof JBox && (target.cls === "java/lang/Integer" || target.cls === "java/lang/Character" || target.cls === "java/lang/Short" || target.cls === "java/lang/Byte") && Number(target.v) === l.int) return i;
      } else if (target instanceof HostRef) {
        // A game enum constant (live-woven game code switches on them): its name, and its class.
        if (this.enumName(target) === l.name && this.isInstance(target, l.enumCls)) return i;
      } else if (target instanceof JObject && target.fields.get("@name") === l.name) {
        const c = target.cls.superName === "java/lang/Enum" ? target.cls.name : target.cls.superName;
        if (c === l.enumCls) return i;
      }
    }
    return labels.length;
  }

  private indySite(rc: RClass, idx: number): IndySite {
    const cacheKey = -idx - 1;
    const hit = rc.cpCache.get(cacheKey) as IndySite | undefined;
    if (hit) return hit;
    const cf = rc.cf!;
    const e = cf.cp.entry(idx);
    if (e.tag !== 18) throw new HostError("INTERNAL", "invokedynamic without InvokeDynamic constant");
    const nat = cf.cp.nat(e.nat);
    const bsm = cf.bootstrapMethods[e.bsm];
    const owner = bsm?.method?.owner;
    let site: IndySite;
    if (owner === "java/lang/invoke/LambdaMetafactory") {
      const samType = cf.cp.entry(bsm.args[0]);
      if (samType.tag !== 16) throw new HostError("INTERNAL", "lambda bootstrap without method type");
      const ret = parseMethodDesc(nat.desc).ret;
      site = {
        desc: nat.desc,
        kind: "lambda",
        iface: ret.slice(1, -1),
        sam: nat.name,
        samDesc: cf.cp.utf8(samType.desc),
        impl: cf.cp.methodHandle(bsm.args[1]),
      };
    } else if (owner === "java/lang/invoke/StringConcatFactory") {
      const params = parseMethodDesc(nat.desc).params;
      if (bsm.method!.name === "makeConcatWithConstants") {
        const r = cf.cp.entry(bsm.args[0]);
        const recipe = r.tag === 8 ? cf.cp.utf8(r.string) : "";
        const consts = bsm.args.slice(1).map((a) => {
          const c = cf.cp.entry(a);
          return c.tag === 8 ? cf.cp.utf8(c.string) : c.tag === 3 || c.tag === 4 || c.tag === 5 || c.tag === 6 ? String(c.value) : "";
        });
        site = { desc: nat.desc, kind: "concat", recipe, consts };
      } else {
        site = { desc: nat.desc, kind: "concat", recipe: "\u0001".repeat(params.length), consts: [] };
      }
    } else if (owner === "java/lang/runtime/SwitchBootstraps" && (bsm.method!.name === "typeSwitch" || bsm.method!.name === "enumSwitch")) {
      // Pattern-matching switch (Java 21, Kotlin `when` with `is`): the call site picks the first
      // case label at or after restartIndex that matches the value.
      site = { desc: nat.desc, kind: "switch", enumSwitch: bsm.method!.name === "enumSwitch", labels: bsm.args.map((i) => this.switchLabel(cf, i)) };
    } else if (owner === "java/lang/runtime/ObjectMethods") {
      // Records: toString / hashCode / equals generated from the component getters (JDK ObjectMethods).
      const cls = cf.cp.entry(bsm.args[0]);
      site = {
        desc: nat.desc,
        kind: "record",
        recordMethod: nat.name,
        recordClass: cls.tag === 7 ? cf.cp.utf8(cls.name) : rc.name,
        getters: bsm.args.slice(2).map((a) => cf.cp.methodHandle(a)),
      };
    } else {
      throw new HostError("UNSUPPORTED", `invokedynamic bootstrap ${dotted(owner ?? "?")}.${bsm?.method?.name ?? "?"} (records, pattern switch, ...)`);
    }
    rc.cpCache.set(cacheKey, site);
    return site;
  }

  private recordMethod(site: IndySite, args: unknown[]): unknown {
    const self = args[0];
    if (!(self instanceof JObject)) this.throwJava("java/lang/NullPointerException", null);
    const o = self as JObject;
    const get = (g: { owner: string; name: string; desc: string }, x: JObject) => {
      const k = `${g.owner}.${g.name}`;
      return x.fields.has(k) ? x.fields.get(k) : defaultValue(g.desc);
    };
    const getters = site.getters!;
    switch (site.recordMethod) {
      case "toString": {
        const simple = site.recordClass!.slice(site.recordClass!.lastIndexOf("/") + 1).replace(/^.*\$/, "");
        const parts = getters.map((g) => `${g.name}=${g.desc.length === 1 ? lib.primitiveToString(g.desc, get(g, o)) : this.str(get(g, o))}`);
        return `${simple}[${parts.join(", ")}]`;
      }
      case "hashCode": {
        let h = 0;
        for (const g of getters) {
          const v = get(g, o);
          h = (Math.imul(h, 31) + (g.desc.length === 1 ? lib.javaHash(lib.box(g.desc, v), this) : lib.javaHash(v, this))) | 0;
        }
        return h;
      }
      case "equals": {
        const other = args[1];
        if (!(other instanceof JObject) || other.cls !== o.cls) return 0;
        for (const g of getters) {
          const a = get(g, o), b = get(g, other);
          if (g.desc === "F" || g.desc === "D") {
            if (lib.doubleToLongBits(a as number) !== lib.doubleToLongBits(b as number)) return 0;
          } else if (g.desc.length === 1) {
            if (a !== b) return 0;
          } else if (!lib.javaEquals(a, b, this)) return 0;
        }
        return 1;
      }
    }
    throw new HostError("UNSUPPORTED", `record method ${site.recordMethod}`);
  }

  private invokeDynamic(rc: RClass, idx: number, st: unknown[], pop2: () => unknown): void {
    const site = this.indySite(rc, idx);
    const sig = parseMethodDesc(site.desc);
    const args = new Array<unknown>(sig.params.length);
    for (let k = sig.params.length - 1; k >= 0; k--) args[k] = isWide(sig.params[k]) ? pop2() : st.pop();
    if (site.kind === "lambda") {
      this.alloc(32);
      const l = new JLambda(site.iface!, site.sam!, site.samDesc!, site.impl!, args);
      l.vm = this;
      st.push(l);
      return;
    }
    if (site.kind === "record") {
      st.push(this.recordMethod(site, args));
      return;
    }
    if (site.kind === "switch") {
      st.push(this.switchIndex(site, args[0], args[1] as number));
      return;
    }
    let out = "";
    let a = 0, c = 0;
    for (const ch of site.recipe!) {
      if (ch === "\u0001") {
        const p = sig.params[a];
        const v = args[a++];
        out += p.length === 1 ? lib.primitiveToString(p, v) : this.str(v);
      } else if (ch === "\u0002") out += String(site.consts![c++]);
      else out += ch;
    }
    this.alloc(out.length * 2 + 16);
    st.push(out);
  }
}

/**
 * What produced the null reference the instruction at `at` uses from the top of the stack, as Java's
 * helpful NullPointerException messages say it: a local, a field, an array element or a method's
 * return value (only the instruction right before is looked at).
 */
function nullSource(code: Uint8Array, at: number, cp: ClassFile["cp"]): string {
  try {
    let prev = -1;
    for (let pc = 0; pc < at; pc += insnLength(code, pc)) prev = pc;
    if (prev < 0) return "value";
    const op = code[prev];
    const u2 = (o: number) => (code[o] << 8) | code[o + 1];
    const local = (slot: number) => {
      // Java names the local; without names, say what was last stored into it (a debugging aid).
      let store = -1;
      let cast = -1;
      for (let pc = 0, before = -1, before2 = -1; pc < at; pc += insnLength(code, pc)) {
        const o = code[pc];
        if ((o === 0x3a && code[pc + 1] === slot) || (o >= 0x4b && o <= 0x4e && o - 0x4b === slot)) {
          store = before >= 0 && code[before] === 0xc0 ? before2 : before;
          cast = before >= 0 && code[before] === 0xc0 ? before : -1;
        }
        before2 = before;
        before = pc;
      }
      const from = store >= 0 ? describeProducer(code, store, cp) ?? (cast >= 0 ? describeProducer(code, cast, cp) : null) : null;
      return `"<local${slot}>"${from ? ` (${from})` : ""}`;
    };
    if (op >= 0x2a && op <= 0x2d) return op === 0x2a ? `"this"` : local(op - 0x2a);
    if (op === 0x19) return local(code[prev + 1]);
    if (op === 0x32) return "array element";
    if (op === 0xb4 || op === 0xb2) {
      const r = cp.memberRef(u2(prev + 1));
      return op === 0xb2 ? `"${dotted(r.owner)}.${r.name}"` : `"<object>.${r.name}"`;
    }
    if (op >= 0xb6 && op <= 0xb9) {
      const r = cp.memberRef(u2(prev + 1));
      const params = parseMethodDesc(r.desc).params.map((d) => dotted(d.replace(/^\[*L|;$/g, "")).replace(/^[IJZBCSFD]$/, (c) => ({ I: "int", J: "long", Z: "boolean", B: "byte", C: "char", S: "short", F: "float", D: "double" })[c]!));
      return `the return value of "${dotted(r.owner)}.${r.name}(${params.join(", ")})"`;
    }
    if (op === 0x01) return `"null"`;
  } catch {
    // fall through
  }
  return "value";
}

/** The instruction at `pc` as a value's origin, for NPE messages: a call's return value or a field. */
function describeProducer(code: Uint8Array, pc: number, cp: ClassFile["cp"]): string | null {
  const op = code[pc];
  const u2 = (o: number) => (code[o] << 8) | code[o + 1];
  if (op >= 0xb6 && op <= 0xb9) {
    const r = cp.memberRef(u2(pc + 1));
    return `from ${dotted(r.owner)}.${r.name}()`;
  }
  if (op === 0xb4 || op === 0xb2) return `from field ${cp.memberRef(u2(pc + 1)).name}`;
  if (op === 0xc0) return `from a cast to ${dotted(cp.className(u2(pc + 1)))}`;
  if (op === 0x01) return "from null";
  return null;
}
