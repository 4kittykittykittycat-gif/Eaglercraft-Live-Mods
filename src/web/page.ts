/**
 * The page side of live mods, for any hook-generated client (toy or real 26.2).
 *
 * Load order in the page: modlab-config.js (hook table + bridge names from hookgen), then this
 * bundle, then the game. The game's generated `Install` class calls modlab.gameReady() the first
 * time it touches a hook site, after putting its functions in modlab.game. From then on jars can be
 * added with modlab.loadJar(bytes, name) or by dropping .jar files on the page.
 *
 * Jars stay in the page: nothing is uploaded anywhere.
 */
import { ModRuntime, sameKind, type ModInfo } from "../runtime/runtime.ts";
import { CallTrace } from "./trace.ts";
import { playerWords } from "../runtime/words.ts";
import { launcherMessage, stateMessage } from "./messages.ts";
import { HandleRefs, handleBridge, hookGlue, type BridgeSpec, type HookGlue, type Originals } from "../runtime/handles.ts";
import { reallyPauses, type HookTable } from "../runtime/hooktable.ts";
import { ModLibrary, type SavedMod } from "./library.ts";
import { FABRIC_PROVIDED, glfwKeyOf } from "../runtime/fabric.ts";
import { ZipArchive } from "../zip.ts";
import { Vfs } from "../runtime/vfs.ts";
import { PeerHost, type PeerSpec } from "../runtime/peers.ts";
import { unwrapValue, wrapValue } from "../runtime/handles.ts";
import { parseMethodDesc } from "../runtime/values.ts";
import { shieldModErrors } from "./shield.ts";

const SCREEN = "net/minecraft/client/gui/screens/Screen";
import { parseLenientJson } from "../jar.ts";
import { openGameClasses, type GameClasses } from "./gameclasses.ts";

export interface BridgeNames {
  methods: Record<string, string>;
  fields: Record<string, { get: string; set?: string }>;
  ctors?: Record<string, string>;
  /** Peers (hookgen/peers.ts): game subclasses standing in for mod classes. */
  peers?: Record<string, { super: string; interfaces: string[]; ancestors: string[]; ctors: Record<string, string>; methods: { name: string; desc: string; abstract?: boolean; js?: false; sup?: string; orig?: string }[]; fields: Record<string, { get: string; set?: string }> }>;
  /** Virtual dispatch the page does itself (weave-hooks): who declares each "name(desc)", and superclasses. */
  declarers?: Record<string, string[]>;
  supers?: Record<string, string>;
}

export interface PageConfig {
  table: HookTable;
  bridge: BridgeNames;
  minecraftVersion?: string;
  /** Mods the client counts as installed (id -> version), for dependency checks. */
  provided?: Record<string, string>;
  /** Show the small drop-in panel. Default true when a DOM is present. */
  ui?: boolean;
  /** Saved-mods store; default: IndexedDB in browsers, memory elsewhere. */
  library?: ModLibrary;
  /**
   * Sandbox phase 1 (docs/SANDBOX.md): the launcher's origin when the game runs in its iframe. Jars and
   * on/off come only from there, as messages checked by messages.ts; unset: no messages are accepted.
   */
  launcherOrigin?: string;
  /** The integrated server's worker (TASKS-90 D2): its own module, hook table and bridge; no UI. */
  side?: "client" | "server";
}

/** One row of the in-game Mods screens (built-ins first, then saved jars). */
export interface UiRow {
  key: string;
  id: string;
  name: string;
  version: string;
  description: string;
  authors: string;
  verdict: string;
  status: string; // active | disabled | rejected | off | loading | builtin
  reason: string;
  /** Player words (words.ts): the status badge and one plain sentence; reason stays as the details. */
  badge: string;
  summary: string;
  /** The mod's icon as base64 PNG ("" = the letter tile). */
  icon: string;
  /** Features switched off while the rest runs (partial loading), "; "-separated; "" = none. */
  partsOff?: string;
  enabled: boolean;
  builtin: boolean;
  fileName: string;
}

/** What the in-game screens (Java, compiled into the client) call. Everything returns at once. */
export interface ModlabUi {
  // Assets (assets/...) of saved, enabled jars, for the built-in resource pack (ModResources.java).
  resCount(): number;
  resPath(i: number): string;
  resHas(path: string): boolean;
  resBase64(path: string): string;
  // Mods' built-in resource packs (resourcepacks/<name>/ in a saved, enabled jar), for ModPacks.java.
  // Paths are relative to the pack's folder ("pack.mcmeta", "assets/ns/textures/x.png").
  packCount?(): number;
  packId?(i: number): string;
  packTitle?(i: number): string;
  packFileCount?(i: number): number;
  packFile?(i: number, j: number): string;
  packHas?(i: number, path: string): boolean;
  packBase64?(i: number, path: string): string;
  /** Set by the game (tests): how many mod packs its Resource Packs list offers right now. */
  packsOffered?: () => number;
  /** Set by the game: reloads resource packs (after mods with assets change). */
  reloadResources?: () => void;
  revision(): number;
  /** The mod behind a library key has its own settings screen (a Mod Menu "modmenu" entrypoint). */
  hasConfig?(key: string): boolean;
  /** Opens it: returns the game handle of the mod's screen (0 if none), given the parent screen's handle. */
  openConfig?(key: string, parent: number): number;
  count(): number;
  get(i: number, field: string): string;
  setEnabled(key: string, on: boolean): void;
  remove(key: string): void;
  pickFiles(): void;
  /** Set by the game's Java side: open the Mods / Import Mods screens (tests, the page panel). */
  openMods?: () => void;
  openImport?: () => void;
  /** Set by the game: opens the settings screen of the mod behind a library key (tests). */
  openConfigScreen?: (key: string) => void;
  // Client commands (Fabric): the game asks before sending a typed command to the server.
  hasClientCommands?(): boolean;
  /** The game made a dispatcher (handle): mods register their client commands into it. */
  registerClientCommands?(dispatcher: number, buildContext?: number): void;
  /** Handle of the FabricClientCommandSource commands run with (0 if none). */
  commandSource?(): number;
  /** Set by the game: adds a chat line (a Component handle), red if `error`. */
  chat?: (component: number, error: boolean) => void;
  /** Set by the game (tests): types a command as if from the chat screen; true if a mod handled it. */
  runCommand?: (command: string) => boolean;
  /** Set by the game (tests): the mods' client command names, comma-separated. */
  commandNames?: () => string;
}

type GameFn = (...a: unknown[]) => unknown;

export interface Modlab {
  game: Record<string, GameFn>;
  gameReady(): void;
  ready: boolean;
  runtime: ModRuntime | null;
  whenReady(): Promise<void>;
  loadJar(bytes: Uint8Array | ArrayBuffer, name: string): Promise<ModInfo>;
  list(): ModInfo[];
  /** Mods the integrated server's worker reported (TASKS-90 D2); 0 before it has loaded them. */
  serverModCount(): number;
  setEnabled(id: string, on: boolean): boolean;
  events: string[];
  library: ModLibrary;
  ui: ModlabUi;
  /** Saves jars to the library and loads them (drop, file picker, or the API). */
  importFiles(files: { name: string; bytes: Uint8Array }[]): Promise<void>;
  // Called by the game's hook sites (see javagen.ts N.java).
  fireVoid: HookGlue["fireVoid"];
  fireValue: HookGlue["fireValue"];
  fireCall: HookGlue["fireCall"];
  fireCallPre: HookGlue["fireCallPre"];
  fireCallPost: HookGlue["fireCallPost"];
  fireConst: HookGlue["fireConst"];
  fireArg: HookGlue["fireArg"];
  fireMethod: HookGlue["fireMethod"];
  fireRedirect: HookGlue["fireRedirect"];
  takeCancel: HookGlue["takeCancel"];
  cancelValue: HookGlue["cancelValue"];
  // Called by peers (javagen.ts PN.java): a mod object's overrides, and which methods it overrides.
  peerCall(o: number, k: number, args: unknown[]): unknown;
  peerMask(o: number): string;
  /** The last calls between the game and the mods, oldest first (also printed on the first page error). */
  callTrace(): string[];
  /** Names of the woven call sites' originals taken from the client's module (lmw_o<id>). */
  wovenOriginals(): string[];
  /**
   * Live weaving B5: routes a game method (owner "net/minecraft/...", method "name(desc)") to a woven
   * copy, or back to the game's own (fn null). False when the build has no redirect slot for it or the
   * method can suspend (a page frame must never run it).
   */
  redirect(owner: string, method: string, fn: ((self: number, args: unknown[]) => unknown) | null): boolean;
  /**
   * The game's compiled classes (game-classes.bin next to the client, tools/real/pack-classes.mjs),
   * fetched on first use; null when the client has none. Live weaving reads target methods from them.
   */
  gameClasses(): Promise<GameClasses | null>;
}

const DEFAULT_PROVIDED: Record<string, string> = { fabricloader: "0.19.3", java: "25", minecraft: "26.2", ...FABRIC_PROVIDED };
const MC = "net/minecraft/client/Minecraft";

export function installModlab(config: PageConfig, g: Record<string, unknown> = globalThis as never): Modlab {
  const existing = (g.modlab ?? {}) as Partial<Modlab>;
  const log = (s: string) => {
    m.events.push(s);
    if (m.events.length > 500) m.events.shift();
    console.log(`[modlab] ${s}`);
  };
  let glue: HookGlue | null = null;
  let peers: PeerHost | null = null;
  // Woven call sites' originals (tools/real/weave-hooks.ts exports lmw_o<id> from the client's module):
  // taken from the instance when the game's loader instantiates it. Only those names, only functions.
  const wovenExports: Record<string, GameFn> = {};
  // Taken before this bundle loaded (the server worker's stub instantiates first; web-inject.mjs).
  Object.assign(wovenExports, (g as { __lmWovenExports?: Record<string, GameFn> }).__lmWovenExports ?? {});
  const W = g.WebAssembly as typeof WebAssembly | undefined;
  if (W && typeof W.instantiate === "function" && !(W as { __lmWoven?: boolean }).__lmWoven) {
    const take = (r: unknown) => {
      const inst = r instanceof W.Instance ? r : (r as { instance?: unknown })?.instance;
      if (inst instanceof W.Instance) for (const [k, v] of Object.entries(inst.exports)) if (k.startsWith("lmw_") && typeof v === "function") wovenExports[k] = v as GameFn;
      return r;
    };
    const inst0 = W.instantiate.bind(W);
    (W as { instantiate: unknown }).instantiate = (...a: Parameters<typeof WebAssembly.instantiate>) => (inst0 as (...x: unknown[]) => Promise<unknown>)(...a).then(take);
    if (typeof W.instantiateStreaming === "function") {
      const str0 = W.instantiateStreaming.bind(W);
      (W as { instantiateStreaming: unknown }).instantiateStreaming = (...a: Parameters<typeof WebAssembly.instantiateStreaming>) => str0(...a).then(take);
    }
    // new WebAssembly.Instance(module, imports) (a loader that compiles first, then instantiates).
    if (typeof Proxy === "function") {
      (W as { Instance: unknown }).Instance = new Proxy(W.Instance, {
        construct: (t, a, nt) => take(Reflect.construct(t, a, nt)) as object,
      });
    }
    (W as { __lmWoven?: boolean }).__lmWoven = true;
  }
  // The last calls across the game/mod boundary: the first page error (a Wasm trap) prints them,
  // which names the call that broke the game (HANDOFF §8.1).
  const trace = new CallTrace(120);
  // Mod errors that slip past every guard stop at the page, not the game (shield.ts).
  if (typeof addEventListener === "function") shieldModErrors(globalThis as unknown as EventTarget, (m) => console.warn(m));
  if (typeof addEventListener === "function") {
    const dump = (what: string) => {
      const lines = trace.dumpOnce();
      if (lines) console.error(`[modlab] last ${lines.length} game/mod calls before the first ${what}:\n  ${lines.join("\n  ")}`);
    };
    addEventListener("error", () => dump("page error"));
    // A Java exception the game caught and reported (its crash screen): the calls before it too
    // (run 47344125739: ClassCastException in the first in-world "Render Frame").
    const con = g.console as { error?: (...a: unknown[]) => void } | undefined;
    if (con && typeof con.error === "function") {
      const orig = con.error.bind(con);
      con.error = (...a: unknown[]) => {
        orig(...a);
        // "Reported" or "Unreported exception thrown!" (run 47554335890: "Failed to create avatar models")
        if (typeof a[0] === "string" && /eported exception thrown/.test(a[0])) dump("game crash report");
      };
    }
    addEventListener("unhandledrejection", () => dump("unhandled rejection"));
  }
  // Key state for mods that read input through GLFW (fabric.ts glfwInvokeStatic).
  const held = new Set<number>();
  if (typeof addEventListener === "function") {
    const key = (down: boolean) => (e: KeyboardEvent) => {
      const k = glfwKeyOf(e.code);
      if (k !== null) down ? held.add(k) : held.delete(k);
    };
    addEventListener("keydown", key(true), true);
    addEventListener("keyup", key(false), true);
    addEventListener("mousedown", (e) => held.add(-1 - e.button), true);
    addEventListener("mouseup", (e) => held.delete(-1 - e.button), true);
    addEventListener("blur", () => held.clear());
  }
  // The two realms (TASKS-90 D2): the integrated server's worker loads the same saved mods into its own
  // module and says what ran there; the page counts a mod's server-side parts by that answer.
  const side = config.side ?? "client";
  const sides = typeof BroadcastChannel === "function" ? new BroadcastChannel("livemods-sides") : null;
  // Node (tests) keeps a process alive while a channel is open; browsers have no unref.
  (sides as { unref?: () => void } | null)?.unref?.();
  /** From the server worker: each mod's state there (id -> status and parts off). */
  const serverMods = new Map<string, { status: string; partsOff: string[]; reason: string }>();
  const SERVER_PART = "server-side: only the integrated server's worker runs it";
  let toldPage = "";
  const tellPage = () => {
    if (side !== "server" || !sides || !m.runtime) return;
    const mods = m.runtime.list().map((i) => ({ id: i.id, status: i.status, reason: i.reason, partsOff: i.partsOff ?? [] }));
    const sig = JSON.stringify(mods);
    if (sig === toldPage) return;
    toldPage = sig;
    sides.postMessage({ type: "lm-server-mods", mods });
  };
  // The worker loads its mods while the world starts, which can take minutes: the page hears how far it
  // got every few seconds (only when something changed), not only once the whole batch is in.
  if (side === "server" && sides && typeof setInterval === "function") {
    const timer = setInterval(tellPage, 3000) as unknown as { unref?: () => void };
    timer.unref?.();
  }
  if (side === "client" && sides) {
    sides.onmessage = (e: MessageEvent) => {
      const d = e.data as { type?: string; mods?: { id: string; status: string; reason: string; partsOff: string[] }[] };
      if (d?.type !== "lm-server-mods" || !Array.isArray(d.mods)) return;
      for (const x of d.mods) if (typeof x?.id === "string") serverMods.set(x.id, { status: String(x.status), reason: String(x.reason ?? ""), partsOff: Array.isArray(x.partsOff) ? x.partsOff.map(String).slice(0, 200) : [] });
      log(`server worker: ${d.mods.length} mod(s), ${d.mods.filter((x) => x.status === "active").length} active there`);
    };
  }
  /** A mod as the page sees it, with its server-side parts as the worker reported them. */
  const withServer = (i: ModInfo): ModInfo => {
    const sv = serverMods.get(i.id);
    if (!sv || side !== "client") return i;
    const own = i.partsOff ?? [];
    // Parts that only the server can run: done there when the worker has the mod active, unless the
    // worker reports the same method off. Everything the worker reports off counts too.
    const offThere = (p: string) => sv.partsOff.some((q) => q.split(" ")[0] === p.split(" ")[0]);
    const kept = sv.status === "active" ? own.filter((p) => !p.includes(SERVER_PART) || offThere(p)) : own;
    const fromServer = sv.status === "active" ? sv.partsOff.map((p) => `server: ${p}`) : [`server: the mod didn't load there (${sv.reason})`];
    return { ...i, partsOff: [...kept, ...fromServer] };
  };
  let resolveReady!: () => void;
  const readyP = new Promise<void>((r) => (resolveReady = r));
  const need = () => {
    if (!glue) throw new Error("modlab: a hook fired before the game registered itself");
    return glue;
  };
  /** To the launcher frame only (never "*"), when configured. */
  const postToLauncher = (msg: unknown) => {
    const parent = (g as { parent?: { postMessage?(m: unknown, origin: string): void } }).parent;
    if (config.launcherOrigin && config.launcherOrigin !== "*" && parent && parent !== (g as unknown) && typeof parent.postMessage === "function") parent.postMessage(msg, config.launcherOrigin);
  };
  // Woven hooks' arguments, stacked until the hook fires (fireVoid below; tools/real/weave-hooks.ts).
  const wovenArgs: unknown[] = [];
  let wovenLo = 0;
  let wovenValue: { v: number } | null = null;
  let wovenCall: { at: number; recv: boolean } | null = null;
  let wovenMethod = false;
  let wovenRedirect = false;
  /** Redirect slots in use (live weaving B5): hook id -> the woven copy that answers for the method. */
  const redirects = new Map<number, (self: number, args: unknown[]) => unknown>();
  // A redirect's answer, read by the slot right after (W.cancelInt, as a cancel value is): one int, or
  // the 32-bit halves of a long / double (low first), or a float's bits.
  const redirectValue: number[] = [];
  let slotRets: Map<number, string> | null = null;
  const halves = (bits: bigint) => [Number(BigInt.asIntN(32, bits)), Number(BigInt.asIntN(32, bits >> 32n))];
  const redirectRaw = (id: number, v: unknown): number[] => {
    slotRets ??= new Map(config.table.hooks.map((h) => [h.id, h.method.slice(h.method.indexOf(")") + 1)]));
    const ret = slotRets.get(id) ?? "I";
    if (ret === "J") return halves(BigInt.asIntN(64, typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v ?? 0)))));
    if (ret === "D") {
      f32.setFloat64(0, Number(v ?? 0));
      return halves(f32.getBigInt64(0));
    }
    if (ret === "F") {
      f32.setFloat32(0, Number(v ?? 0));
      return [f32.getInt32(0)];
    }
    return [typeof v === "string" ? Number((m.game as Record<string, GameFn>).lmStr?.(v) ?? 0) : typeof v === "boolean" ? (v ? 1 : 0) : Number(v ?? 0) | 0];
  };
  let wovenArgHook = false;
  let wovenFallback = 0;
  let wovenStr: ((h: number) => string | null) | null = null;
  const f32 = new DataView(new ArrayBuffer(8));
  const wovenArg = (id: number, x: number) => {
    switch (id) {
      case 99991: // long, low half
      case 99994: // double, low half
        wovenLo = x >>> 0;
        return;
      case 99992: // long, high half
        wovenArgs.push(BigInt.asIntN(64, (BigInt(x >>> 0) << 32n) | BigInt(wovenLo)));
        return;
      case 99993: // float bits
        f32.setInt32(0, x);
        wovenArgs.push(f32.getFloat32(0));
        return;
      case 99995: // double, high half
        f32.setUint32(0, x >>> 0);
        f32.setUint32(4, wovenLo);
        wovenArgs.push(f32.getFloat64(0));
        return;
      case 99996: // String (a handle)
        wovenArgs.push(x && wovenStr ? wovenStr(x) : null);
        return;
      case 99997: // boolean
        wovenArgs.push(x !== 0);
        return;
      case 99998: // the method's value (RETURN of a value method): the hook gets it and answers the new one
        wovenValue = { v: x };
        return;
      case 99986: // a parameter at entry (@ModifyVariable at HEAD): the value (99998) follows
        wovenArgHook = true;
        return;
      case 99985: // a redirect slot: the page's woven copy answers for the whole method (live weaving)
        wovenRedirect = true;
        return;
      case 99987: // a whole method (@WrapMethod, @Overwrite): the page runs it, the original is lmw_o<id>
        wovenMethod = true;
        return;
      case 99988: // a call site's arguments follow (static call): before them, the enclosing method's
      case 99989: // (instance call: the receiver's handle comes first)
        wovenCall = { at: wovenArgs.length, recv: id === 99989 };
        return;
      default: // int-sized, or an object handle
        wovenArgs.push(x);
    }
  };
  const traced = <R>(what: string, id: unknown, run: () => R): R => {
    const slot = trace.enter(what, id);
    try {
      const r = run();
      trace.leave(slot, r === null ? "null" : typeof r);
      return r;
    } catch (e) {
      trace.leave(slot, "threw");
      throw e;
    }
  };

  // The game's calls into the page must never throw back: a JS exception crossing into the Wasm can't
  // become a Java one (TeaVM's wrapException trapped with "illegal cast", then its runtime recursed
  // until the stack ran out: run 48030396557, a mod's third strike in a woven GuiRenderer.render hook).
  // The hook answers what changes nothing (the value it was given, or 0/null) and the error is logged.
  const reported = new Set<string>();
  // A failed hook's stand-in value has the site's own type: a long is 0n (Wasm takes no number for it).
  let retById: Map<number, string> | null = null;
  const zeroFor = (id: unknown): unknown => {
    if (!retById) {
      retById = new Map();
      for (const h of config.table.hooks) {
        const t = h.at === "FIELD" && h.target ? h.target.slice(h.target.indexOf(":") + 1) : h.target && h.target.includes("(") ? h.target.slice(h.target.indexOf(")") + 1) : h.method.includes("(") ? h.method.slice(h.method.indexOf(")") + 1) : "";
        retById.set(h.id, h.at === "NEW" ? "L" : t);
      }
    }
    return retById.get(Number(id)) === "J" ? 0n : 0;
  };
  const safe = <R>(what: string, id: unknown, fallback: () => R, run: () => R): R => {
    try {
      return run();
    } catch (e) {
      const k = `${what} ${String(id)}`;
      if (reported.size < 200 && !reported.has(k)) {
        reported.add(k);
        log(`${what} hook ${String(id)} failed; the game goes on as if no mod were there (${String((e as Error)?.message ?? e).slice(0, 200)})`);
      }
      return fallback();
    }
  };

  let gameClassesP: Promise<GameClasses | null> | null = null;
  const library = config.library ?? new ModLibrary();
  const BUILTIN: UiRow[] = [
    { key: "builtin:minecraft", id: "minecraft", name: "Minecraft", version: config.minecraftVersion ?? "26.2", description: "The base game.", authors: "Mojang Studios", verdict: "", status: "builtin", reason: "", badge: "Built in", summary: "", icon: "", enabled: true, builtin: true, fileName: "" },
    { key: "builtin:eaglercraft", id: "eaglercraft", name: "Eaglercraft 26.2", version: "u1", description: "Minecraft in the browser. Ported by o_xer.", authors: "o_xer", verdict: "", status: "builtin", reason: "", badge: "Built in", summary: "", icon: "", enabled: true, builtin: true, fileName: "" },
    { key: "builtin:livemods", id: "livemods", name: "Live Mods", version: "0.4", description: "Loads Fabric mods while the game runs, with no rebuild. Mods stay on this device.", authors: "maz_35 and team", verdict: "", status: "builtin", reason: "", badge: "Built in", summary: "", icon: "", enabled: true, builtin: true, fileName: "" },
  ];
  let rows: UiRow[] = [...BUILTIN];
  let revision = 1;
  const saved = new Map<string, SavedMod>();
  const loadedId = new Map<string, string>(); // library key -> runtime mod id
  const busy = new Set<string>();
  // Mod storage (config files): loaded from this device before any mod runs, saved on every change.
  const vfs = new Vfs();
  const filesLoaded = library.files().then((files) => {
    for (const [p, d] of files) vfs.write(p, d);
    vfs.onChange = (p, d) => void library.saveFile(p, d).catch((e) => log(`mod storage: could not save ${p} (${(e as Error).message})`));
  });
  // Mod assets: path -> bytes, from saved, enabled jars (the last enabled jar wins on clashes).
  let assets = new Map<string, Uint8Array>();
  let assetPaths: string[] = [];
  let assetSig = "";
  /** Asset set the game's last resource load saw (ModResources asks for the count each load). */
  let servedSig = "";
  const MAX_ASSET_BYTES = 96 * 1024 * 1024;
  // Mods' built-in resource packs (resourcepacks/<name>/ folders with a pack.mcmeta, the folder
  // Fabric's registerBuiltinPack / registerBuiltinResourcePack point at): offered in the game's
  // Resource Packs screen (ModPacks.java), one pack each, chosen by the player like any other.
  let packs: ModPackIndex[] = [];
  const MAX_PACK_BYTES = 64 * 1024 * 1024;
  const indexAssets = async (reload: boolean) => {
    const next = new Map<string, Uint8Array>();
    const nextPacks = new Map<string, ModPackIndex>();
    let total = 0;
    let packBytes = 0;
    for (const s of saved.values()) {
      if (!s.enabled) continue;
      const bytes = await library.bytes(s.key);
      if (!bytes) continue;
      try {
        // Jars nested in the mod (META-INF/jars: a library like Entity Culling's TRender) bring
        // their own textures and lang files; the outer jar's files win on clashes.
        const visit = async (b: Uint8Array, depth: number): Promise<void> => {
          const zip = ZipArchive.open(b);
          for (const name of zip.names()) {
            if (depth < 2 && name.startsWith("META-INF/jars/") && name.endsWith(".jar")) {
              try {
                await visit(await zip.read(name), depth + 1);
              } catch {
                log(`${s.fileName}: nested ${name} not readable for assets`);
              }
            }
          }
          for (const name of zip.names()) {
            if (name.endsWith("/")) continue;
            const pack = depth === 0 ? modPackPath(name) : null;
            if (pack) {
              const id = `livemods/${s.id || s.key.slice(0, 12)}/${pack.folder}`;
              let p = nextPacks.get(id);
              if (!p) nextPacks.set(id, (p = { id, title: `${s.name || s.id || s.fileName}: ${pack.folder}`, files: new Map() }));
              const data = await zip.read(name);
              if ((packBytes += data.length) > MAX_PACK_BYTES) continue;
              p.files.set(pack.rest, data);
              continue;
            }
            if (!name.startsWith("assets/")) continue;
            const data = await zip.read(name);
            if ((total += data.length) > MAX_ASSET_BYTES) break;
            next.set(name, data);
          }
        };
        await visit(bytes, 0);
      } catch (e) {
        log(`${s.fileName}: assets not readable (${(e as Error).message})`);
      }
    }
    // A folder with no pack.mcmeta isn't a pack (the game needs its metadata to list it).
    packs = [...nextPacks.values()].filter((p) => p.files.has("pack.mcmeta")).sort((a, b) => (a.id < b.id ? -1 : 1));
    for (const p of packs) p.paths = [...p.files.keys()].sort();
    const sig = [...next.keys()].sort().join("|") + `#${total}` + packs.map((p) => `|${p.id}:${p.files.size}`).join("");
    const changed = sig !== assetSig;
    assets = next;
    assetPaths = [...next.keys()].sort();
    assetSig = sig;
    if (changed && assetPaths.length) log(`assets: ${assetPaths.length} files from saved mods`);
    if (changed && packs.length) log(`resource packs from mods: ${packs.map((p) => `${p.title} (${p.files.size} files)`).join(", ")}`);
    if (changed && reload && m.ui.reloadResources) {
      log("assets changed: reloading resources");
      m.ui.reloadResources();
    }
  };
  const refresh = () => {
    const live = new Map((m.runtime?.list() ?? []).map((x) => [x.id, x]));
    rows = [
      ...BUILTIN,
      ...[...saved.values()].map((s): UiRow => {
        const info = loadedId.has(s.key) ? live.get(loadedId.get(s.key)!) : undefined;
        const verdict = info?.verdict ?? s.verdict ?? "";
        const status = busy.has(s.key) ? "loading" : info ? (s.enabled ? info.status : "off") : s.enabled ? (s.verdict ? "rejected" : "loading") : "off";
        const reason = info?.reason ?? s.reason ?? "";
        const off = status === "active" ? (info?.partsOff ?? []) : [];
        const words = playerWords(verdict, status, reason, off.length);
        return {
          key: s.key,
          id: s.id ?? "",
          name: s.name || s.id || s.fileName,
          version: s.version ?? "",
          description: s.description ?? "",
          authors: s.authors ?? "",
          verdict,
          status,
          reason,
          badge: words.badge,
          summary: words.summary,
          icon: s.icon ?? "",
          partsOff: off.join("; "),
          enabled: s.enabled,
          builtin: false,
          fileName: s.fileName,
        };
      }),
    ];
    revision++;
    ui?.refresh();
  };
  /** Loads (or re-enables) one saved jar in the runtime and records what it is. */
  const activate = async (s: SavedMod) => {
    const rt = m.runtime!;
    const known = loadedId.get(s.key);
    if (known && rt.list().some((x) => x.id === known)) {
      rt.setEnabled(known, true);
      return;
    }
    const bytes = await library.bytes(s.key);
    if (!bytes) return;
    busy.add(s.key);
    refresh();
    try {
      const info = await rt.addJar(bytes, s.fileName);
      loadedId.set(s.key, info.id);
      const meta = await modJsonMeta(bytes);
      const patch: Partial<SavedMod> = { id: info.id, name: info.name || meta.name, version: m.runtime!.report(info.id)?.mod?.version ?? meta.version, description: meta.description, authors: meta.authors, icon: meta.icon, verdict: info.verdict, reason: info.reason };
      Object.assign(s, patch);
      await library.update(s.key, patch);
      log(`${s.fileName}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason})` : ""} hooks=[${info.hooks.join(",")}]`);
    } finally {
      busy.delete(s.key);
      refresh();
    }
  };
  /** Records what a loaded jar is (its id, name, verdict) in the library. */
  const record = async (s: SavedMod, bytes: Uint8Array, info: ModInfo) => {
    loadedId.set(s.key, info.id);
    const meta = await modJsonMeta(bytes);
    const patch: Partial<SavedMod> = { id: info.id, name: info.name || meta.name, version: m.runtime!.report(info.id)?.mod?.version ?? meta.version, description: meta.description, authors: meta.authors, icon: meta.icon, verdict: info.verdict, reason: info.reason };
    Object.assign(s, patch);
    await library.update(s.key, patch);
    log(`${s.fileName}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason})` : ""} hooks=[${info.hooks.join(",")}]`);
  };
  /**
   * Loads several saved jars as one batch, as Fabric starts a game: all are in before any entrypoint
   * runs (a mod's optional integration with another sees it loaded).
   */
  const activateAll = async (list: SavedMod[]) => {
    const rt = m.runtime!;
    const fresh: { s: SavedMod; bytes: Uint8Array }[] = [];
    for (const s of list) {
      const known = loadedId.get(s.key);
      if (known && rt.list().some((x) => x.id === known)) rt.setEnabled(known, true);
      else {
        const bytes = await library.bytes(s.key);
        if (bytes) fresh.push({ s, bytes });
      }
    }
    if (!fresh.length) return;
    if (fresh.length === 1) return activate(fresh[0].s);
    for (const f of fresh) busy.add(f.s.key);
    refresh();
    try {
      const infos = await rt.addJars(fresh.map((f) => ({ bytes: f.bytes, fileName: f.s.fileName })));
      for (let k = 0; k < fresh.length; k++) if (infos[k]) await record(fresh[k].s, fresh[k].bytes, infos[k]);
    } finally {
      for (const f of fresh) busy.delete(f.s.key);
      refresh();
    }
  };

  const m: Modlab = {
    library,
    ui: {
      resCount: () => {
        servedSig = assetSig;
        return assetPaths.length;
      },
      resPath: (i) => assetPaths[i] ?? "",
      resHas: (p) => assets.has(p),
      resBase64: (p) => base64(assets.get(p) ?? new Uint8Array()),
      packCount: () => packs.length,
      packId: (i) => packs[i]?.id ?? "",
      packTitle: (i) => packs[i]?.title ?? "",
      packFileCount: (i) => packs[i]?.paths?.length ?? 0,
      packFile: (i, j) => packs[i]?.paths?.[j] ?? "",
      packHas: (i, p) => !!packs[i]?.files.has(p),
      packBase64: (i, p) => base64(packs[i]?.files.get(p) ?? new Uint8Array()),
      revision: () => revision,
      hasConfig: (key) => {
        const id = loadedId.get(key);
        return !!id && !!m.runtime?.hasConfigScreen(id);
      },
      openConfig: (key, parent) => {
        const id = loadedId.get(key);
        if (!id || !m.runtime || !peers) return 0;
        const refs = peers.refs;
        const screen = m.runtime.configScreen(id, wrapValue(refs, `L${SCREEN};`, parent));
        try {
          return screen === null || screen === undefined ? 0 : Number(unwrapValue(refs, screen, `L${SCREEN};`));
        } catch (e) {
          log(`${id}: config screen can't be shown (${(e as Error).message})`);
          return 0;
        }
      },
      hasClientCommands: () => !!m.runtime?.hasClientCommands(),
      registerClientCommands: (handle, ctx) => {
        const d = peers?.refs.ref("com/mojang/brigadier/CommandDispatcher", handle);
        // The world's CommandBuildContext (registry access): Kotlin mods check it is not null.
        const c = ctx ? peers?.refs.ref("net/minecraft/commands/CommandBuildContext", ctx) : null;
        if (m.runtime && d) m.runtime.registerClientCommands(d, c ?? null);
      },
      commandSource: () => {
        if (!m.runtime || !peers) return 0;
        const refs = peers.refs;
        const src = m.runtime.commandSource((component, error) => {
          try {
            m.ui.chat?.(Number(unwrapValue(refs, component, "Lnet/minecraft/network/chat/Component;")), error);
          } catch (e) {
            log(`client command chat line dropped (${(e as Error).message})`);
          }
        });
        if (!src) return 0;
        try {
          return Number(unwrapValue(refs, src.source, "Ljava/lang/Object;", src.vm));
        } catch (e) {
          log(`client commands: no source object (${(e as Error).message})`);
          return 0;
        }
      },
      count: () => rows.length,
      get: (i, field) => {
        const r = rows[i] as unknown as Record<string, unknown> | undefined;
        const v = r?.[field];
        return v === undefined || v === null ? "" : String(v);
      },
      setEnabled: (key, on) => {
        const s = saved.get(key);
        if (!s || s.enabled === on) return;
        s.enabled = on;
        void library.update(key, { enabled: on });
        if (on && m.ready) void activate(s);
        else if (!on && loadedId.has(key)) m.runtime?.setEnabled(loadedId.get(key)!, false);
        log(`${s.fileName}: ${on ? "enabled" : "disabled"}`);
        void indexAssets(true);
        refresh();
      },
      remove: (key) => {
        const s = saved.get(key);
        if (!s) return;
        if (loadedId.has(key)) m.runtime?.setEnabled(loadedId.get(key)!, false);
        saved.delete(key);
        void library.remove(key).then(() => indexAssets(true));
        log(`${s.fileName}: removed`);
        refresh();
      },
      pickFiles: () => {
        if (typeof document === "undefined") return;
        const input = document.createElement("input");
        input.type = "file";
        input.accept = ".jar";
        input.multiple = true;
        input.onchange = () => void readFiles(input.files).then((f) => m.importFiles(f));
        input.click();
      },
    },
    async importFiles(files) {
      const todo: SavedMod[] = [];
      for (const f of files) {
        const s = await library.add(f.bytes, f.name);
        const mine = saved.get(s.key) ?? s;
        saved.set(s.key, mine);
        if (!mine.enabled) {
          mine.enabled = true;
          await library.update(s.key, { enabled: true });
        }
        todo.push(mine);
      }
      refresh();
      if (m.ready) await activateAll(todo);
      await indexAssets(true);
    },
    game: existing.game ?? {},
    ready: false,
    runtime: null,
    events: [],
    whenReady: () => readyP,
    redirect(owner, method, fn) {
      const h = config.table.hooks.find((x) => x.at === "REDIRECT" && x.owner === owner && x.method === method);
      if (!h || ((h as { suspends?: boolean }).suspends && reallyPauses(owner, method))) return false;
      const setWoven = typeof m.game.setWoven === "function" ? (m.game.setWoven as GameFn) : null;
      if (!setWoven) return false;
      if (fn) redirects.set(h.id, fn);
      else redirects.delete(h.id);
      setWoven(h.id, fn ? 1 : 0);
      return true;
    },
    gameClasses: () =>
      (gameClassesP ??= (async () => {
        try {
          const res = await fetch(new URL("game-classes.bin", location.href).href);
          if (!res.ok) return null;
          const gc = openGameClasses(new Uint8Array(await res.arrayBuffer()));
          log(`game classes: ${gc.names().length} (live weaving)`);
          return gc;
        } catch (e) {
          log(`game classes not available: ${String((e as Error)?.message ?? e)}`);
          return null;
        }
      })()),
    gameReady() {
      if (m.ready) return;
      const game = m.game;
      const fn = (name: string): GameFn => {
        // Woven bridge members (lmw_b<n>, tools/real/weave-hooks.ts) come from the module's exports.
        const f = game[name] ?? wovenExports[name];
        if (typeof f !== "function") throw new Error(`game function ${name} is not installed`);
        return f;
      };
      const methods: BridgeSpec["methods"] = {};
      // Woven exports (lmw_*) take and give Strings as handles: converted here by the member's descriptor.
      const lmStr = (x: unknown) => (typeof x === "string" && typeof game.lmStr === "function" ? Number(game.lmStr(x)) : x);
      const lmStrOf = (h: unknown) => (typeof game.lmStrOf === "function" && h ? String(game.lmStrOf(h)) : null);
      const wovenFn = (name: string, desc: string): GameFn => {
        const w = wovenExports[name];
        const { params, ret } = parseMethodDesc(desc);
        return (self, ...args) => {
          const r = w(self, ...args.map((a, i) => (params[i] === "Ljava/lang/String;" ? lmStr(a) : a)));
          return ret === "Ljava/lang/String;" ? lmStrOf(r) : r;
        };
      };
      // Only members this module has (the server's worker registers the generic functions alone, and
      // has its own woven exports): a missing one is "not exposed", never a reachable-looking member.
      const present = (name: string) => typeof game[name] === "function" || typeof wovenExports[name] === "function";
      for (const [key, name] of Object.entries(config.bridge.methods)) {
        if (!present(name)) continue;
        const call = !(name in game) && wovenExports[name] ? wovenFn(name, key.slice(key.indexOf("(")).replace(/#direct$/, "")) : null;
        methods[key] = trace.wrap("bridge", key, (self: number, args: unknown[]) => (call ?? fn(name))(self, ...args));
      }
      const fields: NonNullable<BridgeSpec["fields"]> = {};
      for (const [key, f] of Object.entries(config.bridge.fields)) {
        if (!present(f.get)) continue;
        const wovenString = !(f.get in game) && !!wovenExports[f.get] && key.endsWith(":Ljava/lang/String;");
        fields[key] = { get: (self) => (wovenString ? lmStrOf(fn(f.get)(self)) : fn(f.get)(self)), set: f.set ? (self, v) => void fn(f.set!)(self, wovenString ? lmStr(v) : v) : undefined };
      }
      const ctors: NonNullable<BridgeSpec["ctors"]> = {};
      for (const [key, name] of Object.entries(config.bridge.ctors ?? {})) if (present(name)) ctors[key] = (args) => fn(name)(0, ...args);
      const originals: Originals = {};
      // Call/field/new/method hooks whose game original isn't in this module (the server's worker has the
      // shared table but not every o<id>): kept off, so the game makes its own call there. Run 48928168032:
      // hook 363 fired in the worker with no o363, failed, and its fallback 0 broke a long (no world).
      const noOriginal = new Set<number>();
      for (const h of config.table.hooks) {
        if (!(h.at === "INVOKE" || h.at === "FIELD" || h.at === "NEW" || h.at === "METHOD")) continue;
        if ((h as { woven?: boolean }).woven) {
          // The original's descriptor: the call's target, or the method itself.
          const desc = h.at === "INVOKE" && h.target ? h.target.slice(h.target.indexOf("(")) : h.method.slice(h.method.indexOf("("));
          if (`lmw_o${h.id}` in wovenExports) originals[h.id] = (handle, args) => wovenFn(`lmw_o${h.id}`, desc)(handle, ...args);
        } else if (present(`o${h.id}`)) originals[h.id] = (handle, args) => fn(`o${h.id}`)(handle, ...args);
        else if (!h.live) noOriginal.add(h.id);
      }
      if (noOriginal.size) log(`${noOriginal.size} call hook(s) have no original in this module: they stay off here`);
      const wovenCalls = config.table.hooks.filter((h) => (h as { woven?: boolean }).woven && h.at === "INVOKE").length;
      if (wovenCalls) log(`woven call sites: ${wovenCalls}, originals found for ${Object.keys(wovenExports).length}`);
      const refs = new HandleRefs();
      const peerSpecs: PeerSpec[] = Object.entries(config.bridge.peers ?? {}).flatMap(([key, p]) => {
        const has = (n: string) => typeof game[n] === "function";
        const ctors = Object.fromEntries(Object.entries(p.ctors).filter(([, n]) => has(n)).map(([d, n]) => [d, (o: number, args: unknown[]) => fn(n)(o, ...args)]));
        if (!Object.keys(ctors).length) return [];
        return [
          {
            key,
            super: p.super,
            interfaces: p.interfaces,
            ancestors: p.ancestors,
            ctors,
            methods: p.methods.map((x) => ({ name: x.name, desc: x.desc, orig: x.orig, abstract: x.abstract, js: x.js, sup: x.sup && has(x.sup) ? (self: number, args: unknown[]) => fn(x.sup!)(self, ...args) : undefined })),
            fields: Object.fromEntries(Object.entries(p.fields).filter(([, f]) => has(f.get)).map(([k, f]) => [k, { get: (self: number) => fn(f.get)(self), set: f.set && has(f.set) ? (self: number, v: unknown) => void fn(f.set!)(self, v) : undefined }])),
          },
        ];
      });
      peers = new PeerHost(peerSpecs, refs);
      if (typeof game.lmLastError === "function") refs.lastError = () => (game.lmLastError() as string | null) ?? null;
      // Deferred game calls (handles.ts DEFERRED), once the build's Java side (Deferred.java) has said it
      // drains them; before that (or in older builds) the call goes to the game directly.
      const deferQ: [number, number][] = [];
      let deferCur = 0;
      const ui = m.ui as unknown as Record<string, unknown>;
      ui.deferNext = () => {
        const e = deferQ.shift();
        if (!e) return -1;
        deferCur = e[1];
        return e[0];
      };
      ui.deferArg = () => deferCur;
      refs.defer = (kind, arg) => {
        if (!ui.deferReady) return false;
        deferQ.push([kind, arg]);
        return true;
      };
      // Strings, boxed numbers and arrays where the game takes or returns Object or an array (javagen helpers).
      if (typeof game.lmStr === "function" && typeof game.lmKind === "function" && typeof game.lmArrLen === "function") {
        const g = game as Record<string, (...a: unknown[]) => unknown>;
        wovenStr = (h) => String(g.lmStrOf(h));
        refs.values = {
          str: (x) => Number(g.lmStr(x)),
          box: (k, v) => Number(g.lmBox(k, v)),
          boxLong: (v) => Number(g.lmBoxJ(v)),
          kind: (h) => Number(g.lmKind(h)),
          strOf: (h) => String(g.lmStrOf(h)),
          numOf: (h) => Number(g.lmNumOf(h)),
          longOf: (h) => BigInt(g.lmLongOf(h) as bigint),
          newArray: (desc, n) => {
            const f = g[`lmNewArr_${desc.slice(1).replace(/;$/, "").replace(/\//g, "_")}`];
            return typeof f === "function" ? Number(f(n)) : 0;
          },
          arrLen: (h) => Number(g.lmArrLen(h)),
          arrGet: (h, i) => Number(g.lmArrGet(h, i)),
          arrSet: (h, i, v) => void g.lmArrSet(h, i, v),
          arrGetN: (h, i) => Number(g.lmArrGetN(h, i)),
          arrSetN: (h, i, v) => void g.lmArrSetN(h, i, v),
          arrGetJ: (h, i) => BigInt(g.lmArrGetJ(h, i) as bigint),
          arrSetJ: (h, i, v) => void g.lmArrSetJ(h, i, v),
          ...(typeof g.lmNewColl === "function"
            ? { newColl: (k: number) => Number(g.lmNewColl(k)), collAdd: (c: number, v: number) => void g.lmCollAdd(c, v), mapPut: (m: number, k: number, v: number) => void g.lmMapPut(m, k, v), ...(typeof g.lmIterOf === "function" ? { iterOf: (c: number) => Number(g.lmIterOf(c)) } : {}) }
            : {}),
          ...(typeof g.lmIsA === "function" ? { isA: (h: number, c: string) => Number(g.lmIsA(h, c)) } : {}),
          ...(typeof g.lmOpt === "function" && typeof g.lmOptGet === "function" ? { newOpt: (v: number) => Number(g.lmOpt(v)), optGet: (h: number) => Number(g.lmOptGet(h)) } : {}),
          ...(typeof g.lmStreamArr === "function" ? { streamArr: (h: number) => Number(g.lmStreamArr(h)) } : {}),
          ...(typeof g.lmClassOf === "function" ? { classOf: (h: number) => (g.lmClassOf(h) as string | null) ?? null } : {}),
        };
      }
      if (typeof game.lmReader === "function" && typeof game.lmWriter === "function" && typeof game.lmWriterText === "function") {
        refs.io = { reader: (t) => Number(game.lmReader(t)), writer: () => Number(game.lmWriter()), writerText: (h) => String(game.lmWriterText(h)) };
      }
      const runtime = new ModRuntime({
        table: config.table,
        bridge: handleBridge({ methods, fields, ctors, declarers: config.bridge.declarers, supers: config.bridge.supers }, refs),
        minecraftVersion: config.minecraftVersion ?? "26.2",
        providedMods: new Map(Object.entries({ ...DEFAULT_PROVIDED, ...config.provided })),
        vfs,
        side: config.side ?? "client",
        // Live weaving (src/weave/live.ts): only in a build with redirect slots (LM_REDIRECT=1).
        live: config.table.hooks.some((h) => h.at === "REDIRECT")
          ? {
              classBytes: async (owner) => (await m.gameClasses())?.get(owner) ?? null,
              redirect: (owner, method, on) => {
                const slot = config.table.hooks.find((h) => h.at === "REDIRECT" && h.owner === owner && h.method === method);
                return !!slot && m.redirect(owner, method, on ? (self, args) => need().fireRedirect(slot.id, self, args) : null);
              },
            }
          : undefined,
        keyDown: (k) => held.has(k),
        minecraft: () => {
          const get = config.bridge.methods[`${MC}.getInstance()L${MC};`];
          if (!get || typeof game[get] !== "function") return null;
          return refs.ref(MC, Number(game[get](0)));
        },
        onHooksChanged: (active, split) => {
          const set = fn("setHook");
          // Split call sites (the game makes the call itself) in builds that have them.
          if (typeof game.setSplit === "function") for (const h of config.table.hooks) if (h.target && !(h as { woven?: boolean }).woven && !h.live) (game.setSplit as GameFn)(h.id, split.has(h.id) ? 1 : 0);
          // Debug switch: hook ids listed in globalThis.__lmHookOff stay off (bisecting a mod's hooks).
          const off = new Set(Array.isArray(g.__lmHookOff) ? (g.__lmHookOff as unknown[]).map(Number) : []);
          for (const id of noOriginal) if (active.has(id)) off.add(id);
          // Woven hooks (ids from 100000, tools/real/weave-hooks.ts) have their own flags (W.ON): never
          // Hooks.ON, which is only as long as the compiled list.
          const setWoven = typeof game.setWoven === "function" ? (game.setWoven as GameFn) : null;
          for (const h of config.table.hooks) {
            if (h.at === "REDIRECT" || h.live) continue; // redirect slots: modlab.redirect() alone; live sites: no flag of their own
            const on = active.has(h.id) && !off.has(h.id) ? 1 : 0;
            if ((h as { woven?: boolean }).woven) setWoven?.(h.id, on);
            else set(h.id, on);
          }
          log(`active hooks: ${[...active].join(",") || "none"}${off.size ? ` (kept off: ${[...off].join(",")})` : ""}`);
        },
        onEvent: (e) => {
          if (e.type === "log") return console.log(`[mod ${e.mod}] ${e.detail}`);
          if (e.type === "strike" || e.type === "disabled") trace.leave(trace.enter(e.type, `${e.mod}: ${e.detail.slice(0, 120)}`), "");
          log(`${e.mod}: ${e.type} ${e.detail}`);
        },
      });
      glue = hookGlue(runtime, config.table, refs, originals);
      peers.guard = (vm, where, run, fallback) => runtime.runFor(vm, where, run, fallback);
      if (peerSpecs.length) log(`peers: ${peerSpecs.length} game types mods can extend or implement`);
      m.runtime = runtime;
      m.ready = true;
      const missing = Object.values(config.bridge.methods).filter((n) => typeof game[n] !== "function" && typeof wovenExports[n] !== "function");
      log(`game ready: ${Object.keys(game).length} functions, ${config.table.hooks.length} hooks${missing.length ? `, missing: ${missing.join(",")}` : ""}`);
      if (typeof requestAnimationFrame === "function") {
        const tick = () => {
          runtime.endFrame();
          runtime.beginFrame();
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }
      resolveReady();
      postToLauncher({ type: "lm-ready" });
      // Saved mods: show all, load the enabled ones.
      void library.list().then(async (list) => {
        for (const s of list) if (!saved.has(s.key)) saved.set(s.key, s);
        refresh();
        await filesLoaded; // mods read their config files as they start
        await activateAll([...saved.values()].filter((s) => s.enabled && !loadedId.has(s.key)));
        if (list.length) log(`library: ${list.length} saved mod(s), ${list.filter((x) => x.enabled).length} enabled`);
        tellPage();
      });
      refresh();
    },
    async loadJar(bytes, name) {
      if (!m.ready) log(`${name}: waiting for the game to start`);
      await readyP;
      const info = await m.runtime!.addJar(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), name);
      log(`${name}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason})` : ""} hooks=[${info.hooks.join(",")}]`);
      ui?.refresh();
      tellPage();
      return info;
    },
    list: () => (m.runtime?.list() ?? []).map(withServer),
    serverModCount: () => serverMods.size,
    setEnabled(id, on) {
      const r = m.runtime?.setEnabled(id, on) ?? false;
      ui?.refresh();
      return r;
    },
    // Hooks woven into the linked module (tools/real/weave-hooks.ts) pass their arguments first, one
    // W.fireI(WOVEN_ARG_*, 0, x) each (longs and doubles in two 32-bit halves, objects as handles),
    // then fire the hook through W.fire(id, self).
    fireVoid: (id, self, ...a) =>
      safe("fireVoid", id, () => wovenFallback, (): number => {
      wovenFallback = 0;
      if (id >= 99986 && id <= 99999) {
        wovenArg(id, Number(a[0]));
        return 0;
      }
      if (wovenRedirect) {
        const args = wovenArgs.splice(0);
        wovenRedirect = false;
        const r = redirects.get(id);
        // 0: the game runs its own method (nothing woven, or the woven copy failed: safe() gives 0).
        if (!r) return 0;
        const v = traced("redirect", id, () => r(Number(self), args));
        redirectValue.length = 0;
        redirectValue.push(...redirectRaw(id, v));
        return 1; // handled: the slot reads the value (cancelValue) and returns
      }
      if (wovenArgs.length || wovenValue || wovenCall || wovenMethod || wovenArgHook || id >= 100000) {
        const args = wovenArgs.splice(0);
        const value = wovenValue;
        // A failing woven value or parameter hook leaves the value as it was.
        wovenFallback = value ? value.v : 0;
        const call = wovenCall;
        const method = wovenMethod;
        const argHook = wovenArgHook;
        wovenValue = null;
        wovenCall = null;
        wovenMethod = false;
        wovenArgHook = false;
        if (argHook && value) return glue ? traced("fireArg", id, () => Number(need().fireArg(id, self, value.v, args) ?? value.v) | 0) : value.v;
        // Values back into woven code: an int-sized value or a handle (a String: its handle).
        const raw = (r: unknown) => (typeof r === "string" ? Number((m.game as Record<string, GameFn>).lmStr?.(r) ?? 0) : Number(r ?? 0) | 0);
        if (method) return glue ? traced("fireMethod", id, () => raw(need().fireMethod(id, self, args))) : 0;
        if (call) {
          // A woven call site: the page makes the call (its original is the export lmw_o<id>).
          if (!glue) return 0;
          const enclosing = args.slice(0, call.at);
          const rest = args.slice(call.at);
          const recv = call.recv ? Number(rest.shift()) : 0;
          return traced("fireCall", id, () => raw(need().fireCall(id, self, recv, rest, enclosing)));
        }
        // Woven hooks sit in code that also runs before the game registers (bootstrap, the first
        // screens): nothing can be listening yet, so they do nothing until then (a value stays as it is).
        if (!glue) return value ? value.v : 0;
        if (value) return traced("fireValue", id, () => Number(need().fireValue(id, self, value.v, ...args)) | 0);
        const fired = traced("fireVoid", id, () => need().fireVoid(id, self, ...args));
        // A cancel with a long/float/double value: woven code reads it as 32-bit halves (W.cancelInt).
        if (fired === 1) {
          const ret = (slotRets ??= new Map(config.table.hooks.map((h) => [h.id, h.method.slice(h.method.indexOf(")") + 1)]))).get(id);
          if (ret === "J" || ret === "F" || ret === "D") {
            redirectValue.length = 0;
            redirectValue.push(...redirectRaw(id, need().cancelValue()));
          }
        }
        return fired;
      }
      return traced("fireVoid", id, () => need().fireVoid(id, self, ...a));
    }),
    fireValue: (id, self, v, ...a) => safe("fireValue", id, () => v, () => traced("fireValue", id, () => sameKind(v, need().fireValue(id, self, v, ...a)))),
    fireCall: (id, self, recv, a, e, l) => safe("fireCall", id, () => zeroFor(id), () => traced("fireCall", id, () => need().fireCall(id, self, recv, a, e, l))),
    fireCallPre: (id, self, recv, a, e, l) => safe("fireCallPre", id, () => 0, () => traced("fireCallPre", id, () => need().fireCallPre(id, self, recv, a, e, l))),
    fireCallPost: (id, self, v, e, l) => safe("fireCallPost", id, () => v, () => traced("fireCallPost", id, () => sameKind(v, need().fireCallPost(id, self, v, e, l)))),
    fireConst: (id, self, v, e, l) => safe("fireConst", id, () => v, () => traced("fireConst", id, () => sameKind(v, need().fireConst(id, self, v, e, l)))),
    fireArg: (id, self, v, e) => safe("fireArg", id, () => v, () => traced("fireArg", id, () => sameKind(v, need().fireArg(id, self, v, e)))),
    fireMethod: (id, self, a) => safe("fireMethod", id, () => zeroFor(id), () => traced("fireMethod", id, () => need().fireMethod(id, self, a))),
    // Throws when the woven copy can't answer: the caller (a redirect slot) lets the game's own method run.
    fireRedirect: (id, self, a) => traced("fireRedirect", id, () => need().fireRedirect(id, self, a)),
    takeCancel: () => safe("takeCancel", "", () => 0, () => (glue ? glue.takeCancel() : 0)),
    cancelValue: () => {
      // A redirect slot's answer (live weaving) first: the slot reads it right after the handled flag.
      if (redirectValue.length) return redirectValue.shift()!;
      return safe("cancelValue", "", () => 0, () => traced("cancelValue", need().cancelInfo?.() ?? "", () => need().cancelValue()));
    },
    peerCall: (o, k, args) => traced("peerCall", k, () => (peers ? peers.call(o, k, args) : 0)),
    peerMask: (o) => peers?.mask(o) ?? "",
    callTrace: () => trace.lines(),
    wovenOriginals: () => Object.keys(wovenExports),
  };
  // Sandbox phase 1: the launcher (parent frame, one configured origin) sends jars and on/off.
  if (config.launcherOrigin && typeof addEventListener === "function") {
    addEventListener("message", (e: MessageEvent) => {
      const msg = launcherMessage(e.data, e.origin, config.launcherOrigin!);
      if (!msg) return;
      void (async () => {
        if (msg.type === "lm-jars") for (const j of msg.jars) await m.loadJar(new Uint8Array(j.bytes), j.name);
        else m.setEnabled(msg.id, msg.on);
        postToLauncher(stateMessage(m.list()));
      })();
    });
  }

  // The game registers its reload function once its menu is up. The first resource load happens
  // before the game's first client hook, so if saved mods have assets it hasn't seen, reload once.
  let reloadFn: (() => void) | undefined;
  Object.defineProperty(m.ui, "reloadResources", {
    configurable: true,
    enumerable: true,
    get: () => reloadFn,
    set: (f: (() => void) | undefined) => {
      const first = !reloadFn;
      reloadFn = f;
      if (first && f && assetPaths.length && servedSig !== assetSig) {
        log("assets: the first resource load ran before the game was ready; reloading with mod assets");
        f();
      }
    },
  });
  g.modlab = m;
  // Before the game's first resource load: make saved mods' assets available.
  void library.list().then(async (list) => {
    for (const s of list) if (!saved.has(s.key)) saved.set(s.key, s);
    await indexAssets(false);
  });
  const ui = (config.ui ?? typeof document !== "undefined") && typeof document !== "undefined" ? panel(m) : null;
  log(`page runtime installed (${config.table.hooks.length} hooks, ${Object.keys(config.bridge.methods).length} bridge methods)`);
  // The game got there first: its functions are already registered.
  if (typeof m.game.setHook === "function") m.gameReady();
  return m;
}

/** A small dev panel: drop .jar files anywhere, or pick them; shows each mod's verdict. Jon's real UI replaces this. */
function panel(m: Modlab): { refresh(): void } {
  const root = document.createElement("div");
  root.id = "modlab-panel";
  root.style.cssText = "position:fixed;left:8px;bottom:8px;z-index:2147483647;font:12px/1.4 system-ui,sans-serif;color:#fff;";
  const btn = document.createElement("button");
  btn.style.cssText = "background:#1d2b1d;color:#cfc;border:1px solid #4a4;border-radius:4px;padding:3px 8px;cursor:pointer;";
  const box = document.createElement("div");
  box.style.cssText = "display:none;margin-top:4px;background:rgba(0,0,0,.85);border:1px solid #4a4;border-radius:4px;padding:8px;max-width:420px;max-height:50vh;overflow:auto;";
  const pick = document.createElement("input");
  pick.type = "file";
  pick.accept = ".jar";
  pick.multiple = true;
  const list = document.createElement("div");
  const status = document.createElement("div");
  status.style.cssText = "color:#aaa;margin:4px 0;";
  box.append(status, pick, list);
  root.append(box, btn);
  btn.onclick = () => (box.style.display = box.style.display === "none" ? "block" : "none");
  const add = (files: FileList | null) => void readFiles(files).then((f) => m.importFiles(f)).catch((e) => console.error("[modlab]", e));
  pick.onchange = () => add(pick.files);
  addEventListener("dragover", (e) => {
    if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
  });
  addEventListener(
    "drop",
    (e) => {
      const files = e.dataTransfer?.files;
      if (!files || !Array.from(files).some((f) => f.name.endsWith(".jar"))) return;
      e.preventDefault();
      e.stopPropagation();
      add(files);
    },
    true,
  );
  const refresh = () => {
    const mods = m.list();
    btn.textContent = `Mods (${mods.filter((x) => x.status === "active").length})`;
    status.textContent = m.ready ? "Drop .jar files on the page (or use Mods > Import Mods in game). They stay on this device." : "Waiting for the game to start…";
    list.replaceChildren(
      ...mods.map((x) => {
        const row = document.createElement("div");
        row.style.cssText = "border-top:1px solid #333;padding:3px 0;";
        const w = playerWords(x.verdict, x.status, x.reason, x.status === "active" ? (x.partsOff?.length ?? 0) : 0);
        row.textContent = `${x.name}: ${w.badge}${w.summary ? ` — ${w.summary}` : ""}`;
        row.title = `${x.id}: ${x.verdict}, ${x.status}${x.reason ? ` — ${x.reason}` : ""}`; // details on hover
        return row;
      }),
    );
  };
  const mount = () => document.body.append(root);
  if (document.body) mount();
  else addEventListener("DOMContentLoaded", mount);
  refresh();
  return { refresh };
}

async function readFiles(files: FileList | null): Promise<{ name: string; bytes: Uint8Array }[]> {
  const out: { name: string; bytes: Uint8Array }[] = [];
  for (const f of Array.from(files ?? [])) if (f.name.toLowerCase().endsWith(".jar")) out.push({ name: f.name, bytes: new Uint8Array(await f.arrayBuffer()) });
  return out;
}

/** Name, version, description and authors from fabric.mod.json (display only). */
export async function modJsonMeta(bytes: Uint8Array): Promise<{ name?: string; version?: string; description?: string; authors?: string; icon?: string }> {
  try {
    const zip = ZipArchive.open(bytes);
    if (!zip.has("fabric.mod.json")) return {};
    const j = parseLenientJson(await zip.readText("fabric.mod.json"), "fabric.mod.json") as Record<string, unknown>;
    const people = Array.isArray(j.authors) ? j.authors.map((a) => (typeof a === "string" ? a : (a as { name?: string })?.name ?? "")).filter(Boolean) : [];
    return {
      name: typeof j.name === "string" ? j.name : undefined,
      version: typeof j.version === "string" ? j.version : undefined,
      description: typeof j.description === "string" ? j.description.slice(0, 400) : undefined,
      authors: people.join(", ") || undefined,
      icon: await modIcon(zip, j.icon),
    };
  } catch {
    return {};
  }
}

/**
 * The mod's icon (fabric.mod.json "icon": a path, or sizes -> paths; the one closest to 64 px), as base64
 * PNG for the Mods screen. Only PNGs up to 256 KB; anything else shows the letter tile.
 */
/** A mod's built-in resource pack: its files by path inside the pack folder. */
export interface ModPackIndex {
  id: string;
  title: string;
  files: Map<string, Uint8Array>;
  paths?: string[];
}

/**
 * `resourcepacks/<folder>/<rest>` in a mod jar: the pack folder and the path inside it. Fabric resolves
 * a built-in pack's id path to that folder; only plain folder names, and no `..` anywhere.
 */
export function modPackPath(name: string): { folder: string; rest: string } | null {
  const m = /^resourcepacks\/([A-Za-z0-9_.-]+)\/(.+)$/.exec(name);
  if (!m || m[1] === "." || m[1] === ".." || m[2].split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  return { folder: m[1], rest: m[2] };
}

async function modIcon(zip: ZipArchive, icon: unknown): Promise<string | undefined> {
  let path: string | undefined;
  if (typeof icon === "string") path = icon;
  else if (icon && typeof icon === "object") {
    const sizes = Object.entries(icon as Record<string, unknown>).filter(([, v]) => typeof v === "string").map(([k, v]) => [Number(k) || 0, v as string] as const);
    path = sizes.sort((a, b) => Math.abs(a[0] - 64) - Math.abs(b[0] - 64))[0]?.[1];
  }
  path = path?.replace(/^\/+/, "");
  if (!path || !path.toLowerCase().endsWith(".png") || !zip.has(path)) return undefined;
  const data = await zip.read(path);
  if (data.length > 256 * 1024 || data[0] !== 0x89 || data[1] !== 0x50) return undefined;
  return base64(data);
}

function base64(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 0x8000) s += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return typeof btoa === "function" ? btoa(s) : Buffer.from(bytes).toString("base64");
}
