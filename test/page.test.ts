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
      const m = g.modlab as { game: Record<string, unknown>; gameReady(): void };
      Object.assign(m.game, fns);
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
