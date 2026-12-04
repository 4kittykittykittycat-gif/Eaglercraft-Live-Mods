import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

// Kotlin coroutines' pattern: volatile fields of the mod's own classes changed through field updaters.
const SRC = `package mod;
import java.util.concurrent.atomic.*;
public class Cell {
  volatile Object state = "idle";
  volatile int count;
  volatile long total;
  static final AtomicReferenceFieldUpdater<Cell, Object> STATE = AtomicReferenceFieldUpdater.newUpdater(Cell.class, Object.class, "state");
  static final AtomicIntegerFieldUpdater<Cell> COUNT = AtomicIntegerFieldUpdater.newUpdater(Cell.class, "count");
  static final AtomicLongFieldUpdater<Cell> TOTAL = AtomicLongFieldUpdater.newUpdater(Cell.class, "total");
  public static String run() {
    Cell c = new Cell();
    boolean a = STATE.compareAndSet(c, "idle", "busy");
    boolean b = STATE.compareAndSet(c, "idle", "other");
    COUNT.incrementAndGet(c);
    COUNT.addAndGet(c, 5);
    int prev = COUNT.getAndSet(c, 10);
    TOTAL.accumulateAndGet(c, 7L, Long::sum);
    TOTAL.getAndAdd(c, 3L);
    return a + " " + b + " " + c.state + " " + prev + " " + c.count + " " + c.total + " " + STATE.get(c);
  }
  public static String game() {
    AtomicIntegerFieldUpdater<Thread> u = AtomicIntegerFieldUpdater.newUpdater(Thread.class, "threadStatus");
    return "made";
  }
}`;

test("field updaters change the mod's own fields (Kotlin coroutines); a JDK class is refused", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "fieldupd-"));
  put(join(dir, "src/mod/Cell.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Cell.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Cell", "run", "()Ljava/lang/String;", undefined, []), "true false busy 6 10 10 busy");
  assert.throws(() => vm.call("mod/Cell", "game", "()Ljava/lang/String;", undefined, []), /SECURITY|blocked/);
});
