import { test } from "node:test";
import assert from "node:assert/strict";
import { WasmModule } from "../spikes/wasm-weave/weave.ts";
import { namesJson, stripNames } from "../spikes/wasm-weave/names.ts";

// A tiny module: one function "() -> ()" named "game.A::f", plus a name section.
function moduleWithNames(): Uint8Array {
  const name = new TextEncoder().encode("game.A::f");
  const sub = [0x01, ...[1 + 1 + 1 + name.length].map((n) => n), 1, 0, name.length, ...name]; // func names: 1 entry, index 0
  const nameSec = [4, ..."name"].map((c) => (typeof c === "string" ? c.charCodeAt(0) : c));
  const custom = [...nameSec, ...sub];
  return Uint8Array.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 4, 1, 0x60, 0, 0, 3, 2, 1, 0, 10, 4, 1, 2, 0, 0x0b, 0, custom.length, ...custom]);
}

test("weaving names: the name section moves into a map and the module stays valid without it", async () => {
  const bytes = moduleWithNames();
  const m = new WasmModule(bytes);
  assert.equal(m.names.get(0), "game.A::f");
  assert.deepEqual(JSON.parse(namesJson(m)), { "0": "game.A::f" });
  const lean = stripNames(m);
  assert.ok(lean.length < bytes.length);
  const back = new WasmModule(lean);
  assert.equal(back.names.size, 0, "no name section left");
  assert.equal(back.bodies.length, 1);
  await WebAssembly.compile(lean as Uint8Array<ArrayBuffer>);
});
