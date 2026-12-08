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

/** A linked-client stand-in: W/H wrappers over imports (the page), and t.Foo::calc(int) = x * 2. */
function module(): Uint8Array {
  const sec = (id: number, body: number[]) => [id, ...u(body.length), ...body];
  const str = (s: string) => [...u(s.length), ...[...s].map((c) => c.charCodeAt(0))];
  const types = sec(1, [6, 0x60, 2, 0x7f, 0x7f, 1, 0x7f, 0x60, 3, 0x7f, 0x7f, 0x7f, 1, 0x7f, 0x60, 1, 0x6e, 1, 0x7f, 0x60, 0, 1, 0x7f, 0x60, 1, 0x7f, 1, 0x6e, 0x60, 1, 0x7f, 1, 0x7f]);
  const names = ["fire", "fireI", "of", "cancel", "obj", "on"];
  const imports = sec(2, [6, ...names.flatMap((n, i) => [...str("env"), ...str(n), 0x00, i])]);
  const funcs = sec(3, [7, 0, 1, 2, 3, 4, 5, 5]);
  const exports = sec(7, [1, ...str("calc"), 0x00, 12]);
  const bodies = [
    [0, ...I.localGet(0), ...I.localGet(1), ...I.call(0), 0x0b],
    [0, ...I.localGet(0), ...I.localGet(1), ...I.localGet(2), ...I.call(1), 0x0b],
    [0, ...I.localGet(0), ...I.call(2), 0x0b],
    [0, ...I.call(3), 0x0b],
    [0, ...I.localGet(0), ...I.call(4), 0x0b],
    [0, ...I.localGet(0), ...I.call(5), 0x0b],
    [0, ...I.localGet(0), ...I.i32(2), 0x6c, 0x0b],
  ];
  const code = sec(10, [bodies.length, ...bodies.flatMap((b) => [...u(b.length), ...b])]);
  return Uint8Array.from([0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0, ...types, ...imports, ...funcs, ...exports, ...code]);
}

test("weave-hooks: a value method gets a cancellable HEAD (its cancel value) and a RETURN hook that changes the value", { skip: !javac && "no javac" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "weave-values-"));
  mkdirSync(join(dir, "src/t"), { recursive: true });
  writeFileSync(join(dir, "src/t/Foo.java"), "package t; public class Foo { public static int calc(int x) { return x * 2; } }");
  execFileSync("javac", ["--release", "21", "-d", join(dir, "official"), join(dir, "src/t/Foo.java")], { stdio: "ignore" });
  writeFileSync(join(dir, "classes.wasm"), module());
  writeFileSync(join(dir, "names.json"), JSON.stringify({ 6: "modlab.gen.W::fire", 7: "modlab.gen.W::fireI", 8: "modlab.gen.H::of", 9: "modlab.gen.W::cancelInt", 10: "modlab.gen.W::obj", 11: "modlab.gen.W::on", 12: "t.Foo::calc" }));
  writeFileSync(join(dir, "table.json"), JSON.stringify({ hooks: [] }));
  writeFileSync(join(dir, "req.json"), JSON.stringify({ hooks: [{ owner: "t/Foo", method: "calc(I)I", at: "HEAD", cancellable: true }, { owner: "t/Foo", method: "calc(I)I", at: "RETURN", modifyReturn: true }] }));
  execFileSync("npx", ["tsx", join(process.cwd(), "tools/real/weave-hooks.ts"), join(dir, "classes.wasm"), join(dir, "names.json"), join(dir, "table.json"), join(dir, "req.json"), join(dir, "official"), join(dir, "report.json")], { stdio: "pipe" });
  const report = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"));
  assert.equal(report.woven, 2, JSON.stringify(report));
  assert.equal(report.wrapped, 1);
  assert.equal(report.guarded, true);
  const table = JSON.parse(readFileSync(join(dir, "table.json"), "utf8")) as { hooks: { id: number; at: string; cancellable?: boolean }[] };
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
  };
  const { instance } = await WebAssembly.instantiate(readFileSync(join(dir, "classes.wasm")), { env });
  const calc = instance.exports.calc as (x: number) => number;
  assert.equal(calc(3), 6 + 1000 + 3, "RETURN hook: the original value, changed");
  assert.equal(calc(5), 42, "HEAD cancelled: the cancel value, no RETURN hook");
  on.clear();
  assert.equal(calc(3), 6, "hooks off: the game's own value, the page never asked");
  assert.equal(stack.length, 0);
});
