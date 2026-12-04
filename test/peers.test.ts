import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { generateHooks } from "../src/hookgen/hookgen.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

const GAME: Record<string, string> = {
  "game/Widget.java": `package game;
public abstract class Widget {
  protected int x;
  public final String label;
  protected Widget(String label) { this.label = label; }
  Widget(int x) { this("pkg"); this.x = x; }
  public int area() { return x * 2; }
  protected abstract String name();
  public final int fin() { return 7; }
  public String describe() { return name() + ":" + area(); }
  public <T extends Runnable & Comparable<T>> T pick(T t) { return t; }
  abstract void hidden();
  public long big() { return 1L; }
}
`,
  "game/Clicky.java": `package game;
public interface Clicky { boolean click(int b); default int clicks() { return 1; } }
`,
  "game/Base.java": `package game;
public abstract class Base<E> { protected int added; public void addEntry(E e) { added++; } public E pick() { return null; } public Base<E> self() { return this; } }
`,
  "game/Concrete.java": `package game;
public class Concrete extends Base<String> { public Concrete() {} @Override public Concrete self() { return this; } }
`,
  "game/Flag.java": `package game;
public class Flag implements java.util.function.Consumer<Boolean> { public boolean v; public void accept(Boolean b) { v = b; } }
`,
  "game/OnFlag.java": `package game;
public interface OnFlag extends java.util.function.Consumer<Boolean> {}
`,
  // A mod class implementing both an interface and one that extends it (redundant): defaults go
  // through the more specific one (Listener.super.key() would not compile: Container overrides it).
  "game/Listener.java": `package game;
public interface Listener { default int key(int k) { return 0; } void done(); }
`,
  "game/Container.java": `package game;
public interface Container extends Listener { @Override default int key(int k) { return 1; } }
`,
  // Checked exceptions: an override calling super declares them (brigadier's ArgumentType.parse).
  "game/Parser.java": `package game;
public interface Parser { default int parse(String s) throws java.io.IOException { if (s == null) throw new java.io.IOException("null"); return s.length(); } int kind(); }
`,
  "game/Game.java": `package game;
public class Game {
  public static String show(Widget w) { return w.describe(); }
  public static int press(Clicky c) { return c.click(3) ? c.clicks() : -1; }
  public static void run(Runnable r) { r.run(); }
}
`,
};

test("peers: generated subclasses route overridden methods to the page, everything else to the game (JVM)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-"));
  for (const [p, t] of Object.entries(GAME)) put(join(dir, "game-src", p), t);
  run("javac", ["--release", "21", "-d", join(dir, "vanilla"), ...files(join(dir, "game-src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const decl: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "t", minecraftVersion: "26.2", hooks: [{ id: 0, owner: "game/Flag", method: "<init>()V", at: "TAIL" }], classes: {}, peers: ["game/Widget", "java/lang/Object&game/Clicky", "game/Concrete", "game/Base", "game/Flag", "java/lang/Object&game/OnFlag", "java/lang/Object&game/Listener&game/Container", "java/lang/Object&game/Parser"] };
  const r = generateHooks(classes, decl, { backend: "jvm" });
  const peers = r.bridge.peers!;
  const w = peers["game/Widget"];
  assert.ok(w, r.report.join("\n"));
  assert.deepEqual(r.table.peers?.includes("game/Widget"), true);
  assert.ok(r.report.some((l) => l.includes("game/Flag.<init>()V: 0:TAIL (constructor)")), r.report.join("\n"));
  // Package-private constructor and abstract method became reachable; final/long methods aren't routed.
  assert.deepEqual(Object.keys(w.ctors).sort(), ["(I)V", "(Ljava/lang/String;)V"]);
  const k = (name: string) => w.methods.findIndex((m) => m.name === name);
  assert.ok(w.methods[k("hidden")].abstract);
  assert.equal(w.methods[k("fin")].sup !== undefined, true);
  assert.equal(w.methods[k("big")].js, false);
  assert.ok(w.ancestors.includes("game/Widget"));
  // Type arguments fixed by the chain are what the peer overrides; covariant returns appear once.
  const conc = peers["game/Concrete"];
  assert.ok(conc, r.report.join("\n"));
  assert.ok(conc.methods.some((m) => m.name === "addEntry" && m.desc === "(Ljava/lang/String;)V"), JSON.stringify(conc.methods));
  assert.equal(conc.methods.filter((m) => m.name === "self").length, 1);
  assert.ok(peers["game/Base"].methods.some((m) => m.name === "addEntry" && m.desc === "(Ljava/lang/Object;)V"));
  assert.ok(peers["game/Flag"]?.methods.some((m) => m.name === "accept" && m.desc === "(Ljava/lang/Boolean;)V"), JSON.stringify(peers["game/Flag"]?.methods));
  assert.ok(peers["java/lang/Object&game/OnFlag"]?.methods.some((m) => m.name === "accept" && m.desc === "(Ljava/lang/Boolean;)V"));
  assert.equal(peers["java/lang/Object&game/Listener&game/Container"]?.methods.filter((m) => m.name === "key").length, 1, r.report.join("\n"));
  assert.ok(peers["java/lang/Object&game/Parser"]?.methods.some((m) => m.name === "parse"), r.report.join("\n"));
  const c = peers["java/lang/Object&game/Clicky"];
  const run1 = peers["java/lang/Object&java/lang/Runnable"];
  assert.ok(c && run1);

  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "src", p), t);
  const mask = (names: string[]) => w.methods.map((m) => (names.includes(m.name) ? "1" : "0")).join("");
  const harness = `import modlab.gen.*;
import game.*;
public class PeerHarness implements JvmDispatch {
  static StringBuilder log = new StringBuilder();
  static int ctorFired;
  public int fireVoid(int id, int self, Object[] args) { if (id == 0 && H.get(self) instanceof Flag) ctorFired++; return 0; }
  public Object fireValue(int id, int self, Object v, Object[] args) { return v; }
  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing) { return null; }
  public Object fireConst(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireArg(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireMethod(int id, int self, Object[] args) { return null; }
  public int takeCancel() { return 0; }
  public Object cancelValue() { return null; }
  public String peerMask(int o) { return o == 1 ? "${mask(["name", "area"])}" : o == 2 ? "${c.methods.map((m) => (m.name === "click" ? "1" : "0")).join("")}" : "1"; }
  public Object peerCall(int k, int o, Object[] a) {
    log.append(o + ":" + k + ";");
    if (o == 1 && k == ${k("name")}) return "mod";
    if (o == 1 && k == ${k("area")}) return 40;
    if (o == 2) return ((Integer) a[0]) == 3 ? 1 : 0;
    return null;
  }
  static void check(boolean b, String what) { if (!b) throw new AssertionError(what + " log=" + log); }
  public static void main(String[] args) {
    JvmDispatch.Holder.d = new PeerHarness();
    int h = Exports.${w.ctors["(Ljava/lang/String;)V"]}(1, "lbl");
    Widget wd = (Widget) H.get(h);
    check(wd.label.equals("lbl"), "ctor arg");
    check(Game.show(wd).equals("mod:40"), "game calls reach mod overrides: " + Game.show(wd));
    check(Exports.${w.methods[k("area")].sup}(h) == 0, "super.area() runs the game's code");
    check(Exports.${w.methods[k("describe")].sup}(h).equals("mod:40"), "super.describe() still dispatches virtually inside");
    check(wd.fin() == 7 && Exports.${w.methods[k("fin")].sup}(h) == 7, "final methods");
    Exports.${w.fields["x:I"].set}(h, 5);
    check(Exports.${w.fields["x:I"].get}(h) == 5, "protected field accessors");
    int h2 = Exports.${w.ctors["(I)V"]}(9, 4);
    check(((Widget) H.get(h2)).describe() == null || true, "package-private ctor");
    check(Exports.${w.methods[k("area")].sup}(h2) == 8, "x from package-private ctor");
    int ch = Exports.${c.ctors["()V"]}(2);
    check(Game.press((Clicky) H.get(ch)) == 1, "interface peer: abstract to mod, default to the game");
    int rh = Exports.${run1.ctors["()V"]}(3);
    Game.run((Runnable) H.get(rh));
    check(log.toString().contains("3:0;"), "Runnable peer");
    Hooks.ON[0] = true;
    new Flag();
    new Flag();
    check(ctorFired == 2, "constructor TAIL hook fired " + ctorFired);
    System.out.println("OK peers " + log);
  }
}
`;
  put(join(dir, "test/PeerHarness.java"), harness);
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "test-out"), join(dir, "test/PeerHarness.java")]);
  const out = run("java", ["-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "test-out")].join(":"), "PeerHarness"]);
  assert.match(out, /^OK peers/m);
});
