/**
 * Live weaving B2 (docs/TASKS-90.md): bytecode editing. A real javac method with a loop, both switch
 * kinds, a try/catch and a call is decoded, re-encoded unchanged, then woven (actions before every
 * return and after the call) and run in the interpreter next to the original.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError } from "../src/runtime/values.ts";
import { CodeEditor, decode, weaveInsn, type WeaveAction } from "../src/weave/code.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const SRC = `package g;
public class Game {
  static int helper(int x) { return x * 3; }
  public static int run(int n) {
    int acc = 0;
    for (int i = 0; i < n; i++) {
      switch (i % 4) { case 0: acc += 1; break; case 1: acc += 10; break; case 2: acc += 100; break; default: acc -= 1; }
      switch (i * 1000) { case 0: acc += 7; break; case 5000: acc += 70; break; case 90000: acc += 700; break; default: break; }
    }
    try {
      if (n == 3) throw new IllegalStateException("three");
      acc += helper(n);
    } catch (IllegalStateException e) {
      return -acc;
    }
    if (acc > 1000) return acc - 1000;
    return acc;
  }
}`;

function compile(): Uint8Array {
  const dir = mkdtempSync(join(tmpdir(), "wcode-"));
  mkdirSync(join(dir, "src/g"), { recursive: true });
  writeFileSync(join(dir, "src/g/Game.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/g/Game.java")], { stdio: "ignore" });
  return new Uint8Array(readFileSync(join(dir, "out/g/Game.class")));
}
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

test("bytecode editor: unchanged code re-encodes to the same bytes", { skip: !java && "no javac" }, () => {
  const cf = parseClass(compile());
  for (const m of cf.methods) {
    if (!m.code) continue;
    const ed = new CodeEditor(m.code.bytes, m.code.handlers);
    const out = ed.build();
    assert.deepEqual(out.bytes, m.code.bytes, `${m.name}: same bytes`);
    assert.deepEqual(out.handlers, m.code.handlers);
  }
});

test("bytecode editor: actions before every return and after a call; the woven method returns what the original does", { skip: !java && "no javac" }, () => {
  const bytes = compile();
  const plain = new Interp({ invoke: no, getField: no, setField: no });
  plain.addClass(parseClass(bytes));
  const expected = [0, 1, 2, 3, 5, 9, 12].map((n) => plain.call("g/Game", "run", "(I)I", undefined, [n]));

  const cf = parseClass(bytes);
  const run = cf.methods.find((m) => m.name === "run")!;
  const ed = new CodeEditor(run.code!.bytes, run.code!.handlers);
  const log: string[] = [];
  const actions: WeaveAction[] = [];
  for (const x of decode(run.code!.bytes)) {
    if (x.op === 0xac) {
      // ireturn: record the value about to be returned
      actions.push((f) => void log.push(`ret ${f.stack[f.stack.length - 1]}`));
      ed.insertBefore(x.pc, weaveInsn(actions.length - 1));
    }
    if (x.op === 0xb8) {
      // invokestatic helper: record its result
      actions.push((f) => void log.push(`helper -> ${f.stack[f.stack.length - 1]}`));
      ed.insertAfter(x.pc, weaveInsn(actions.length - 1));
    }
  }
  const out = ed.build();
  assert.ok(out.bytes.length > run.code!.bytes.length);
  Object.assign(run.code!, { bytes: out.bytes, handlers: out.handlers, length: out.bytes.length });
  Object.assign(run, { weave: actions });
  const woven = new Interp({ invoke: no, getField: no, setField: no });
  woven.addClass(cf);
  const got = [0, 1, 2, 3, 5, 9, 12].map((n) => woven.call("g/Game", "run", "(I)I", undefined, [n]));
  assert.deepEqual(got, expected, "same results through loops, both switches and the try/catch");
  assert.equal(log.filter((l) => l.startsWith("ret")).length, 7, "one action per return taken");
  assert.equal(log.filter((l) => l.startsWith("helper")).length, 6, "after the call, every time it returned (not when n == 3 threw first)");

  // A cancelling action: ends the method with its own value.
  const cf2 = parseClass(bytes);
  const run2 = cf2.methods.find((m) => m.name === "run")!;
  const ed2 = new CodeEditor(run2.code!.bytes, run2.code!.handlers);
  ed2.insertBefore(0, weaveInsn(0));
  const out2 = ed2.build();
  Object.assign(run2.code!, { bytes: out2.bytes, handlers: out2.handlers, length: out2.bytes.length });
  Object.assign(run2, { weave: [(f: { locals: unknown[] }) => ((f.locals[0] as number) === 5 ? { ret: true as const, value: 4242 } : undefined)] });
  const vm2 = new Interp({ invoke: no, getField: no, setField: no });
  vm2.addClass(cf2);
  assert.equal(vm2.call("g/Game", "run", "(I)I", undefined, [5]), 4242, "HEAD cancel with a value");
  assert.equal(vm2.call("g/Game", "run", "(I)I", undefined, [2]), expected[2], "not cancelled: runs as before");
});
