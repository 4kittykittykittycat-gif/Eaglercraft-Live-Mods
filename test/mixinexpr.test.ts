import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseClass } from "../src/classfile.ts";
import { censusRecords, parseSelector, readMixin, type AtSpec } from "../src/mixin.ts";
import { lowerExpression, parseExpression, type ExprDefinition } from "../src/mixinexpr.ts";
import { generateHooks } from "../src/hookgen/hookgen.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const root = fileURLToPath(new URL("..", import.meta.url));
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

const AT: AtSpec = { value: "MIXINEXTRAS:EXPRESSION", args: [] };
const defs: ExprDefinition[] = [
  { id: "draw", methods: ["Lg/Gfx;draw(Ljava/lang/String;II)I"], fields: [], types: [] },
  { id: "width", methods: [], fields: ["Lg/Screen;width:I"], types: [] },
  { id: "Btn", methods: [], fields: [], types: ["Lg/Button;"] },
  { id: "both", methods: ["Lg/A;x()V", "Lg/B;x()V"], fields: [], types: [] },
  { id: "n", methods: [], fields: [], types: [], local: { type: "I", ordinal: 1 } },
];
const lower = (e: string | string[]) => lowerExpression(AT, Array.isArray(e) ? e : [e], defs, parseSelector);

test("expression parser: calls, members, new, literals, casts, operators, targets", () => {
  assert.equal(parseExpression("?.draw(?, ?, ?)").k, "call");
  assert.equal(parseExpression("this.width = ?").k, "assign");
  assert.equal(parseExpression("new Btn(?, 'x', 1.5f)").k, "new");
  assert.equal(parseExpression("@(?.width) * 2 > 10").k, "bin");
  assert.equal(parseExpression("(Btn) ? instanceof Btn").k, "bin");
  assert.equal(parseExpression("return @(?)").k, "stmt");
  assert.equal(parseExpression("-5").k, "lit");
  assert.equal(parseExpression("?.?(@(?.width))").k, "call");
  assert.equal(parseExpression("?.?").k, "member");
  assert.throws(() => parseExpression("?.draw(?"));
});

test("lowering: a context-free call, field, new or constant is the plain point", () => {
  assert.deepEqual(lower("?.draw(?, ?, ?)"), { at: { value: "INVOKE", args: [], target: parseSelector("Lg/Gfx;draw(Ljava/lang/String;II)I") }, unique: false });
  const f = lower("?.width");
  assert.equal(f.at?.value, "FIELD");
  assert.equal(f.at?.opcode, 180);
  assert.equal(f.unique, false);
  assert.equal(lower("?.width = ?").at?.opcode, 181);
  assert.equal(lower("new Btn(?, ?)").at?.value, "NEW");
  assert.deepEqual(lower("@(16777215)").at?.args, ["intValue=16777215"]);
  assert.deepEqual(lower("@(-1.5)").at?.args, ["doubleValue=-1.5"]);
  assert.deepEqual(lower("'hello'").at?.args, ["stringValue=hello"]);
});

test("lowering: locals (a @Definition's @Local) become LOAD/STORE points", () => {
  assert.deepEqual(lower("n"), { at: { value: "LOAD", args: [], local: { type: "I", ordinal: 1 } }, unique: false });
  assert.deepEqual(lower("n = ?"), { at: { value: "STORE", args: [], local: { type: "I", ordinal: 1 } }, unique: false });
  assert.equal(lower("n = 4").unique, true);
});

test("lowering: @ModifyExpressionValue on a call's argument is @ModifyArg; on a returned value, @ModifyReturnValue", () => {
  const mev = (e: string) => lowerExpression(AT, [e], defs, parseSelector, "modifyExpressionValue");
  assert.deepEqual(mev("?.draw(?, @(?), ?)").convert, { kind: "modifyArg", index: 1 });
  assert.equal(mev("?.draw(?, @(?), ?)").unique, false);
  assert.equal(mev("this.draw('x', @(?), ?)").unique, true);
  assert.equal(mev("?.draw(?, @(?), ?)").at?.value, "INVOKE");
  assert.deepEqual(mev("return @(?)"), { at: { value: "RETURN", args: [] }, unique: false, convert: { kind: "modifyReturnValue" } });
  assert.match(lower("?.draw(?, @(?), ?)").reason!, /wildcard/, "not for @Inject");
  assert.equal(lower("@(n) > 2").unique, true);
});

test("lowering: context around or inside the target makes it unique-only; unsupported shapes say why", () => {
  assert.equal(lower("@(?.draw(?, ?, ?)) + 1").unique, true);
  assert.equal(lower("this.draw('x', ?, ?)").unique, true);
  assert.equal(lower("?.width = 5").unique, true);
  assert.equal(lower("@(?.width) * 2").at?.value, "FIELD");
  assert.match(lower("? == ?").reason!, /"==" operation/);
  assert.match(lower("(Btn) ?").reason!, /cast/);
  assert.match(lower("?.x()").reason!, /not a defined method/);
  assert.match(lower("both()").reason!, /several methods/);
  assert.match(lower("@(?.width) + @(?.width)").reason!, /several @/);
  assert.match(lower(["?.width", "?.draw(?, ?, ?)"]).reason!, /alternatives/);
  assert.match(lower("?.draw(").reason!, /not parsed/);
  assert.equal(lower("?.?(@(?.width))").at?.value, "FIELD");
  assert.match(lower("?.?(?)").reason!, /not a defined method/);
});

test("a compiled mixin's @Expression points are lowered, census marks unique ones", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "mixinexpr-"));
  put(
    join(dir, "src/m/ExprMixin.java"),
    `package m;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import com.llamalad7.mixinextras.injector.ModifyExpressionValue;
import com.llamalad7.mixinextras.expression.Definition;
import com.llamalad7.mixinextras.expression.Expression;
@Mixin(targets = "g/Screen")
public class ExprMixin {
  @Definition(id = "draw", method = "Lg/Gfx;draw(Ljava/lang/String;II)I")
  @Expression("?.draw(?, ?, ?)")
  @ModifyExpressionValue(method = "render", at = @At("MIXINEXTRAS:EXPRESSION"))
  private int free(int v) { return v; }

  @Definition(id = "width", field = "Lg/Screen;width:I")
  @Expression("this.width = @(?)")
  @Inject(method = "init", at = @At("MIXINEXTRAS:EXPRESSION"))
  private void wild(CallbackInfo ci) {}

  @Definition(id = "draw", method = "Lg/Gfx;draw(Ljava/lang/String;II)I")
  @Expression(id = "a", value = "@(?.draw('x', ?, ?)) > 0")
  @ModifyExpressionValue(method = "render", at = @At(value = "MIXINEXTRAS:EXPRESSION", id = "a"))
  private int ctx(int v) { return v; }

  @Definition(id = "count", local = @com.llamalad7.mixinextras.sugar.Local(type = int.class, name = "count"))
  @Expression("count = ?")
  @Inject(method = "init", at = @At("MIXINEXTRAS:EXPRESSION"))
  private void store(CallbackInfo ci) {}
}`,
  );
  run("javac", ["--release", "21", "-nowarn", "-proc:none", "-sourcepath", join(root, "test/fixtures/java/stubs"), "-d", join(dir, "out"), join(dir, "src/m/ExprMixin.java")]);
  const mx = readMixin(parseClass(new Uint8Array(readFileSync(join(dir, "out/m/ExprMixin.class")))))!;
  const [free, wild, ctx, store] = mx.injectors;
  assert.deepEqual(store.at[0].local, { type: "I", ordinal: undefined, index: undefined, name: "count", argsOnly: false });
  assert.equal(free.at[0].value, "INVOKE");
  assert.equal(free.at[0].target?.raw, "Lg/Gfx;draw(Ljava/lang/String;II)I");
  assert.equal(free.at[0].unique, undefined);
  assert.equal(wild.at[0].value, "MIXINEXTRAS:EXPRESSION");
  assert.match(wild.notes.join(), /expression not lowered: targets a wildcard/);
  assert.equal(ctx.at[0].unique, true);
  assert.match(ctx.notes.join(), /used only where that is the method's one such site/);
  const pos = censusRecords("m", mx).map((r) => r.position);
  assert.deepEqual(pos, ["INVOKE Lg/Gfx;draw(Ljava/lang/String;II)I", "MIXINEXTRAS:EXPRESSION", "INVOKE Lg/Gfx;draw(Ljava/lang/String;II)I !unique", "STORE type=I name=count"]);
});

test("hookgen keeps a unique-only hook where its site is the only one, drops it where there are several", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "mixinexpr-gen-"));
  put(
    join(dir, "game-src/g/Calc.java"),
    `package g;
public class Calc {
  int twice(int x) { return x * 2; }
  public int one(int k) { return twice(k) + 1; }
  public int two(int k) { return twice(k) + twice(k + 1); }
}`,
  );
  run("javac", ["--release", "21", "-g", "-d", join(dir, "vanilla"), join(dir, "game-src/g/Calc.java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const decl: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "t",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: "g/Calc", method: "one(I)I", at: "INVOKE", target: "Lg/Calc;twice(I)I", ordinal: 0, unique: true },
      { id: 1, owner: "g/Calc", method: "two(I)I", at: "INVOKE", target: "Lg/Calc;twice(I)I", ordinal: 0, unique: true },
      { id: 2, owner: "g/Calc", method: "two(I)I", at: "CONSTANT", constant: { int: 1 }, ordinal: 0, unique: true },
    ],
    classes: {},
  };
  const r = generateHooks(classes, decl, { backend: "jvm", lenient: true });
  assert.deepEqual(r.table.hooks.map((h) => h.id), [0, 2], r.report.join("\n"));
  assert.match(r.report.join("\n"), /hook 1: from a MixinExtras expression: 2 such sites/);
});

test("CTOR_HEAD hooks run right after super()/this() (fields not yet set), TAIL ones before each return: verified on the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ctorhead-"));
  put(
    join(dir, "game-src/g/Foo.java"),
    `package g;
public class Foo {
  public int v;
  static int seed() { return 4; }
  public Foo(int x) { super(); v = x * 2; }
  public Foo() { this(new Foo(seed()).v + 1); }
}`,
  );
  run("javac", ["--release", "21", "-g", "-d", join(dir, "vanilla"), join(dir, "game-src/g/Foo.java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const decl: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "t",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: "g/Foo", method: "<init>(I)V", at: "CTOR_HEAD" },
      { id: 1, owner: "g/Foo", method: "<init>(I)V", at: "TAIL" },
      { id: 2, owner: "g/Foo", method: "<init>()V", at: "CTOR_HEAD" },
    ],
    classes: {},
  };
  const r = generateHooks(classes, decl, { backend: "jvm" });
  assert.deepEqual(r.table.hooks.map((h) => h.id).sort(), [0, 1, 2], r.report.join("\n"));
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "src", p), t);
  put(
    join(dir, "test/CtorHarness.java"),
    `import modlab.gen.*;
public class CtorHarness implements JvmDispatch {
  static StringBuilder log = new StringBuilder();
  public int fireVoid(int id, int self, Object[] args) { log.append(id).append(":").append(args.length > 0 ? args[0] : "-").append(" "); return 0; }
  public Object fireValue(int id, int self, Object v, Object[] args) { return v; }
  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing) { return null; }
  public Object fireConst(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireArg(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireMethod(int id, int self, Object[] args) { return null; }
  public int takeCancel() { return 0; }
  public Object cancelValue() { return null; }
  public static void main(String[] a) {
    JvmDispatch.Holder.d = new CtorHarness();
    for (int i = 0; i < 3; i++) Hooks.ON[i] = true;
    int v = new g.Foo().v;
    System.out.println("LOG " + log.toString().trim() + " V " + v);
  }
}
`,
  );
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "test-out"), join(dir, "test/CtorHarness.java")]);
  const out = run("java", ["-Xverify:all", "-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "test-out")].join(":"), "CtorHarness"]);
  // new Foo(): its argument builds new Foo(4) first (head 0, tail 1), then this(9) runs Foo(9) (head 0,
  // tail 1), then Foo()'s own head (2) after its this(...) call. v = 18.
  assert.match(out, /^LOG 0:4 1:4 0:9 1:9 2:- V 18$/m);
});

test("a hooked method and its hooked override each keep their own vanilla copy: super calls don't loop (JVM)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "override-"));
  put(
    join(dir, "game-src/g/Mob.java"),
    `package g;
public class Mob { public int n; public void tick() { n += 1; } }`,
  );
  put(
    join(dir, "game-src/g/Hero.java"),
    `package g;
public class Hero extends Mob { @Override public void tick() { super.tick(); n += 10; } }`,
  );
  run("javac", ["--release", "21", "-g", "-d", join(dir, "vanilla"), join(dir, "game-src/g/Mob.java"), join(dir, "game-src/g/Hero.java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  const decl: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "t",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: "g/Mob", method: "tick()V", at: "TAIL" },
      { id: 1, owner: "g/Hero", method: "tick()V", at: "HEAD", cancellable: true },
    ],
    classes: {},
  };
  const r = generateHooks(classes, decl, { backend: "jvm" });
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "src", p), t);
  put(
    join(dir, "test/OverrideHarness.java"),
    `import modlab.gen.*;
public class OverrideHarness implements JvmDispatch {
  static StringBuilder log = new StringBuilder();
  public int fireVoid(int id, int self, Object[] args) { log.append(id).append(' '); return 0; }
  public Object fireValue(int id, int self, Object v, Object[] args) { return v; }
  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enclosing) { return null; }
  public Object fireConst(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireArg(int id, int self, Object v, Object[] enclosing) { return v; }
  public Object fireMethod(int id, int self, Object[] args) { return null; }
  public int takeCancel() { return 0; }
  public Object cancelValue() { return null; }
  public static void main(String[] a) {
    JvmDispatch.Holder.d = new OverrideHarness();
    g.Hero off = new g.Hero(); off.tick();
    for (int i = 0; i < 2; i++) Hooks.ON[i] = true;
    g.Hero on = new g.Hero(); on.tick();
    System.out.println("OFF " + off.n + " ON " + on.n + " LOG " + log.toString().trim());
  }
}
`,
  );
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "test-out"), join(dir, "test/OverrideHarness.java")]);
  const out = run("java", ["-Xverify:all", "-Xss512k", "-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "test-out")].join(":"), "OverrideHarness"]);
  // Hero's HEAD hook (1), then its body: super.tick() runs Mob's own body and Mob's TAIL hook (0).
  assert.match(out, /^OFF 11 ON 11 LOG 1 0$/m);
});
