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
import { ModRuntime, type ModInfo } from "../runtime/runtime.ts";
import { HandleRefs, handleBridge, hookGlue, type BridgeSpec, type HookGlue, type Originals } from "../runtime/handles.ts";
import type { HookTable } from "../runtime/hooktable.ts";

export interface BridgeNames {
  methods: Record<string, string>;
  fields: Record<string, { get: string; set?: string }>;
}

export interface PageConfig {
  table: HookTable;
  bridge: BridgeNames;
  minecraftVersion?: string;
  /** Mods the client counts as installed (id -> version), for dependency checks. */
  provided?: Record<string, string>;
  /** Show the small drop-in panel. Default true when a DOM is present. */
  ui?: boolean;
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
  setEnabled(id: string, on: boolean): boolean;
  events: string[];
  // Called by the game's hook sites (see javagen.ts N.java).
  fireVoid: HookGlue["fireVoid"];
  fireValue: HookGlue["fireValue"];
  fireCall: HookGlue["fireCall"];
  fireConst: HookGlue["fireConst"];
  fireArg: HookGlue["fireArg"];
  fireMethod: HookGlue["fireMethod"];
  takeCancel: HookGlue["takeCancel"];
  cancelValue: HookGlue["cancelValue"];
}

const DEFAULT_PROVIDED: Record<string, string> = { fabricloader: "0.19.3", java: "25", minecraft: "26.2" };

export function installModlab(config: PageConfig, g: Record<string, unknown> = globalThis as never): Modlab {
  const existing = (g.modlab ?? {}) as Partial<Modlab>;
  const log = (s: string) => {
    m.events.push(s);
    if (m.events.length > 500) m.events.shift();
    console.log(`[modlab] ${s}`);
  };
  let glue: HookGlue | null = null;
  let resolveReady!: () => void;
  const readyP = new Promise<void>((r) => (resolveReady = r));
  const need = () => {
    if (!glue) throw new Error("modlab: a hook fired before the game registered itself");
    return glue;
  };

  const m: Modlab = {
    game: existing.game ?? {},
    ready: false,
    runtime: null,
    events: [],
    whenReady: () => readyP,
    gameReady() {
      if (m.ready) return;
      const game = m.game;
      const fn = (name: string): GameFn => {
        const f = game[name];
        if (typeof f !== "function") throw new Error(`game function ${name} is not installed`);
        return f;
      };
      const methods: BridgeSpec["methods"] = {};
      for (const [key, name] of Object.entries(config.bridge.methods)) methods[key] = (self, args) => fn(name)(self, ...args);
      const fields: NonNullable<BridgeSpec["fields"]> = {};
      for (const [key, f] of Object.entries(config.bridge.fields)) fields[key] = { get: (self) => fn(f.get)(self), set: f.set ? (self, v) => void fn(f.set!)(self, v) : undefined };
      const originals: Originals = {};
      for (const h of config.table.hooks) if (h.at === "INVOKE" || h.at === "METHOD") originals[h.id] = (handle, args) => fn(`o${h.id}`)(handle, ...args);
      const refs = new HandleRefs();
      const runtime = new ModRuntime({
        table: config.table,
        bridge: handleBridge({ methods, fields }, refs),
        minecraftVersion: config.minecraftVersion ?? "26.2",
        providedMods: new Map(Object.entries({ ...DEFAULT_PROVIDED, ...config.provided })),
        onHooksChanged: (active) => {
          const set = fn("setHook");
          for (const h of config.table.hooks) set(h.id, active.has(h.id) ? 1 : 0);
          log(`active hooks: ${[...active].join(",") || "none"}`);
        },
        onEvent: (e) => (e.type === "log" ? console.log(`[mod ${e.mod}] ${e.detail}`) : log(`${e.mod}: ${e.type} ${e.detail}`)),
      });
      glue = hookGlue(runtime, config.table, refs, originals);
      m.runtime = runtime;
      m.ready = true;
      const missing = Object.values(config.bridge.methods).filter((n) => typeof game[n] !== "function");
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
      ui?.refresh();
    },
    async loadJar(bytes, name) {
      if (!m.ready) log(`${name}: waiting for the game to start`);
      await readyP;
      const info = await m.runtime!.addJar(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes), name);
      log(`${name}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason})` : ""} hooks=[${info.hooks.join(",")}]`);
      ui?.refresh();
      return info;
    },
    list: () => m.runtime?.list() ?? [],
    setEnabled(id, on) {
      const r = m.runtime?.setEnabled(id, on) ?? false;
      ui?.refresh();
      return r;
    },
    fireVoid: (id, self, ...a) => need().fireVoid(id, self, ...a),
    fireValue: (id, self, v, ...a) => need().fireValue(id, self, v, ...a),
    fireCall: (id, self, recv, a, e) => need().fireCall(id, self, recv, a, e),
    fireConst: (id, self, v, e) => need().fireConst(id, self, v, e),
    fireArg: (id, self, v, e) => need().fireArg(id, self, v, e),
    fireMethod: (id, self, a) => need().fireMethod(id, self, a),
    takeCancel: () => need().takeCancel(),
    cancelValue: () => need().cancelValue(),
  };
  g.modlab = m;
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
  const add = (files: FileList | null) => {
    for (const f of Array.from(files ?? [])) if (f.name.endsWith(".jar")) void f.arrayBuffer().then((b) => m.loadJar(b, f.name)).catch((e) => console.error("[modlab]", e));
  };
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
    status.textContent = m.ready ? "Drop .jar files on the page. They stay on this device." : "Waiting for the game to start…";
    list.replaceChildren(
      ...mods.map((x) => {
        const row = document.createElement("div");
        row.style.cssText = "border-top:1px solid #333;padding:3px 0;";
        row.textContent = `${x.name} (${x.id}): ${x.verdict}, ${x.status}${x.reason ? ` — ${x.reason}` : ""}`;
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
