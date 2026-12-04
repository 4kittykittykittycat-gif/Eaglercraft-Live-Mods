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
}`,
  );
  run("javac", ["--release", "21", "-nowarn", "-proc:none", "-sourcepath", join(root, "test/fixtures/java/stubs"), "-d", join(dir, "out"), join(dir, "src/m/ExprMixin.java")]);
  const mx = readMixin(parseClass(new Uint8Array(readFileSync(join(dir, "out/m/ExprMixin.class")))))!;
  const [free, wild, ctx] = mx.injectors;
  assert.equal(free.at[0].value, "INVOKE");
  assert.equal(free.at[0].target?.raw, "Lg/Gfx;draw(Ljava/lang/String;II)I");
  assert.equal(free.at[0].unique, undefined);
  assert.equal(wild.at[0].value, "MIXINEXTRAS:EXPRESSION");
  assert.match(wild.notes.join(), /expression not lowered: targets a wildcard/);
  assert.equal(ctx.at[0].unique, true);
  assert.match(ctx.notes.join(), /used only where that is the method's one such site/);
  const pos = censusRecords("m", mx).map((r) => r.position);
  assert.deepEqual(pos, ["INVOKE Lg/Gfx;draw(Ljava/lang/String;II)I", "MIXINEXTRAS:EXPRESSION", "INVOKE Lg/Gfx;draw(Ljava/lang/String;II)I !unique"]);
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
