import { test } from "node:test";
import assert from "node:assert/strict";
import { I, WasmModule, addCopy, addFunc, applyEdits, newEdits, u } from "../spikes/wasm-weave/weave.ts";

/** A module: import env.note(i32), and run(i32) that returns early when its argument is 0. */
function module(): Uint8Array {
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  const types = sec(1, [2, 0x60, 1, 0x7f, 0, 0x60, 1, 0x7f, 0]); // (i32)->() twice
  const imports = sec(2, [1, ...str("env"), ...str("note"), 0x00, 0]);
  const funcs = sec(3, [1, 1]);
  const exports = sec(7, [1, ...str("run"), 0x00, 1]);
  // run(x): if (x == 0) { note(1); return } ; note(2) ; end
  const body = [0, ...I.localGet(0), 0x45, 0x04, 0x40, ...I.i32(1), ...I.call(0), 0x0f, 0x0b, ...I.i32(2), ...I.call(0), 0x0b];
  const code = sec(10, [1, ...u(body.length), ...body]);
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...imports, ...funcs, ...exports, ...code]);
}

async function run(bytes: Uint8Array, x: number): Promise<number[]> {
  const seen: number[] = [];
  const { instance } = await WebAssembly.instantiate(bytes as Uint8Array<ArrayBuffer>, { env: { note: (v: number) => void seen.push(v) } });
  (instance.exports.run as (x: number) => void)(x);
  return seen;
}

test("weave: code before each return and at the end of a void function (RETURN/TAIL hooks), and a prologue", async () => {
  const m = new WasmModule(module());
  assert.deepEqual(await run(m.bytes, 0), [1]);
  assert.deepEqual(await run(m.bytes, 5), [2]);
  const e = newEdits();
  e.prologue.set(1, [...I.i32(10), ...I.call(0)]);
  e.exits = new Map([[1, { returns: [...I.i32(20), ...I.call(0)], tail: [...I.i32(30), ...I.call(0)] }]]);
  const woven = applyEdits(m, e);
  new WebAssembly.Module(woven as Uint8Array<ArrayBuffer>);
  // Early return: the prologue, the note, then the RETURN code (not TAIL: not the last instruction).
  assert.deepEqual(await run(woven, 0), [10, 1, 20]);
  // Falling off the end: the prologue, the note, then RETURN and TAIL code.
  assert.deepEqual(await run(woven, 5), [10, 2, 20, 30]);
});

test("weave: a value-returning function wrapped (copy of its body + a post function), early returns included", async () => {
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  const types = sec(1, [1, 0x60, 1, 0x7f, 1, 0x7f]); // (i32)->i32
  const funcs = sec(3, [1, 0]);
  const exports = sec(7, [1, ...str("val"), 0x00, 0]);
  // val(x): one local; if (x == 0) return 7; t = x * 2; return t
  const body = [1, 1, 0x7f, ...I.localGet(0), 0x45, 0x04, 0x40, ...I.i32(7), 0x0f, 0x0b, ...I.localGet(0), ...I.i32(2), 0x6c, ...I.localSet(1), ...I.localGet(1), 0x0b];
  const code = sec(10, [1, ...u(body.length), ...body]);
  const m = new WasmModule(Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...funcs, ...exports, ...code]));
  const e = newEdits();
  const copy = addCopy(m, e, 0);
  // post(v, x) = v + 100 * x
  const post = addFunc(m, e, { params: [[0x7f], [0x7f]], results: [[0x7f]] }, [0], [...I.localGet(0), ...I.localGet(1), ...I.i32(100), 0x6c, 0x6a, 0x0b]);
  e.prologue.set(0, [...I.localGet(0), ...I.call(copy), ...I.localGet(0), ...I.call(post), ...I.ret]);
  const woven = applyEdits(m, e);
  const { instance } = await WebAssembly.instantiate(woven as Uint8Array<ArrayBuffer>, {});
  const val = instance.exports.val as (x: number) => number;
  assert.equal(val(0), 7, "early return, then post with x = 0");
  assert.equal(val(3), 306);
});
