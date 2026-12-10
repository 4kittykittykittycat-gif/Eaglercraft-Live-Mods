import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { I, u } from "../spikes/wasm-weave/weave.ts";

const javac = (() => {
  try {
    execFileSync("javac", ["-version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/**
 * A linked-client stand-in: W/H wrappers over imports (the page), t.Foo::calc(int) = x * 2,
 * t.Foo::inner(int) = x * 10 and t.Foo::outer(int) = inner(x) + 1.
 */
function module(fiber = false): Uint8Array {
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  // With fiber: TeaVM's Fiber::current / isResuming / isSuspending (18-20; the state in the exported
  // global "fstate": 0 running, 1 suspending, 2 resuming), and calc can suspend (it calls current()).
  const types = sec(1, [fiber ? 8 : 7, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x6e, 1, 0x7f, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x6e, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 2, 0x6e, 0x7f, 0, ...(fiber ? [0x60, 0, 1, 0x6e] : [])]);
  const names = ["fire", "fireI", "of", "cancel", "obj", "on", "take"];
  const importTypes = [0, 1, 2, 3, 4, 5, 3];
  const imports = sec(2, [names.length, ...names.flatMap((n, i) => [...str("env"), ...str(n), 0x00, importTypes[i]])]);
  const funcs = sec(3, fiber ? [14, 0, 1, 2, 3, 4, 5, 3, 5, 5, 5, 6, 7, 2, 2] : [11, 0, 1, 2, 3, 4, 5, 3, 5, 5, 5, 6]);
  const globals = sec(6, [fiber ? 2 : 1, 0x7f, 0x00, ...I.i32(42), 0x0b, ...(fiber ? [0x7f, 0x01, ...I.i32(0), 0x0b] : [])]); // t.Foo.count = 42
  const exports = sec(7, [fiber ? 4 : 3, ...str("calc"), 0x00, 14, ...str("outer"), 0x00, 16, ...str("init"), 0x00, 17, ...(fiber ? [...str("fstate"), 0x03, 1] : [])]);
  const bodies = [
    [0, ...I.localGet(0), ...I.localGet(1), ...I.call(0), 0x0b],
    [0, ...I.localGet(0), ...I.localGet(1), ...I.localGet(2), ...I.call(1), 0x0b],
    [0, ...I.localGet(0), ...I.call(2), 0x0b],
    [0, ...I.call(3), 0x0b],
    [0, ...I.localGet(0), ...I.call(4), 0x0b],
    [0, ...I.localGet(0), ...I.call(5), 0x0b],
    [0, ...I.call(6), 0x0b],
    [0, ...(fiber ? [...I.call(18), 0x1a] : []), ...I.localGet(0), ...I.i32(2), 0x6c, 0x0b],
    [0, ...I.localGet(0), ...I.i32(10), 0x6c, 0x0b],
    [0, ...I.localGet(0), ...I.call(15), ...I.i32(1), 0x6a, 0x0b],
    [0, ...I.localGet(1), ...I.call(15), 0x1a, 0x0b], // new Foo(x): inner(x), dropped
    ...(fiber
      ? [
          [0, ...I.i32(1), 0xfb, 0x1c, 0x0b], // current(): a non-null ref (ref.i31)
          [0, 0x23, 1, ...I.i32(2), 0x46, 0x0b], // isResuming: fstate == 2
          [0, 0x23, 1, ...I.i32(1), 0x46, 0x0b], // isSuspending: fstate == 1
        ]
      : []),
  ];
  const code = sec(10, [bodies.length, ...bodies.flatMap((b) => [...u(b.length), ...b])]);
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...imports, ...funcs, ...globals, ...exports, ...code]);
}

const FIBER_NAMES = { 18: "org.teavm.runtime.Fiber::current", 19: "org.teavm.runtime.Fiber::isResuming", 20: "org.teavm.runtime.Fiber::isSuspending" };
const NAMES = { 7: "modlab.gen.W::fire", 8: "modlab.gen.W::fireI", 9: "modlab.gen.H::of", 10: "modlab.gen.W::cancelInt", 11: "modlab.gen.W::obj", 12: "modlab.gen.W::on", 13: "modlab.gen.W::takeCancel", 14: "t.Foo::calc", 15: "t.Foo::inner", 16: "t.Foo::outer", 17: "t.Foo::<init>" };
const FOO = "package t; public class Foo { public static int count = 42; public static int calc(int x) { return x * 2; } public static int inner(int x) { return x * 10; } public static int outer(int x) { return inner(x) + 1; } public Foo(int x) { inner(x); } }";

function weave(reqs: object[], classes?: Record<string, string[]>, fiber = false): { dir: string; report: Record<string, unknown>; table: { hooks: { id: number; at: string; cancellable?: boolean }[] } } {
  const dir = mkdtempSync(join(tmpdir(), "weave-values-"));
  mkdirSync(join(dir, "src/t"), { recursive: true });
  writeFileSync(join(dir, "src/t/Foo.java"), FOO);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "official"), join(dir, "src/t/Foo.java")], { stdio: "ignore" });
  writeFileSync(join(dir, "classes.wasm"), module(fiber));
  writeFileSync(join(dir, "names.json"), JSON.stringify(fiber ? { ...NAMES, ...FIBER_NAMES } : NAMES));
  writeFileSync(join(dir, "names.globals.json"), JSON.stringify({ 0: "t.Foo#count" })); // TeaVM names globals "Owner#field"
  writeFileSync(join(dir, "table.json"), JSON.stringify({ hooks: [] }));
  writeFileSync(join(dir, "req.json"), JSON.stringify({ hooks: reqs, ...(classes ? { classes } : {}) }));
  writeFileSync(join(dir, "bridge.json"), JSON.stringify({ methods: { "t/Foo.inner(I)I": "b0" }, fields: {} }));
  execFileSync("npx", ["tsx", join(process.cwd(), "tools/real/weave-hooks.ts"), join(dir, "classes.wasm"), join(dir, "names.json"), join(dir, "table.json"), join(dir, "req.json"), join(dir, "official"), join(dir, "report.json")], { stdio: "pipe" });
  return { dir, report: JSON.parse(readFileSync(join(dir, "report.json"), "utf8")), table: JSON.parse(readFileSync(join(dir, "table.json"), "utf8")) };
}

test("weave-hooks: a value method gets a cancellable HEAD (its cancel value) and a RETURN hook that changes the value", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "calc(I)I", at: "HEAD", cancellable: true }, { owner: "t/Foo", method: "calc(I)I", at: "RETURN", modifyReturn: true }]);
  assert.equal(report.woven, 2, JSON.stringify(report));
  assert.equal(report.wrapped, 1);
  assert.equal(report.guarded, true);
  const head = table.hooks.find((h) => h.at === "HEAD")!;
  const ret = table.hooks.find((h) => h.at === "RETURN")!;
  assert.equal(head.cancellable, true);

  // The page: arguments and the value stack up; fire answers.
  let stack: number[] = [];
  let value: number | null = null;
  const on = new Set<number>([head.id, ret.id]);
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99998 ? (value = x) : stack.push(x), 0),
    fire: (id: number) => {
      const args = stack;
      stack = [];
      if (id === head.id) return args[0] === 5 ? 1 : 0; // cancel calc(5)
      const v = value!;
      value = null;
      return v + 1000 + args[0]; // the new value
    },
    of: () => 0,
    cancel: () => 42,
    obj: () => null,
    on: (id: number) => (on.has(id) ? 1 : 0),
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  const calc = instance.exports.calc as (x: number) => number;
  assert.equal(calc(3), 6 + 1000 + 3, "RETURN hook: the original value, changed");
  assert.equal(calc(5), 42, "HEAD cancelled: the cancel value, no RETURN hook");
  on.clear();
  assert.equal(calc(3), 6, "hooks off: the game's own value, the page never asked");
  assert.equal(stack.length, 0);
});

test("weave-hooks: a call site (the method's one call to its target) goes through the page, with the original as an export", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "outer", at: "INVOKE", target: "Lt/Foo;inner(I)I", ordinal: 0, cancellable: true }]);
  assert.equal(report.woven, 1, JSON.stringify(report));
  const site = table.hooks.find((h) => h.at === "INVOKE")!;
  let stack: number[] = [];
  let mark = -1;
  let cancel = 0;
  let exportsOf: Record<string, (...a: number[]) => number> = {};
  const on = new Set<number>([site.id]);
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99988 || argId === 99989 ? (mark = stack.length) : stack.push(x), 0),
    fire: (id: number) => {
      assert.equal(id, site.id);
      const enclosing = stack.slice(0, mark);
      const callArgs = stack.slice(mark);
      stack = [];
      if (enclosing[0] === 7) return (cancel = 1), 0; // cancel outer(7)
      return exportsOf[`lmw_o${id}`](0, callArgs[0]) * 2; // @WrapOperation: the original, doubled
    },
    of: () => 0,
    cancel: () => 42,
    obj: () => null,
    on: (id: number) => (on.has(id) ? 1 : 0),
    take: () => {
      const c = cancel;
      cancel = 0;
      return c;
    },
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  exportsOf = instance.exports as never;
  const outer = instance.exports.outer as (x: number) => number;
  assert.equal(outer(3), 3 * 10 * 2 + 1, "the page's value for the call");
  assert.equal(outer(7), 42, "cancelled at the call: the method returns the cancel value");
  on.clear();
  assert.equal(outer(3), 31, "off: the game's own call");
});

test("weave-hooks: a whole method (@WrapMethod) goes to the page while on, with a copy of its body as the original", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "calc(I)I", at: "METHOD" }]);
  assert.equal(report.woven, 1, JSON.stringify(report));
  const h = table.hooks.find((x) => x.at === "METHOD")!;
  let stack: number[] = [];
  let method = false;
  let ex: Record<string, (...a: number[]) => number> = {};
  const on = new Set<number>([h.id]);
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99987 ? (method = true) : stack.push(x), 0),
    fire: (id: number) => {
      assert.ok(method);
      method = false;
      const args = stack;
      stack = [];
      return ex[`lmw_o${id}`](0, args[0] + 1) + 5; // wraps: the original with x + 1, plus 5
    },
    of: () => 0,
    cancel: () => 0,
    obj: () => null,
    on: (id: number) => (on.has(id) ? 1 : 0),
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  ex = instance.exports as never;
  const calc = instance.exports.calc as (x: number) => number;
  assert.equal(calc(3), (3 + 1) * 2 + 5);
  on.clear();
  assert.equal(calc(3), 6);
});

test("weave-hooks: a static game method the mods use and the build left out is exported and added to the bridge", { skip: !javac && "no javac" }, async () => {
  const { dir, report } = weave([], { "t/Foo": ["calc(I)I", "inner(I)I", "nothing(I)I", "x:I", "count:I"] });
  assert.equal(report.bridgeMembers, 1, JSON.stringify(report));
  assert.equal(report.staticFields, 1, "the static field's getter");
  const bridge = JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8")) as { methods: Record<string, string> };
  assert.equal(bridge.methods["t/Foo.inner(I)I"], "b0", "built members stay");
  const name = bridge.methods["t/Foo.calc(I)I"];
  assert.equal(name, "lmw_b0");
  const env = { fire: () => 0, fireI: () => 0, of: () => 0, cancel: () => 0, obj: () => null, on: () => 0, take: () => 0 };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  assert.equal((instance.exports[name] as (self: number, x: number) => number)(0, 4), 8);
  const getter = (bridge as unknown as { fields: Record<string, { get: string }> }).fields["t/Foo.count:I"].get;
  assert.equal((instance.exports[getter] as (self: number) => number)(0), 42);
});

test("weave-hooks: a parameter at entry (@ModifyVariable at HEAD) is replaced by the page's answer", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "calc", at: "ARG", argType: "I" }]);
  assert.equal(report.woven, 1, JSON.stringify(report));
  const h = table.hooks.find((x) => x.at === "ARG") as { id: number; param?: number };
  assert.equal(h.param, 0);
  let argHook = false;
  let value: number | null = null;
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99986 ? (argHook = true) : argId === 99998 ? (value = x) : 0, 0),
    fire: () => {
      assert.ok(argHook && value !== null);
      argHook = false;
      return value! + 100;
    },
    of: () => 0,
    cancel: () => 0,
    obj: () => null,
    on: () => 1,
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  assert.equal((instance.exports.calc as (x: number) => number)(3), (3 + 100) * 2);
});

test("weave-hooks: a call inside a constructor body is woven (ScalableLux's ClientChunkCache.<init> @Redirect)", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "<init>(I)V", at: "INVOKE", target: "Lt/Foo;inner(I)I", ordinal: 0, cancellable: true }]);
  assert.equal(report.woven, 1, JSON.stringify(report));
  const site = table.hooks.find((h) => h.at === "INVOKE")!;
  const seen: number[] = [];
  let stack: number[] = [];
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99988 || argId === 99989 ? 0 : stack.push(x), 0),
    fire: (id: number) => {
      assert.equal(id, site.id);
      seen.push(...stack);
      stack = [];
      return 0;
    },
    of: () => 9,
    cancel: () => 0,
    obj: () => null,
    on: () => 1,
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  (instance.exports.init as (self: unknown, x: number) => void)(null, 4);
  assert.deepEqual(seen, [4, 4], "the constructor's argument, then the call's");
});

test("weave-hooks: the end of every constructor (\"<init>*\" at TAIL) is woven, its HEAD is not", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([
    { owner: "t/Foo", method: "<init>*", at: "TAIL" },
    { owner: "t/Foo", method: "<init>(I)V", at: "HEAD", cancellable: true },
  ]);
  assert.equal(report.woven, 1, JSON.stringify(report));
  assert.equal(table.hooks[0].at, "TAIL");
  const fired: number[] = [];
  let stack: number[] = [];
  const env = {
    fireI: (_a: number, _s: number, x: number) => (stack.push(x), 0),
    fire: () => (fired.push(...stack), (stack = []), 0),
    of: () => 9,
    cancel: () => 0,
    obj: () => null,
    on: () => 1,
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  (instance.exports.init as (self: unknown, x: number) => void)(null, 5);
  assert.deepEqual(fired, [5], "after the constructor ran, with its argument");
});

test("weave-hooks: mixin method selectors (name, descriptor, wildcard, owner prefix)", async () => {
  const { selector } = await import("../tools/real/weave-hooks.ts");
  assert.deepEqual(selector("tick"), { name: "tick", wantDesc: null });
  assert.deepEqual(selector("render(II)V"), { name: "render", wantDesc: "(II)V" });
  assert.deepEqual(selector("<init>*"), { name: "<init>", wantDesc: null });
  assert.deepEqual(selector("Lnet/minecraft/client/model/geom/ModelPart;render(Lcom/mojang/blaze3d/vertex/PoseStack;)V"), { name: "render", wantDesc: "(Lcom/mojang/blaze3d/vertex/PoseStack;)V" });
});

test("weave-hooks: a method with both a call site and a value hook: the wrapped copy carries the redirected call", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([
    { owner: "t/Foo", method: "outer", at: "INVOKE", target: "Lt/Foo;inner(I)I", ordinal: 0, cancellable: true },
    { owner: "t/Foo", method: "outer(I)I", at: "RETURN", modifyReturn: true },
  ]);
  assert.equal(report.woven, 2, JSON.stringify(report));
  const call = table.hooks.find((h) => h.at === "INVOKE")!;
  let stack: number[] = [];
  let mark = -1;
  let value: number | null = null;
  let ex: Record<string, (...a: number[]) => number> = {};
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99988 || argId === 99989 ? (mark = stack.length) : argId === 99998 ? (value = x) : stack.push(x), 0),
    fire: (id: number) => {
      const args = stack;
      stack = [];
      if (id === call.id) return ex[`lmw_o${id}`](0, args[mark]) * 2;
      const v = value!;
      value = null;
      return v + 1000;
    },
    of: () => 0,
    cancel: () => 0,
    obj: () => null,
    on: () => 1,
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  ex = instance.exports as never;
  assert.equal((instance.exports.outer as (x: number) => number)(3), 3 * 10 * 2 + 1 + 1000);
});

test("weave-hooks: an instance field the build left out gets a getter and a setter on its struct (names from <names>.fields.json)", { skip: !javac && "no javac" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "weave-fields-"));
  mkdirSync(join(dir, "src/t"), { recursive: true });
  writeFileSync(join(dir, "src/t/Bar.java"), "package t; public class Bar { public int hp; }");
  execFileSync("javac", ["--release", "21", "-d", join(dir, "official"), join(dir, "src/t/Bar.java")], { stdio: "ignore" });
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  // Types: 0 struct { mut i32 }, 1 (i32,i32)->i32, 2 (i32,i32,i32)->i32, 3 (anyref)->i32, 4 ()->i32, 5 (i32)->anyref, 6 (i32)->i32, 7 ()->(ref null 0)
  const types = sec(1, [8, 0x5f, 1, 0x7f, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x6e, 1, 0x7f, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x6e, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x63, 0]);
  const names = ["fire", "fireI", "of", "cancel", "obj", "on", "take"];
  const importTypes = [1, 2, 3, 4, 5, 6, 4];
  const imports = sec(2, [names.length, ...names.flatMap((n, i) => [...str("env"), ...str(n), 0x00, importTypes[i]])]);
  const funcs = sec(3, [8, 1, 2, 3, 4, 5, 6, 4, 7]);
  const exports = sec(7, [1, ...str("mk"), 0x00, 14]);
  const bodies = [
    [0, ...I.localGet(0), ...I.localGet(1), ...I.call(0), 0x0b],
    [0, ...I.localGet(0), ...I.localGet(1), ...I.localGet(2), ...I.call(1), 0x0b],
    [0, ...I.localGet(0), ...I.call(2), 0x0b],
    [0, ...I.call(3), 0x0b],
    [0, ...I.localGet(0), ...I.call(4), 0x0b],
    [0, ...I.localGet(0), ...I.call(5), 0x0b],
    [0, ...I.call(6), 0x0b],
    [0, ...I.i32(7), 0xfb, 0x00, 0x00, 0x0b], // new Bar with hp = 7 (struct.new 0)
  ];
  const code = sec(10, [bodies.length, ...bodies.flatMap((b) => [...u(b.length), ...b])]);
  writeFileSync(join(dir, "classes.wasm"), Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...imports, ...funcs, ...exports, ...code]));
  writeFileSync(join(dir, "names.json"), JSON.stringify({ 7: "modlab.gen.W::fire", 8: "modlab.gen.W::fireI", 9: "modlab.gen.H::of", 10: "modlab.gen.W::cancelInt", 11: "modlab.gen.W::obj", 12: "modlab.gen.W::on", 13: "modlab.gen.W::takeCancel", 14: "t.Bar::mk" }));
  writeFileSync(join(dir, "names.fields.json"), JSON.stringify({ "t.Bar": { type: 0, fields: { 0: "hp" } } }));
  writeFileSync(join(dir, "table.json"), JSON.stringify({ hooks: [] }));
  writeFileSync(join(dir, "bridge.json"), JSON.stringify({ methods: {}, fields: {} }));
  writeFileSync(join(dir, "req.json"), JSON.stringify({ hooks: [], classes: { "t/Bar": ["hp:I"] } }));
  execFileSync("npx", ["tsx", join(process.cwd(), "tools/real/weave-hooks.ts"), join(dir, "classes.wasm"), join(dir, "names.json"), join(dir, "table.json"), join(dir, "req.json"), join(dir, "official"), join(dir, "report.json")], { stdio: "pipe" });
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  assert.equal(report.instanceFields, 1, JSON.stringify(report));
  const f = (JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8")) as { fields: Record<string, { get: string; set: string }> }).fields["t/Bar.hp:I"];
  const objs: unknown[] = [null];
  const env = { fire: () => 0, fireI: () => 0, of: () => 0, cancel: () => 0, obj: (h: number) => objs[h], on: () => 0, take: () => 0 };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  objs.push((instance.exports.mk as () => unknown)());
  const get = instance.exports[f.get] as (h: number) => number;
  assert.equal(get(1), 7);
  (instance.exports[f.set] as (h: number, v: number) => void)(1, 42);
  assert.equal(get(1), 42);
});

test("weave-hooks: a field typed eqref (TeaVM's loose type) reads through a checked cast when H::of takes the Java object type", { skip: !javac && "no javac" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "weave-eqref-"));
  mkdirSync(join(dir, "src/t"), { recursive: true });
  writeFileSync(join(dir, "src/t/Bar.java"), "package t; public class Bar { public Object o; }");
  execFileSync("javac", ["--release", "21", "-d", join(dir, "official"), join(dir, "src/t/Bar.java")], { stdio: "ignore" });
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  // Types: 0 struct {} (Object), 1 struct { mut eqref } (Bar), 2 (i32,i32)->i32, 3 (i32,i32,i32)->i32,
  // 4 (ref null 0)->i32 (H::of), 5 ()->i32, 6 (i32)->anyref, 7 (i32)->i32, 8 ()->(ref null 1), 9 (i32)->(ref null 1)
  const types = sec(1, [10, 0x5f, 0, 0x5f, 1, 0x6d, 1, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x63, 0, 1, 0x7f, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x6e, 0x60, 1, 0x7f, 1, 0x7f, 0x60, 0, 1, 0x63, 1, 0x60, 1, 0x7f, 1, 0x63, 1]);
  const names = ["fire", "fireI", "of", "cancel", "obj", "on", "take"];
  const importTypes = [2, 3, 4, 5, 6, 7, 5];
  const imports = sec(2, [names.length, ...names.flatMap((n, i) => [...str("env"), ...str(n), 0x00, importTypes[i]])]);
  const funcs = sec(3, [9, ...importTypes, 8, 9]);
  const exports = sec(7, [2, ...str("mk"), 0x00, 14, ...str("mkI"), 0x00, 15]);
  const bodies = [
    [0, ...I.localGet(0), ...I.localGet(1), ...I.call(0), 0x0b],
    [0, ...I.localGet(0), ...I.localGet(1), ...I.localGet(2), ...I.call(1), 0x0b],
    [0, ...I.localGet(0), ...I.call(2), 0x0b],
    [0, ...I.call(3), 0x0b],
    [0, ...I.localGet(0), ...I.call(4), 0x0b],
    [0, ...I.localGet(0), ...I.call(5), 0x0b],
    [0, ...I.call(6), 0x0b],
    [0, 0xfb, 0x00, 0x00, 0xfb, 0x00, 0x01, 0x0b], // new Bar holding a new Object
    [0, ...I.localGet(0), 0xfb, 0x1c, 0xfb, 0x00, 0x01, 0x0b], // new Bar holding an i31 (not a Java object)
  ];
  const code = sec(10, [bodies.length, ...bodies.flatMap((b) => [...u(b.length), ...b])]);
  writeFileSync(join(dir, "classes.wasm"), Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...imports, ...funcs, ...exports, ...code]));
  writeFileSync(join(dir, "names.json"), JSON.stringify({ 7: "modlab.gen.W::fire", 8: "modlab.gen.W::fireI", 9: "modlab.gen.H::of", 10: "modlab.gen.W::cancelInt", 11: "modlab.gen.W::obj", 12: "modlab.gen.W::on", 13: "modlab.gen.W::takeCancel", 14: "t.Bar::mk", 15: "t.Bar::mkI" }));
  writeFileSync(join(dir, "names.fields.json"), JSON.stringify({ "t.Bar": { type: 1, fields: { 0: "o" } } }));
  writeFileSync(join(dir, "table.json"), JSON.stringify({ hooks: [] }));
  writeFileSync(join(dir, "bridge.json"), JSON.stringify({ methods: {}, fields: {} }));
  writeFileSync(join(dir, "req.json"), JSON.stringify({ hooks: [], classes: { "t/Bar": ["o:Ljava/lang/Object;"] } }));
  execFileSync("npx", ["tsx", join(process.cwd(), "tools/real/weave-hooks.ts"), join(dir, "classes.wasm"), join(dir, "names.json"), join(dir, "table.json"), join(dir, "req.json"), join(dir, "official"), join(dir, "report.json")], { stdio: "pipe" });
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  assert.equal(report.instanceFields, 1, JSON.stringify(report));
  assert.equal(report.level, "everything", JSON.stringify(report.errors));
  const f = (JSON.parse(readFileSync(join(dir, "bridge.json"), "utf8")) as { fields: Record<string, { get: string }> }).fields["t/Bar.o:Ljava/lang/Object;"];
  const objs: unknown[] = [null];
  const seen: unknown[] = [];
  const env = { fire: () => 0, fireI: () => 0, of: (o: unknown) => (seen.push(o), 77), cancel: () => 0, obj: (h: number) => objs[h], on: () => 0, take: () => 0 };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  objs.push((instance.exports.mk as () => unknown)(), (instance.exports.mkI as (x: number) => unknown)(5));
  const get = instance.exports[f.get] as (h: number) => number;
  assert.equal(get(1), 77, "a Java object: its handle");
  assert.equal(get(2), 0, "not a Java object: null");
  assert.equal(seen.length, 1);
});

test("weave-hooks: in a method that can suspend (TeaVM async), hooks fire only while the fiber runs", { skip: !javac && "no javac" }, async () => {
  const { dir, report, table } = weave([{ owner: "t/Foo", method: "calc(I)I", at: "HEAD" }, { owner: "t/Foo", method: "calc(I)I", at: "RETURN", modifyReturn: true }], undefined, true);
  assert.equal(report.woven, 2, JSON.stringify(report));
  const fiber = report.fiber as Record<string, unknown>;
  assert.equal(fiber.idleGuard, true, JSON.stringify(fiber));
  assert.equal(fiber.asyncHooked, 2);
  const head = table.hooks.find((h) => h.at === "HEAD")!;
  let stack: number[] = [];
  let value: number | null = null;
  const fired: number[] = [];
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99998 ? (value = x) : stack.push(x), 0),
    fire: (id: number) => {
      fired.push(id);
      const args = stack;
      stack = [];
      if (id === head.id) return 0;
      const v = value!;
      value = null;
      return v + 1000 + args[0];
    },
    of: () => 0,
    cancel: () => 0,
    obj: () => null,
    on: () => 1,
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  const calc = instance.exports.calc as (x: number) => number;
  const state = instance.exports.fstate as WebAssembly.Global;
  assert.equal(calc(3), 6 + 1000 + 3, "running: HEAD and RETURN fire");
  assert.equal(fired.length, 2);
  fired.length = 0;
  for (const s of [1, 2]) {
    state.value = s;
    assert.equal(calc(3), 6, s === 1 ? "suspending: the copy's early return goes back untouched" : "resuming: the copy restores itself, no hook fires again");
    assert.deepEqual(fired, []);
    assert.equal(stack.length, 0);
  }

  // A whole method on it: woven, and while the fiber resumes it goes straight to the original (which
  // restores itself), never to the page. LM_WEAVE_ASYNC_STRICT=1 leaves it (and bridge members) out.
  const wm = weave([{ owner: "t/Foo", method: "calc(I)I", at: "METHOD" }], { "t/Foo": ["calc(I)I"] }, true);
  assert.equal(wm.report.woven, 1, JSON.stringify(wm.report));
  assert.equal(wm.report.bridgeMembers, 1);
  assert.deepEqual((wm.report.fiber as Record<string, unknown>).asyncWoven, { calls: 0, methods: 1, bridge: 1 });
  assert.ok(wm.table.hooks.some((h) => h.at === "METHOD"));
  let asked = 0;
  let mex: Record<string, (...a: number[]) => number> = {};
  const menv = { ...env, fireI: () => 0, fire: (id: number) => (asked++, mex[`lmw_o${id}`](0, 10) + 1) };
  const mi = (await WebAssembly.instantiate(readFileSync(join(wm.dir, "classes.wasm")), { env: menv })).instance;
  mex = mi.exports as never;
  const mcalc = mi.exports.calc as (x: number) => number;
  assert.equal(mcalc(3), 21, "running: the page wraps it");
  (mi.exports.fstate as WebAssembly.Global).value = 2;
  assert.equal(mcalc(3), 6, "resuming: the original, not the page");
  assert.equal(asked, 1);
  process.env.LM_WEAVE_ASYNC_STRICT = "1";
  try {
    const w = weave([{ owner: "t/Foo", method: "calc(I)I", at: "METHOD" }], { "t/Foo": ["calc(I)I"] }, true);
    assert.equal(w.report.woven, 0, JSON.stringify(w.report));
    assert.equal(w.report.bridgeMembers, 0);
    const skipped = Object.keys(w.report.skipped as Record<string, unknown>);
    assert.ok(skipped.some((k) => k.startsWith("whole method: it can suspend")), skipped.join(" | "));
    assert.ok(skipped.some((k) => k.startsWith("bridge: it can suspend")), skipped.join(" | "));
  } finally {
    delete process.env.LM_WEAVE_ASYNC_STRICT;
  }
});

test("weave-hooks: redirect slots (LM_REDIRECT=1): while its flag is on, a game method's call goes to the page, which answers for the whole method", { skip: !javac && "no javac" }, async () => {
  process.env.LM_REDIRECT = "1";
  process.env.LM_REDIRECT_PREFIXES = "t";
  let w: ReturnType<typeof weave>;
  try {
    w = weave([]);
  } finally {
    delete process.env.LM_REDIRECT;
    delete process.env.LM_REDIRECT_PREFIXES;
  }
  const redir = w.table.hooks.filter((h) => h.at === "REDIRECT") as unknown as { id: number; method: string }[];
  assert.ok(redir.some((h) => h.method === "calc(I)I"), JSON.stringify(w.report));
  const calcId = redir.find((h) => h.method === "calc(I)I")!.id;
  let stack: number[] = [];
  let redirect = false;
  let answer = 0;
  let declines = false;
  const on = new Set<number>([calcId]);
  const env = {
    fireI: (argId: number, _s: number, x: number) => (argId === 99985 ? (redirect = true) : stack.push(x), 0),
    fire: (id: number) => {
      assert.equal(id, calcId);
      assert.ok(redirect, "the redirect marker came first");
      redirect = false;
      const args = stack;
      stack = [];
      answer = args[0] * 100; // the woven copy's answer, read next as a cancel value
      return declines ? 0 : 1; // handled?
    },
    of: () => 0,
    cancel: () => answer,
    obj: () => null,
    on: (id: number) => (on.has(id) ? 1 : 0),
    take: () => 0,
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(w.dir, "classes.wasm")), { env });
  const calc = instance.exports.calc as (x: number) => number;
  assert.equal(calc(3), 300, "redirected: the page's answer");
  declines = true;
  assert.equal(calc(3), 6, "the woven copy failed (0): the game's own body runs");
  declines = false;
  on.clear();
  assert.equal(calc(3), 6, "flag off: the game's own method");
  assert.equal(stack.length, 0);
});

test("weave-hooks: export-all (LM_EXPORT_ALL=1): every game method and static field becomes a bridge member, asked for or not", { skip: !javac && "no javac" }, async () => {
  process.env.LM_EXPORT_ALL = "1";
  process.env.LM_REDIRECT_PREFIXES = "t";
  let w: ReturnType<typeof weave>;
  try {
    w = weave([]);
  } finally {
    delete process.env.LM_EXPORT_ALL;
    delete process.env.LM_REDIRECT_PREFIXES;
  }
  const bridge = JSON.parse(readFileSync(join(w.dir, "bridge.json"), "utf8")) as { methods: Record<string, string>; fields: Record<string, { get: string }> };
  assert.ok((w.report.exportAllRequested as number) >= 4, JSON.stringify(w.report));
  // calc and outer were never asked for: exported now (inner was built in).
  for (const k of ["t/Foo.calc(I)I", "t/Foo.outer(I)I"]) assert.ok(bridge.methods[k], `${k}: ${JSON.stringify(bridge.methods)}`);
  assert.equal(bridge.methods["t/Foo.inner(I)I"], "b0", "built members stay");
  const env = { fire: () => 0, fireI: () => 0, of: () => 0, cancel: () => 0, obj: () => null, on: () => 0, take: () => 0 };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(w.dir, "classes.wasm")), { env });
  assert.equal((instance.exports[bridge.methods["t/Foo.outer(I)I"]] as (self: number, x: number) => number)(0, 4), 41);
  assert.equal((instance.exports[bridge.fields["t/Foo.count:I"].get] as (self: number) => number)(0), 42);
});
