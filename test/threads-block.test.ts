/**
 * Background threads run at once on the game thread; a loop that waits for work (sleep, park) stops
 * at its second wait instead of spinning the game (NightConfig's FileWatcher thread).
 */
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

test("a background thread's wait loop stops at its second wait; one-off delayed tasks still run", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-block-"));
  put(join(dir, "src/t/Main.java"), `package t;
import java.util.concurrent.locks.LockSupport;
public class Main {
  static int passes, delayed, after;
  public static String run() throws Exception {
    Thread watcher = new Thread(() -> { while (true) { passes++; LockSupport.parkNanos(1_000_000L); } }, "watcher");
    watcher.setDaemon(true);
    watcher.start();
    Thread later = new Thread(() -> { try { Thread.sleep(50); } catch (InterruptedException e) { return; } delayed++; });
    later.start();
    class Sleeper extends Thread { public void run() { for (int i = 0; i < 5; i++) { passes += 10; try { Thread.sleep(10); } catch (InterruptedException e) { return; } } } }
    new Sleeper().start();
    after++;
    return passes + "," + delayed + "," + after;
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  // watcher: 2 passes (its second park stops it); later: its work runs after one sleep; Sleeper: 2 passes.
  assert.equal(vm.call("t/Main", "run", "()Ljava/lang/String;", undefined, []), "22,1,1");
});

test("WatchService.take: a watcher thread ends there; on the game thread it's an InterruptedException (Durability Tooltip)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-watch-"));
  put(join(dir, "src/t/Watch.java"), `package t;
import java.nio.file.*;
public class Watch {
  static int before, after, interrupted;
  public static String run() throws Exception {
    WatchService ws = Paths.get("config").getFileSystem().newWatchService();
    new Thread(() -> { before++; try { WatchKey k = ws.take(); k.pollEvents(); after++; } catch (InterruptedException e) { interrupted += 10; } }).start();
    try { ws.take(); } catch (InterruptedException e) { interrupted++; }
    return before + "," + after + "," + interrupted + "," + (ws.poll() == null);
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("t/Watch", "run", "()Ljava/lang/String;", undefined, []), "1,0,1,true");
});

test("Guava ThreadFactoryBuilder: name format, daemon, build() (Cicada's conversation manager)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "threads-tfb-"));
  put(join(dir, "src/com/google/common/util/concurrent/ThreadFactoryBuilder.java"), `package com.google.common.util.concurrent;
public final class ThreadFactoryBuilder { public ThreadFactoryBuilder setNameFormat(String f) { return this; } public ThreadFactoryBuilder setDaemon(boolean d) { return this; } public java.util.concurrent.ThreadFactory build() { return null; } }`);
  put(join(dir, "src/t/Pool.java"), `package t;
public class Pool {
  static int ran;
  public static String run() {
    java.util.concurrent.ThreadFactory f = new com.google.common.util.concurrent.ThreadFactoryBuilder().setNameFormat("cicada-%d").setDaemon(true).build();
    Thread a = f.newThread(() -> ran++);
    Thread b = f.newThread(() -> ran++);
    a.start();
    return a.getName() + "," + b.getName() + "," + ran;
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out/t"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("t/Pool", "run", "()Ljava/lang/String;", undefined, []), "cicada-0,cicada-1,1");
});
