/**
 * Hook positions beyond calls: field reads and writes, object creation, local variable stores, and
 * call sites that pass the method's local variables (@Local / locals capture). Hooked bytecode runs
 * on the JVM with verification on; a JvmDispatch plays the page runtime.
 */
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
  "g/Box.java": `package g;
public class Box {
  int size;
  public Box(int s) { size = s; }
  int grow(int by) { return size + by; }
}`,
  "g/Game.java": `package g;
public class Game {
  private int level = 1;
  public String run(int k) {
    int local = k * 2;
    String name = "n" + k;
    Box b = new Box(local);
    int v = b.grow(3);
    level = level + v;
    int stored = v + 1;
    return name + ":" + b.size + ":" + level + ":" + stored;
  }
  public int sum(java.util.List<Integer> xs) {
    int t = 0;
    for (Integer x : xs) t += x.intValue();
    return t;
  }
}`,
};

test("hook sites: FIELD get/put, NEW, STORE and call sites passing locals run verified on the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sites-"));
  for (const [p, t] of Object.entries(GAME)) put(join(dir, "game-src", p), t);
  // -g: local variable tables, as in the official unobfuscated game jar.
  run("javac", ["--release", "21", "-g", "-d", join(dir, "vanilla"), ...files(join(dir, "game-src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const M = "run(I)Ljava/lang/String;";
  const decl: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "t",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: "g/Game", method: M, at: "INVOKE", target: "Lg/Box;grow(I)I", ordinal: 0, locals: true },
      { id: 1, owner: "g/Game", method: M, at: "FIELD", target: "Lg/Game;level:I", fieldOp: "put", ordinal: 0 },
      { id: 2, owner: "g/Game", method: M, at: "FIELD", target: "Lg/Box;size:I", fieldOp: "get", ordinal: 0 },
      { id: 3, owner: "g/Game", method: M, at: "NEW", target: "Lg/Box;", ordinal: 0 },
      { id: 4, owner: "g/Game", method: M, at: "STORE", local: { slot: -1, desc: "I", name: "stored" }, ordinal: 0 },
      { id: 5, owner: "g/Game", method: "sum(Ljava/util/List;)I", at: "INVOKE", target: "Ljava/lang/Integer;intValue()I", ordinal: 0, locals: true },
    ],
    classes: {},
  };
  const r = generateHooks(classes, decl, { backend: "jvm" });
  assert.equal(r.table.hooks.length, 6, r.report.join("\n"));
  // A for-each loop's iterator has no local variable table entry: its type comes from the stack map frame.
  assert.deepEqual(
    (r.table.hooks.find((h) => h.id === 5)!.locals as { slot: number; desc: string; name?: string }[]).map((l) => `${l.slot}:${l.name ?? "-"}:${l.desc}`),
    ["1:xs:Ljava/util/List;", "2:t:I", "3:-:Ljava/util/Iterator;", "4:x:Ljava/lang/Integer;"],
  );
  const h0 = r.table.hooks.find((h) => h.id === 0)!;
  assert.deepEqual(
    (h0.locals as { slot: number; desc: string; name?: string }[]).map((l) => `${l.slot}:${l.name}:${l.desc}`),
    ["1:k:I", "2:local:I", "3:name:Ljava/lang/String;", "4:b:Lg/Box;"],
  );
  assert.equal(r.table.hooks.find((h) => h.id === 1)?.targetStatic, false);
  assert.equal(r.table.hooks.find((h) => h.id === 4)?.local?.slot, 6);

  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "src", p), t);
  const harness = `import modlab.gen.*;
public class SitesHarness implements JvmDispatch {
  static String seen = "";
  static String seen5 = "";
  public int fireVoid(int id, int self, Object[] args) { return 0; }
  public Object fireValue(int id, int self, Object v, Object[] args) { return v; }
  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing) { return fireCall(id, self, recv, args, enclosing, new Object[0]); }
  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing, Object[] locals) {
    switch (id) {
      case 0:
        seen = locals.length + "/" + locals[0] + "/" + locals[1] + "/" + locals[2] + "/" + (H.get((Integer) locals[3]) instanceof g.Box) + "/" + enclosing[0];
        return Exports.o0(recv, (Integer) args[0]) + 100;
      case 1: Exports.o1(recv, ((Integer) args[0]) * 10); return null;
      case 2: return Exports.o2(recv) + 1000;
      case 3: return Exports.o3(0, ((Integer) args[0]) + 5);
      case 5: seen5 += locals.length + ":" + (H.get((Integer) locals[2]) instanceof java.util.Iterator) + ";"; return Exports.o5(recv);
    }
    return null;
  }
  public Object fireConst(int id, int self, Object v, Object[] enclosing) { return id == 4 ? ((Integer) v) + 7 : v; }
  public Object fireArg(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireMethod(int id, int self, Object[] args) { return null; }
  public int takeCancel() { return 0; }
  public Object cancelValue() { return null; }
  public static void main(String[] a) {
    String off = new g.Game().run(5);
    JvmDispatch.Holder.d = new SitesHarness();
    for (int i = 0; i < 6; i++) Hooks.ON[i] = true;
    String on = new g.Game().run(5);
    System.out.println("SUM " + new g.Game().sum(java.util.List.of(1, 2, 3)) + " " + seen5);
    System.out.println("OFF " + off);
    System.out.println("ON " + on);
    System.out.println("LOCALS " + seen);
  }
}
`;
  put(join(dir, "test/SitesHarness.java"), harness);
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "test-out"), join(dir, "test/SitesHarness.java")]);
  const out = run("java", ["-Xverify:all", "-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "test-out")].join(":"), "SitesHarness"]);
  // Off: vanilla (local 10, size 10, v 13, level 14, stored 14).
  assert.match(out, /^OFF n5:10:14:14$/m);
  // On: new Box(10 + 5); grow -> 18 + 100; level put x10 = (1 + 118) * 10; size read + 1000; stored (118 + 1) + 7.
  assert.match(out, /^ON n5:1015:1190:126$/m);
  assert.match(out, /^LOCALS 4\/5\/10\/n5\/true\/5$/m);
  assert.match(out, /^SUM 6 4:true;4:true;4:true;$/m);
});

test("extendable access wideners: final game classes and methods open up for peers", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ext-"));
  put(join(dir, "game-src/g/Sealed.java"), `package g; public final class Sealed { public Sealed() {} public final int f() { return 1; } public int h() { return 2; } }`);
  put(join(dir, "game-src/g/Outer.java"), `package g; public class Outer { public static final class In { public In() {} public int v() { return 3; } } }`);
  run("javac", ["--release", "21", "-d", join(dir, "vanilla"), ...files(join(dir, "game-src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const decl: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "t", minecraftVersion: "26.2", hooks: [], classes: {}, peers: ["g/Sealed", "g/Outer$In"], extendable: ["class g/Sealed", "method g/Sealed f ()I", "class g/Outer$In", "class g/Missing"] };
  const r = generateHooks(classes, decl, { backend: "jvm" });
  assert.deepEqual(r.table.extendable, ["class g/Sealed", "method g/Sealed f ()I", "class g/Outer$In"]);
  const p = r.bridge.peers?.["g/Sealed"];
  assert.ok(p, r.report.join("\n"));
  assert.ok(p.methods.some((m) => m.name === "f" && m.js !== false), JSON.stringify(p.methods));
  assert.ok(r.bridge.peers?.["g/Outer$In"], r.report.join("\n"));
  // The generated peers compile against the opened classes (javac reads nested finality from InnerClasses).
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [q, t] of r.sources) put(join(dir, "src", q), t);
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
});
