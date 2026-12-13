import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseClass } from "../src/classfile.ts";
import { DEFAULT_LIMITS, Interp } from "../src/runtime/interp.ts";
import { HostError } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const root = fileURLToPath(new URL("..", import.meta.url));
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

test("slf4j markers (Forge Config API Port's ConfigTracker static init, Puzzles Lib mods in run 49045084209)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "markers-"));
  put(join(dir, "src/mod/Tracker.java"), `package mod;
public class Tracker {
  static final org.slf4j.Logger LOGGER = org.slf4j.LoggerFactory.getLogger("tracker");
  static final org.slf4j.Marker CONFIG = org.slf4j.MarkerFactory.getMarker("CONFIG");
  public static String go() {
    org.slf4j.Marker child = org.slf4j.MarkerFactory.getMarker("CONFIG_LOAD");
    child.add(CONFIG);
    LOGGER.info(CONFIG, "loaded {}", "x.toml");
    LOGGER.debug(child, "quiet {}", "y");
    return CONFIG.getName() + (org.slf4j.MarkerFactory.getMarker("CONFIG") == CONFIG) + child.contains("CONFIG") + CONFIG.contains("CONFIG_LOAD") + (CONFIG instanceof org.slf4j.Marker);
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), join(dir, "src/mod/Tracker.java")], { stdio: "ignore" });
  const logs: string[] = [];
  const vm = new Interp({ invoke: no, getField: no, setField: no }, undefined, (t: string) => void logs.push(t));
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Tracker", "go", "()Ljava/lang/String;", undefined, []), "CONFIGtruetruefalsetrue");
  assert.ok(logs.some((l) => /INFO loaded x\.toml/.test(l)), logs.join("\n"));
});

test("a java.util.Timer task that throws or never ends stops by itself, the page never sees it (Euphoria Patcher, run 49134420851)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "timer-"));
  put(join(dir, "src/mod/T.java"), `package mod;
public class T {
  public static int ran;
  public static void go() {
    java.util.Timer t = new java.util.Timer();
    t.schedule(new java.util.TimerTask() { public void run() { ran++; throw new RuntimeException("boom"); } }, 0L, 5L);
    new java.util.Timer().schedule(new java.util.TimerTask() { public void run() { ran += 10; while (true) { ran = ran; } } }, 0L);
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/T.java")], { stdio: "ignore" });
  const logs: string[] = [];
  const vm = new Interp({ invoke: no, getField: no, setField: no }, { ...DEFAULT_LIMITS, maxInstructions: 200_000 }, (t: string) => void logs.push(t));
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.call("mod/T", "go", "()V", undefined, []);
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(vm.getStaticField("mod/T", "ran"), 11, "the failing periodic task ran once and stopped; the looping one ran once");
  assert.equal(logs.filter((l) => /background task \(java\.util\.Timer\) stopped/.test(l)).length, 2, logs.join("\n"));
});
