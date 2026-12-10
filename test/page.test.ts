import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { installModlab, type BridgeNames } from "../src/web/page.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { JsToyGame } from "../spikes/wasm-hooks/game.ts";

const table = JSON.parse(readFileSync(new URL("../spikes/wasm-hooks/hooktable.json", import.meta.url), "utf8")) as HookTable;
const jar = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/jars/${n}.jar`, import.meta.url)));

/** Plays the part of a hook-generated client: registers named functions in modlab.game, then calls gameReady(). */
function fakeClient(game: JsToyGame, g: Record<string, unknown>) {
  const names: BridgeNames = { methods: {}, fields: {} };
  const fns: Record<string, (...a: unknown[]) => unknown> = {};
  let n = 0;
  for (const [key, f] of Object.entries(game.bridgeSpec.methods)) {
    names.methods[key] = `b${n}`;
    fns[`b${n++}`] = (self, ...args) => f(self as number, args);
  }
  for (const [key, f] of Object.entries(game.bridgeSpec.fields ?? {})) {
    names.fields[key] = { get: `g${n}`, set: `s${n}` };
    fns[`g${n}`] = (self) => f.get!(self as number);
    fns[`s${n++}`] = (self, v) => f.set!(self as number, v);
  }
  for (const [id, f] of Object.entries(game.originals)) fns[`o${id}`] = (h, ...args) => f(h as number, args);
  fns.setHook = (id, on) => game.setHook(id as number, on !== 0);
  return {
    names,
    start() {
      // As the generated Install: modlab and modlab.game made if missing.
      const m = (g.modlab ??= {}) as { game?: Record<string, unknown>; gameReady(): void };
      Object.assign((m.game ??= {}), fns);
      m.gameReady();
    },
  };
}

test("page runtime: jars wait for the game, then run through installed game functions", async () => {
  const g: Record<string, unknown> = {};
  const game = new JsToyGame();
  const client = fakeClient(game, g);
  const m = installModlab({ table, bridge: client.names, ui: false }, g);
  game.attach(m);
  assert.equal(m.ready, false);

  const pending = m.loadJar(jar("good"), "good.jar"); // dropped in before the game started
  client.start();
  const info = await pending;
  assert.equal(info.verdict, "WORKS");
  assert.equal(info.status, "active");
  assert.deepEqual(info.hooks, [0, 1, 2]);

  for (let i = 0; i < 100; i++) game.frame(i * 0.25);
  assert.equal(game.drainDraws().at(-1), "frames 100@2,2#ffffff");
  assert.ok(m.events.some((e) => e.startsWith("game ready")));

  // A hostile jar is struck out without breaking the game.
  const evil = await m.loadJar(jar("throwing"), "throwing.jar");
  for (let i = 0; i < 10; i++) game.frame(0);
  assert.equal(m.list().find((x) => x.id === evil.id)?.status, "disabled");
  assert.equal(game.drainDraws().filter((d) => d.startsWith("hud@")).length, 10);
});

test("page runtime: a game that registered before the page script is picked up at install", async () => {
  const g: Record<string, unknown> = { modlab: { game: {} } };
  const game = new JsToyGame();
  const client = fakeClient(game, g);
  Object.assign((g.modlab as { game: object }).game, { setHook: (id: number, on: number) => game.setHook(id, on !== 0) });
  // Register the rest too, as the generated Install class would have.
  const m0 = g.modlab as { game: Record<string, unknown>; gameReady?: () => void };
  m0.gameReady = () => {};
  client.start();
  const m = installModlab({ table, bridge: client.names, ui: false }, g);
  assert.equal(m.ready, true);
  game.attach(m);
  const info = await m.loadJar(jar("good"), "good.jar");
  assert.equal(info.status, "active");
});

test("mod library: import, rows for the in-game screens, toggle, persist across reloads, remove", async () => {
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);
  const rowsOf = (m: ReturnType<typeof installModlab>) => Array.from({ length: m.ui.count() }, (_, i) => Object.fromEntries(["key", "id", "name", "version", "verdict", "status", "enabled", "builtin", "authors"].map((f) => [f, m.ui.get(i, f)])));

  // Session 1: import goodmod.
  const g: Record<string, unknown> = {};
  const game = new JsToyGame();
  const client = fakeClient(game, g);
  const m = installModlab({ table, bridge: client.names, ui: false, library }, g);
  game.attach(m);
  client.start();
  assert.deepEqual(rowsOf(m).map((r) => r.id), ["minecraft", "eaglercraft", "livemods"]);
  await m.importFiles([{ name: "good.jar", bytes: jar("good") }]);
  let row = rowsOf(m).find((r) => r.id === "goodmod")!;
  assert.equal(row.status, "active");
  assert.equal(row.verdict, "WORKS");
  assert.equal(row.enabled, "true");
  for (let i = 0; i < 5; i++) game.frame(0);
  assert.match(game.drainDraws().at(-1)!, /^frames 5@/);

  // Off: hooks stop; on again: hooks run.
  const rev = m.ui.revision();
  m.ui.setEnabled(row.key, false);
  assert.ok(m.ui.revision() > rev);
  row = rowsOf(m).find((r) => r.id === "goodmod")!;
  assert.equal(row.status, "off");
  game.frame(0);
  assert.ok(!game.drainDraws().some((d) => d.startsWith("frames")));
  m.ui.setEnabled(row.key, true);
  await new Promise((r) => setTimeout(r, 10));
  game.frame(0);
  assert.ok(game.drainDraws().some((d) => d.startsWith("frames")));

  // Session 2 (a reload): the saved, enabled jar loads by itself once the game is ready.
  const g2: Record<string, unknown> = {};
  const game2 = new JsToyGame();
  const client2 = fakeClient(game2, g2);
  const m2 = installModlab({ table, bridge: client2.names, ui: false, library }, g2);
  game2.attach(m2);
  client2.start();
  for (let i = 0; i < 50 && !rowsOf(m2).some((r) => r.id === "goodmod" && r.status === "active"); i++) await new Promise((r) => setTimeout(r, 10));
  const row2 = rowsOf(m2).find((r) => r.id === "goodmod")!;
  assert.equal(row2.status, "active");
  assert.equal(row2.name, "Good Mod");

  // Remove: gone from the list and from the library.
  m2.ui.remove(row2.key);
  assert.ok(!rowsOf(m2).some((r) => r.id === "goodmod"));
  await new Promise((r) => setTimeout(r, 10));
  assert.equal((await library.list()).length, 0);
});

test("mod assets: indexed from saved jars before the game starts; reload requested when they change", async () => {
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);
  await library.add(jar("assets"), "assets.jar");
  const g: Record<string, unknown> = {};
  const game = new JsToyGame();
  const client = fakeClient(game, g);
  const m = installModlab({ table, bridge: client.names, ui: false, library }, g);
  for (let i = 0; i < 50 && m.ui.resCount() === 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.deepEqual(Array.from({ length: m.ui.resCount() }, (_, i) => m.ui.resPath(i)), ["assets/assetmod/lang/en_us.json", "assets/assetmod/textures/gui/icon.png"]);
  assert.equal(Buffer.from(m.ui.resBase64("assets/assetmod/lang/en_us.json"), "base64").toString().trim(), '{ "assetmod.hello": "Hello from a live mod" }');
  assert.ok(m.ui.resHas("assets/assetmod/textures/gui/icon.png") && !m.ui.resHas("assets/assetmod/nope.png"));
  let reloads = 0;
  m.ui.reloadResources = () => void reloads++;
  game.attach(m);
  client.start();
  await m.importFiles([{ name: "good.jar", bytes: jar("good") }]);
  assert.equal(reloads, 0, "a mod without assets doesn't reload resources");
  const key = Array.from({ length: m.ui.count() }, (_, i) => [m.ui.get(i, "fileName"), m.ui.get(i, "key")]).find(([f]) => f === "assets.jar")![1];
  m.ui.setEnabled(key, false);
  for (let i = 0; i < 50 && m.ui.resCount() !== 0; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(m.ui.resCount(), 0);
  assert.equal(reloads, 1);
});

test("mod storage: config files mods write are saved on the device and there on the next visit", async () => {
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);
  await library.add(jar("deplib"), "deplib.jar");
  await library.add(jar("loader"), "loader.jar");
  for (const visit of [1, 2]) {
    const g: Record<string, unknown> = {};
    const game = new JsToyGame();
    const client = fakeClient(game, g);
    const m = installModlab({ table, bridge: client.names, ui: false, library }, g);
    game.attach(m);
    client.start();
    const modLog = () => m.runtime?.list().find((x) => x.id === "loadermod")?.log ?? [];
    for (let i = 0; i < 200 && !modLog().some((e) => e.includes("starts=")); i++) await new Promise((r) => setTimeout(r, 5));
    assert.ok(modLog().includes(`[loader] config /config/loadermod.json starts=${visit}`), [...m.events, ...modLog()].join("\n"));
  }
  const files = await library.files();
  assert.equal(new TextDecoder().decode(files.get("/config/loadermod.json")), '{"starts": 2}');
});

test("mod assets: if the game's first resource load missed them, the game reloads once when its menu registers", async () => {
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);
  await library.add(jar("assets"), "assets.jar");
  const g: Record<string, unknown> = {};
  const m = installModlab({ table, bridge: fakeClient(new JsToyGame(), g).names, ui: false, library }, g);
  for (let i = 0; i < 50 && !m.events.some((e) => e.startsWith("assets:")); i++) await new Promise((r) => setTimeout(r, 5));
  let reloads = 0;
  m.ui.reloadResources = () => void reloads++; // no resource load has asked for the assets yet
  assert.equal(reloads, 1);
  m.ui.reloadResources = () => void reloads++; // registering again (title screen re-init) doesn't
  assert.equal(reloads, 1);
});

test("page: the woven call sites' originals (lmw_o<id> exports) are taken from the client's module as the loader instantiates it", async () => {
  class FakeInstance {
    exports: Record<string, unknown>;
    constructor(_m: unknown, imports: { tag?: string }) {
      this.exports = { [`lmw_o${imports?.tag ?? "1"}`]: () => 1, lmw_notAFunction: 3, other: () => 2 };
    }
  }
  const W = {
    Instance: FakeInstance,
    instantiate: async (_b: unknown, imports: { tag?: string }) => ({ module: {}, instance: new FakeInstance(null, imports) }),
    instantiateStreaming: async (_r: unknown, imports: { tag?: string }) => ({ module: {}, instance: new FakeInstance(null, imports) }),
  };
  const g: Record<string, unknown> = { WebAssembly: W };
  const m = installModlab({ table, bridge: { methods: {}, fields: {} } as unknown as BridgeNames, ui: false }, g);
  const r = (await (W.instantiate as (b: unknown, i: object) => Promise<{ instance: unknown }>)(new Uint8Array(), { tag: "100001" })) as { instance: unknown };
  assert.ok(r.instance instanceof W.Instance, "the loader still gets its instance");
  await (W.instantiateStreaming as (b: unknown, i: object) => Promise<unknown>)(null, { tag: "100002" });
  const i = new (W.Instance as unknown as new (m: unknown, i: object) => FakeInstance)(null, { tag: "100003" });
  assert.ok(i instanceof FakeInstance);
  assert.deepEqual(m.wovenOriginals().sort(), ["lmw_o100001", "lmw_o100002", "lmw_o100003"]);
});

test("page: the game's calls into the page never throw back into the Wasm (a failing hook answers what changes nothing)", () => {
  const g: Record<string, unknown> = {};
  const m = installModlab({ table, bridge: { methods: {}, fields: {} } as unknown as BridgeNames, ui: false }, g) as unknown as Record<string, (...a: unknown[]) => unknown>;
  // No game registered yet: every hook would have thrown "a hook fired before the game registered itself".
  assert.equal(m.fireVoid(3, 1), 0);
  assert.equal(m.fireValue(3, 1, 42), 42);
  assert.equal(m.fireArg(3, 1, 7, []), 7);
  assert.equal(m.fireCall(3, 1, 1, [], []), 0);
  assert.equal(m.fireCallPost(3, 1, 9, []), 9);
  assert.equal(m.takeCancel(), 0);
  // A woven value hook keeps its value.
  m.fireVoid(99998, 0, 55);
  assert.equal(m.fireVoid(100001, 1), 55);
  assert.ok((m.events as unknown as string[]).some((e) => /fireValue hook 3 failed/.test(e)), "the failure is logged");
});

test("server worker (TASKS-90 D2): the bootstrap stub loads the runtime on the server module's first gameReady, the saved mods load there, and the page hears of them", async () => {
  const vm = await import("node:vm");
  const { workerStub } = await import("../tools/worker-stub.mjs");
  const { ModLibrary } = await import("../src/web/library.ts");
  const library = new ModLibrary(false);

  // The page (client realm) with goodmod imported: saved, enabled.
  const pg: Record<string, unknown> = {};
  const pgame = new JsToyGame();
  const pclient = fakeClient(pgame, pg);
  const page = installModlab({ table, bridge: pclient.names, ui: false, library }, pg);
  pgame.attach(page);
  pclient.start();
  await page.importFiles([{ name: "good.jar", bytes: jar("good") }]);
  assert.equal(page.serverModCount(), 0);

  // The worker realm: the stub first (as web-inject puts it at the top of worker-bootstrap.js).
  const sgame = new JsToyGame();
  let loaded: string[] = [];
  const w: Record<string, unknown> = { console, Promise, Reflect, Proxy, Object, Array, JSON, Math, Map, Set, Error, Uint8Array, setTimeout, queueMicrotask };
  w.self = w;
  w.globalThis = w;
  class Instance {
    exports = { lmw_b0: () => 1, other: () => 2 };
  }
  w.WebAssembly = { Instance, instantiate: async () => ({ instance: new (w.WebAssembly as { Instance: new () => object }).Instance() }) };
  vm.createContext(w);
  vm.runInContext(workerStub(), w);
  // The kit's bootstrap instantiates the server module: its woven exports are taken by the stub.
  await (w.WebAssembly as { instantiate(): Promise<unknown> }).instantiate();
  assert.equal(typeof (w.__lmWovenExports as Record<string, unknown>).lmw_b0, "function");
  assert.equal((w.__lmWovenExports as Record<string, unknown>).other, undefined);
  // importScripts: the config, then the bundle (worker-entry.ts: installModlab with side "server").
  w.importScripts = (...files: string[]) => {
    loaded = files;
    w.modlabConfig = { table, bridge: sclient.names, side: "server" };
    installModlab({ ...(w.modlabConfig as object as Parameters<typeof installModlab>[0]), side: "server", ui: false, library }, w);
  };
  const sclient = fakeClient(sgame, w);
  // The server module's generated Install: functions, then gameReady (the stub's).
  sclient.start();
  assert.deepEqual(loaded, ["modlab-config-server.js", "modlab-worker.js"]);
  const server = w.modlab as ReturnType<typeof installModlab>;
  assert.equal(server.ready, true, "the runtime found the game's functions already registered");
  sgame.attach(server);
  // The saved, enabled mods load in the worker, and the page hears of them.
  for (let i = 0; i < 100 && page.serverModCount() === 0; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(server.list().find((x) => x.id === "goodmod")?.status, "active");
  assert.equal(page.serverModCount(), 1);
  assert.deepEqual(page.list().find((x) => x.id === "goodmod")?.partsOff ?? [], []);
});
