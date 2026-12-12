/**
 * Live weaving B8 (src/weave/live.ts): a mixin whose target has no hook compiled into the build is woven
 * into the game method's own bytecode at load time; the build's redirect slot hands the game's calls to
 * the woven copy, which runs in the interpreter with the game reached through the bridge.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ModRuntime } from "../src/runtime/runtime.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { HostError, HostRef } from "../src/runtime/values.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const GAME = "net/minecraft/client/Calc";

function build(mixin: string, game = `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return a * 2 + bump(a) + base; } public int bump(int a) { return base; } public int other(int a) { return a; } }`, extra: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "live-weave-"));
  put(join(dir, "src/net/minecraft/client/Calc.java"), game);
  for (const [n, src] of Object.entries(extra)) put(join(dir, `src/net/minecraft/client/${n}.java`), src);
  put(join(dir, "src/lm/CalcMixin.java"), `package lm;
import net.minecraft.client.Calc;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
import com.llamalad7.mixinextras.sugar.Local;
@Mixin(Calc.class)
public class CalcMixin {
${mixin}
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-g", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "livecalc", version: "1.0.0", environment: "client", mixins: ["livecalc.mixins.json"] }));
  put(join(jarDir, "livecalc.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["CalcMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "livecalc.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  return dir;
}

/** A runtime over a pretend game: one Calc object (handle 1) whose base is 10; a redirect slot on calc(I)I. */
function runtimeFor(dir: string, slots: string[] = ["calc(I)I"], classes: string[] | Record<string, string[]> = ["calc(I)I", "bump(I)I", "base:I", "base:I=", "other(I)I"], suspends = false, extraHooks: HookTable["hooks"] = []) {
  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "live-weave-test",
    minecraftVersion: "26.2",
    hooks: [...slots.map((m, i) => ({ id: i, owner: GAME, method: m, at: "REDIRECT" as const, ...(suspends ? { suspends: true } : {}) })), ...extraHooks],
    classes: Array.isArray(classes) ? { [GAME]: classes } : classes,
  };
  const calls: string[] = [];
  let base = 10;
  const bridge = {
    has: (owner: string, member: string) => (Array.isArray(classes) ? classes : classes[owner] ?? []).includes(member),
    invokeDirect(owner: string, name: string, desc: string, _self: HostRef, args: unknown[]) {
      calls.push(`direct ${owner}.${name}${desc}`);
      return Number(args[0]) * 2; // Base.calc's own body
    },
    invoke(owner: string, name: string, desc: string, self: HostRef | null, args: unknown[]) {
      calls.push(`${name}${desc}`);
      if (name === "bump") return base;
      if (name === "other") return Number(args[0]);
      if (name.startsWith("lambda$")) return Number(args[0]) + base; // the lambda body, as the game runs it
      throw new HostError("UNSUPPORTED", `no ${owner}.${name}`);
    },
    getField(_o: string, name: string) {
      if (name === "base") return base;
      throw new HostError("UNSUPPORTED", `no field ${name}`);
    },
    setField(_o: string, name: string, _d: string, _s: HostRef | null, v: unknown) {
      if (name === "base") base = Number(v);
    },
  };
  const redirected: string[] = [];
  const rt = new ModRuntime({
    table,
    bridge,
    minecraftVersion: "26.2",
    providedMods: ENV.providedMods,
    live: {
      classBytes: async (owner) => {
        const p = join(dir, "out", `${owner}.class`);
        return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
      },
      redirect: (owner, method, on) => {
        if (!slots.includes(method)) return false;
        redirected.push(`${on ? "on" : "off"} ${owner}.${method}`);
        return true;
      },
    },
  });
  return { rt, calls, redirected, self: new HostRef(GAME, 1, 1), base: () => base };
}

test("live weaving: @Inject HEAD/RETURN and @Redirect on a method with no compiled hook run in the woven copy", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "calc", at = @At("HEAD"), cancellable = true)
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { if (a == 7) cir.setReturnValue(777); }
  @Inject(method = "calc", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(cir.getReturnValue() + 1000); }
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$bump(Calc self, int a) { return 5; }`);
  const { rt, calls, redirected, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  // 3*2 + bump (redirected: 5) + base (the game's field, through the bridge: 10), then RETURN: +1000.
  assert.equal(rt.runRedirect(0, self, [3]), 1021);
  assert.ok(!calls.includes("bump(I)I"), "the redirected call never reached the game");
  // HEAD cancels with 777: the method ends there (Mixin skips the later injection points).
  assert.equal(rt.runRedirect(0, self, [7]), 777);
});

test("live weaving: an injection the build can't route (no redirect slot) stays off with the reason; the rest of the mod runs", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  public static int seen = 0;
  @Inject(method = "other", at = @At("HEAD"))
  private void lm$other(int a, CallbackInfoReturnable<Integer> cir) { seen++; }
  @Inject(method = "calc", at = @At("TAIL"), cancellable = true)
  private void lm$tail(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(-1); }`);
  const { rt, redirected, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.equal(info.partsOff?.length, 1, JSON.stringify(info.partsOff));
  assert.match(info.partsOff![0], /Calc\.other .*no redirect slot/);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), -1);
});

test("live weaving: a method that calls a game member the bridge doesn't have is refused at load, not run", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { }`);
  const { rt, redirected } = runtimeFor(dir, ["calc(I)I"], ["calc(I)I", "base:I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.match(info.partsOff?.[0] ?? "", /Calc\.calc .*bump\(I\)I, which the build's bridge doesn't have/);
  assert.deepEqual(redirected, []);
});

test("live weaving: a woven copy that keeps failing switches its slot off; the hooks' mods get a part off", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { }`);
  const { rt, redirected, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  // The game object goes missing from under the copy: every run fails at the field read.
  const broken = new HostRef(GAME, 2, 2);
  const failing = runtimeFailing(rt);
  for (let i = 0; i < 3; i++) assert.throws(() => rt.runRedirect(0, broken, [1]));
  failing.restore();
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`, `off ${GAME}.calc(I)I`]);
  assert.throws(() => rt.runRedirect(0, self, [1]), /nothing woven/);
  assert.match(rt.list()[0].partsOff?.[0] ?? "", /failed 3 times/);
});

/** Makes the bridge's field reads fail (the woven copy reads base). */
function runtimeFailing(rt: ModRuntime) {
  const bridge = (rt as unknown as { opts: { bridge: { getField: (...a: unknown[]) => unknown } } }).opts.bridge;
  const orig = bridge.getField;
  bridge.getField = () => {
    throw new HostError("UNSUPPORTED", "gone");
  };
  return { restore: () => void (bridge.getField = orig) };
}

test("live weaving: members inherited from a game superclass (javac names the subclass) are reachable, not refused", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Inject(method = "calc", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(cir.getReturnValue() + 1000); }`,
    `package net.minecraft.client; public class Calc extends Base { public int calc(int a) { return a * 2 + bump(a) + base; } }`,
    { Base: `package net.minecraft.client; public class Base { public int base = 10; public int bump(int a) { return base; } }` },
  );
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I"], { [GAME]: ["calc(I)I"], "net/minecraft/client/Base": ["base:I", "bump(I)I"] });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), 3 * 2 + 10 + 10 + 1000);
});

test("live weaving: a lambda in the game method (its body a bridged private method of the class) runs", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Inject(method = "calc", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(cir.getReturnValue() * 2); }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { java.util.function.IntUnaryOperator f = x -> x + base; return f.applyAsInt(a) + ("" + a).length(); } }`,
  );
  const lambda = "lambda$calc$0(I)I";
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I"], ["calc(I)I", "base:I", lambda]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), (3 + 10 + 1) * 2);
});

test("live weaving: a lambda whose body neither the bridge has nor can run from the page is refused at load", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { java.util.function.IntUnaryOperator f = x -> x + hidden(); return f.applyAsInt(a); } int hidden() { return 1; } }`,
  );
  const { rt, redirected } = runtimeFor(dir, ["calc(I)I"], ["calc(I)I", "base:I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.match(info.partsOff?.[0] ?? "", /lambda or method reference .*lambda\$calc\$0 isn't in the build's bridge \(its body: it uses net\.minecraft\.client\.Calc\.hidden/);
  assert.deepEqual(redirected, []);
});

test("live weaving: super.m() in the woven method runs the superclass's own body (never a virtual call back)", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Inject(method = "calc", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(cir.getReturnValue() + 1000); }`,
    `package net.minecraft.client; public class Calc extends Base { @Override public int calc(int a) { return super.calc(a) + 1; } }`,
    { Base: `package net.minecraft.client; public class Base { public int calc(int a) { return a * 2; } }` },
  );
  const { rt, calls, redirected, self } = runtimeFor(dir, ["calc(I)I"], { [GAME]: ["calc(I)I"], "net/minecraft/client/Base": ["calc(I)I", "calc(I)I#direct"] });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), 3 * 2 + 1 + 1000);
  assert.deepEqual(calls, ["direct net/minecraft/client/Base.calc(I)I"]);
});

test("live weaving: super.m() without the superclass's own body in the bridge is refused", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { }`,
    `package net.minecraft.client; public class Calc extends Base { @Override public int calc(int a) { return super.calc(a) + 1; } }`,
    { Base: `package net.minecraft.client; public class Base { public int calc(int a) { return a * 2; } }` },
  );
  const { rt, redirected } = runtimeFor(dir, ["calc(I)I"], { [GAME]: ["calc(I)I"], "net/minecraft/client/Base": ["calc(I)I"] });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.match(info.partsOff?.[0] ?? "", /calls super\.calc, whose own body/);
  assert.deepEqual(redirected, []);
});

test("live weaving: @Overwrite and @WrapMethod on a method with no compiled hook go around the woven body", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "calc", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int a, CallbackInfoReturnable<Integer> cir) { cir.setReturnValue(cir.getReturnValue() + 1000); }
  @com.llamalad7.mixinextras.injector.wrapmethod.WrapMethod(method = "calc")
  private int lm$wrap(int a, com.llamalad7.mixinextras.injector.wrapoperation.Operation<Integer> original) { return original.call(a + 1) * 10; }
  /** @author lm @reason test */
  @org.spongepowered.asm.mixin.Overwrite
  public int other(int a) { return -a; }`);
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I", "other(I)I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected.sort(), [`on ${GAME}.calc(I)I`, `on ${GAME}.other(I)I`]);
  // wrap(3): body(4) = 4*2 + bump 10 + base 10 + 1000 (RETURN, inside) = 1028; * 10.
  assert.equal(rt.runRedirect(0, self, [3]), 10280);
  assert.equal(rt.runRedirect(1, self, [5]), -5);
});

test("live weaving: @Redirect on a field read and a field write (FIELD sites) in a method with no compiled hook", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  public static int written = 0;
  @Redirect(method = "calc", at = @At(value = "FIELD", target = "Lnet/minecraft/client/Calc;base:I", opcode = 180))
  private int lm$base(Calc self) { return 100; }
  @Redirect(method = "other", at = @At(value = "FIELD", target = "Lnet/minecraft/client/Calc;base:I", opcode = 181))
  private void lm$put(Calc self, int v) { written = v; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return a * 2 + bump(a) + base; } public int bump(int a) { return base; } public int other(int a) { base = a * 3; return base; } }`,
  );
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I", "other(I)I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected.sort(), [`on ${GAME}.calc(I)I`, `on ${GAME}.other(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), 3 * 2 + 10 + 100, "the read of base answered by the mod");
  // other(4): the write (12) went to the mod instead of the game; the read after it sees the game's 10.
  assert.equal(rt.runRedirect(1, self, [4]), 10);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/CalcMixin", "written"), 12);
});

test("live weaving: @ModifyVariable on a parameter at HEAD (ARG) and @ModifyConstant (CONSTANT) in a method with no compiled hook", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @ModifyVariable(method = "calc", at = @At("HEAD"), argsOnly = true)
  private int lm$a(int a) { return a + 1; }
  @ModifyConstant(method = "calc", constant = @Constant(intValue = 7))
  private int lm$seven(int v) { return 70; }
  @ModifyConstant(method = "calc", constant = @Constant(stringValue = "ab"))
  private String lm$s(String v) { return "abcd"; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return a * 2 + 7 + base + "ab".length(); } }`,
  );
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  // a: 3 -> 4; 4*2 + 70 (was 7) + base 10 + "abcd".length() 4.
  assert.equal(rt.runRedirect(0, self, [3]), 8 + 70 + 10 + 4);
});

test("live weaving: a constructor with no compiled hook is woven (TAIL), its super() and field writes run on the game's object", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  public static int seen = 0;
  @Inject(method = "<init>(I)V", at = @At("TAIL"))
  private void lm$init(int b, CallbackInfo ci) { seen = b; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public Calc(int b) { super(); this.base = b * 3; } public int calc(int a) { return a; } }`,
  );
  const { rt, redirected, self, base } = runtimeFor(dir, ["<init>(I)V"], ["<init>(I)V", "base:I", "base:I="]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.<init>(I)V`]);
  assert.equal(rt.runRedirect(0, self, [5]), undefined);
  assert.equal(base(), 15, "the field written by the constructor body (5 * 3)");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/CalcMixin", "seen"), 5);
});

test("live weaving: a method that writes a field the bridge can only read is refused (a final field has no setter)", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "other", at = @At("HEAD"))
  private void lm$h(int a, CallbackInfoReturnable<Integer> cir) { }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return a; } public int other(int a) { base = a; return a; } }`,
  );
  const { rt, redirected } = runtimeFor(dir, ["other(I)I"], ["other(I)I", "base:I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.match(info.partsOff?.[0] ?? "", /Calc\.other .*base:I, which the build's bridge doesn't have/);
  assert.deepEqual(redirected, []);
});

test("live weaving: @ModifyVariable at STORE and LOAD on a local (by name and implicitly) in a method with no compiled hook", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @ModifyVariable(method = "calc", at = @At("STORE"), name = "x")
  private int lm$store(int x) { return x + 100; }
  @ModifyVariable(method = "other", at = @At("LOAD"))
  private String lm$load(String s) { return s + "!!"; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { int x = a * 2; int y = 7; return x + y; } public int other(int a) { String s = "ab"; return s.length() + a; } }`,
  );
  // -g: a LocalVariableTable, as the official jar has.
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I", "other(I)I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected.sort(), [`on ${GAME}.calc(I)I`, `on ${GAME}.other(I)I`]);
  assert.equal(rt.runRedirect(0, self, [3]), 6 + 100 + 7, "x stored as 106");
  assert.equal(rt.runRedirect(1, self, [1]), 4 + 1, "s loaded as ab!!");
});

test("live weaving: a NEW site (@Redirect on `new X(...)`) in a method with no compiled hook", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @Redirect(method = "calc", at = @At(value = "NEW", target = "(Ljava/lang/String;)Ljava/lang/StringBuilder;"))
  private StringBuilder lm$sb(String s) { return new StringBuilder(s + "cd"); }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { StringBuilder sb = new StringBuilder("ab"); return sb.length() + new StringBuilder("xyz").length() * 0 + a; } }`,
  );
  const { rt, redirected, self } = runtimeFor(dir, ["calc(I)I"]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  // Both creations of StringBuilder(String) are redirected (no ordinal): "abcd" (4) and "xyzcd" * 0.
  assert.equal(rt.runRedirect(0, self, [1]), 4 + 1);
});

test("live weaving: a recursive woven method hands deep calls back to the game's own method (no stack overflow)", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  public static int heads = 0;
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$h(int a, CallbackInfoReturnable<Integer> cir) { heads++; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return a <= 0 ? 0 : 1 + calc(a - 1); } }`,
  );
  const { rt, self } = runtimeFor(dir, ["calc(I)I"], ["calc(I)I"]);
  // The game's calc: recursion goes back through the redirect slot (the game calls its own method).
  const bridge = (rt as unknown as { opts: { bridge: { invoke: (...a: unknown[]) => unknown } } }).opts.bridge;
  let gameCalls = 0;
  bridge.invoke = (_o: unknown, name: unknown, _d: unknown, s: unknown, args: unknown) => {
    if (name !== "calc") throw new Error("unexpected");
    try {
      return rt.runRedirect(0, s as HostRef, args as unknown[]);
    } catch {
      gameCalls++;
      const n = Number((args as unknown[])[0]);
      return n; // the game's own calc(n) == n
    }
  };
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.deepEqual(info.partsOff ?? [], []);
  assert.equal(rt.runRedirect(0, self, [50]), 50);
  assert.equal(gameCalls, 1, "one call handed back at the depth limit, the rest woven");
  assert.deepEqual(rt.list()[0].partsOff ?? [], [], "handing back isn't a failure");
});

test("live weaving: an INVOKE target the game method doesn't call is a part off with what was asked when required (the mod still loads)", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;missing(I)I"), require = 1)
  private int lm$missing(Calc self, int a) { return 5; }
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) {}`);
  const { rt } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.equal(info.partsOff?.length, 1, JSON.stringify(info.partsOff));
  assert.match(info.partsOff![0], /no matching site.*target Lnet\/minecraft\/client\/Calc;missing\(I\)I.*calls\/fields of that name: none/);
});

test("live weaving: @Local and locals capture at a woven call site get the game method's locals (official local variable table)", { skip: !java && "no java on PATH" }, async () => {
  const game = `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { int doubled = a * 2; String tag = "t" + a; return doubled + bump(a) + tag.length(); } public int bump(int a) { return base; } public int other(int a) { return a; } }`;
  const dir = build(`
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$bump(Calc self, int a, @Local(ordinal = 1) int doubled, @Local String tag) { return doubled * 100 + tag.length(); }`, game);
  const { rt, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
  // a=3: doubled 6, tag "t3": bump -> 6*100 + 2 = 602; total 6 + 602 + 2.
  assert.equal(rt.runRedirect(0, self, [3]), 610);
});

test("live weaving: a slot the build marks async is woven unless the method really pauses the game (293 parts refused, run 48540185602)", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Inject(method = "calc", at = @At("HEAD"), cancellable = true)
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { if (a == 1) cir.setReturnValue(42); }`);
  const { rt, self } = runtimeFor(dir, undefined, undefined, true);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
  assert.equal(rt.runRedirect(0, self, [1]), 42);
});

test("reallyPauses: world screens, the main loop and screen input pause; ordinary game methods don't", async () => {
  const { reallyPauses } = await import("../src/runtime/hooktable.ts");
  assert.equal(reallyPauses("net/minecraft/client/gui/screens/worldselection/CreateWorldScreen", "onCreate()V"), true);
  assert.equal(reallyPauses("net/minecraft/client/Minecraft", "runTick(Z)V"), true);
  assert.equal(reallyPauses("net/minecraft/client/gui/screens/TitleScreen", "mouseClicked(Lnet/minecraft/client/input/MouseButtonEvent;Z)Z"), true);
  assert.equal(reallyPauses("net/minecraft/client/gui/screens/TitleScreen", "extractRenderState(Lnet/minecraft/client/gui/GuiGraphicsExtractor;IIF)V"), false);
  assert.equal(reallyPauses("net/minecraft/world/entity/LivingEntity", "tick()V"), false);
  assert.equal(reallyPauses("net/minecraft/client/renderer/GameRenderer", "render(Lnet/minecraft/client/DeltaTracker;Z)V"), false);
});

test("live weaving: a game lambda whose body the bridge lacks runs from the class's bytecode", { skip: !java && "no java on PATH" }, async () => {
  const game = `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { java.util.function.IntUnaryOperator f = x -> x * 3 + base; return f.applyAsInt(a); } public int bump(int a) { return base; } public int other(int a) { return a; } }`;
  const dir = build(`
  public static int heads = 0;
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { heads++; }`, game);
  const { rt, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
  assert.equal(rt.runRedirect(0, self, [2]), 16, "2*3 + base 10, the lambda run here");
});

test("live weaving: an optional injection (require 0) with no site in the game method is skipped, as Fabric does", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(`
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;missing(I)I"))
  private int lm$missing(Calc self, int a) { return 5; }
  @Inject(method = "calc", at = @At("HEAD"))
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) {}`);
  const { rt } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
});

test("live weaving: a hooked method (stub + name$vanilla) is woven from its real body; the build's compiled hooks in it still run", { skip: !java && "no java on PATH" }, async () => {
  // What hookgen ships: calc() is a stub calling Hooks.m1, the body is calc$vanilla, where another
  // mod's compiled call hook (Hooks.c7 around other(I)I) and a constant hook (Hooks.k9) sit.
  const game = `package net.minecraft.client; public class Calc { public int base = 10;
    public int calc(int a) { return modlab.gen.Hooks.m1(this, a); }
    public int calc$vanilla4(int a) { return modlab.gen.Hooks.c7(this, a) + bump(a) + modlab.gen.Hooks.k9(3); }
    public int bump(int a) { return base; } public int other(int a) { return a; } }`;
  const hooks = `package modlab.gen; public class Hooks {
    public static int m1(net.minecraft.client.Calc c, int a) { return 0; }
    public static int c7(net.minecraft.client.Calc c, int a) { return 0; }
    public static int k9(int v) { return v; } }`;
  const dir = build(
    `
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$bump(Calc self, int a) { return 5; }`,
    game,
    { "../../../modlab/gen/Hooks": hooks },
  );
  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "live-weave-test",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: GAME, method: "calc$vanilla4(I)I", at: "REDIRECT" },
      { id: 7, owner: GAME, method: "calc(I)I", at: "INVOKE", target: "Lnet/minecraft/client/Calc;other(I)I" },
      { id: 9, owner: GAME, method: "calc(I)I", at: "CONSTANT", constant: { kind: "int", value: 3 } } as HookTable["hooks"][number],
    ],
    classes: { [GAME]: ["calc(I)I", "calc$vanilla4(I)I", "bump(I)I", "other(I)I", "base:I"] },
  };
  const calls: string[] = [];
  const redirected: string[] = [];
  const rt = new ModRuntime({
    table,
    bridge: {
      has: (_o: string, m: string) => (table.classes[GAME] as string[]).includes(m),
      invoke(_o: string, name: string, desc: string, _s: HostRef | null, args: unknown[]) {
        calls.push(`${name}${desc}`);
        if (name === "other") return Number(args[0]);
        if (name === "bump") return 10;
        throw new HostError("UNSUPPORTED", `no ${name}`);
      },
      getField: () => 10,
      setField: () => undefined,
    },
    minecraftVersion: "26.2",
    providedMods: ENV.providedMods,
    live: {
      classBytes: async (owner) => {
        const p = join(dir, "out", `${owner}.class`);
        return existsSync(p) ? new Uint8Array(readFileSync(p)) : null;
      },
      redirect: (owner, method, on) => (method === "calc$vanilla4(I)I" ? (redirected.push(`${on ? "on" : "off"} ${owner}.${method}`), true) : false),
    },
  });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], [], "the site is in calc$vanilla, where the woven copy finds it");
  assert.deepEqual(redirected, [`on ${GAME}.calc$vanilla4(I)I`], "the body's own slot is switched on (the stub's compiled hooks still run around it)");
  // other(3) through the compiled hook c7 (no handlers: the game's call) + bump redirected to 5 + k9(3).
  assert.equal(rt.runRedirect(0, new HostRef(GAME, 1, 1), [3]), 3 + 5 + 3);
  assert.ok(calls.includes("other(I)I"), "the compiled call site ran the game's call");
  assert.ok(!calls.includes("bump(I)I"), "the mod's redirect replaced bump");
});

test("live weaving: @ModifyVariable at INVOKE and INVOKE_ASSIGN (VAR sites) in a method with no compiled hook", { skip: !java && "no java on PATH" }, async () => {
  const dir = build(
    `
  @ModifyVariable(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$a(int a) { return a + 100; }
  @ModifyVariable(method = "calc", at = @At(value = "INVOKE_ASSIGN", target = "Lnet/minecraft/client/Calc;bump(I)I"), name = "b")
  private int lm$b(int b) { return b * 2; }`,
    `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { int b = bump(a); return a * 10 + b; } public int bump(int a) { return base; } public int other(int a) { return a; } }`,
  );
  const { rt, self } = runtimeFor(dir);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], []);
  // a becomes 103 before the call (its argument was already pushed, as in Mixin), b = 10 * 2 after the store.
  assert.equal(rt.runRedirect(0, self, [3]), 103 * 10 + 20);
});

test("live weaving: a compiled hook that doesn't pass locals is woven live for a handler's @Local", { skip: !java && "no java on PATH" }, async () => {
  const game = `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { int doubled = a * 2; String tag = "t" + a; return doubled + bump(a) + tag.length(); } public int bump(int a) { return base; } public int other(int a) { return a; } }`;
  const dir = build(`
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$bump(Calc self, int a, @Local(ordinal = 1) int doubled) { return doubled * 100; }`, game);
  // The build's own hook at that call (it passes no locals).
  const { rt, self, redirected } = runtimeFor(dir, undefined, undefined, false, [{ id: 5, owner: GAME, method: "calc(I)I", at: "INVOKE", target: "Lnet/minecraft/client/Calc;bump(I)I" } as HookTable["hooks"][number]]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], [], "no 'this build doesn't pass local variables'");
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`], "woven live instead of the compiled hook");
  // a=3: doubled 6 -> bump 600; total 6 + 600 + 2.
  assert.equal(rt.runRedirect(0, self, [3]), 608);
});

test("live weaving: a hooked body (calc$vanilla0) is woven under the method's own slot, the build's HEAD hook still runs around it", { skip: !java && "no java on PATH" }, async () => {
  // As hookgen leaves a hooked method: the stub keeps the name, the body is name$vanilla0.
  const game = `package net.minecraft.client; public class Calc { public int base = 10; public int calc(int a) { return calc$vanilla0(a); } public int calc$vanilla0(int a) { return a * 2 + bump(a) + base; } public int bump(int a) { return base; } public int other(int a) { return a; } }`;
  const dir = build(`
  @Inject(method = "calc", at = @At("HEAD"), cancellable = true)
  private void lm$head(int a, CallbackInfoReturnable<Integer> cir) { if (a == 0) cir.setReturnValue(999); }
  @Redirect(method = "calc", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;bump(I)I"))
  private int lm$bump(Calc self, int a) { return 50; }`, game);
  // The build's compiled HEAD hook (id 7) on calc; the redirect slot (id 0) is the method's.
  const { rt, self, redirected } = runtimeFor(dir, undefined, undefined, false, [{ id: 7, owner: GAME, method: "calc(I)I", at: "HEAD", cancellable: true } as HookTable["hooks"][number]]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "livecalc.jar"))), "livecalc.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  assert.deepEqual(info.partsOff ?? [], [], "no 'no redirect slot'");
  assert.deepEqual(redirected, [`on ${GAME}.calc(I)I`]);
  // a=3: 6 + 50 + 10 (woven body, the redirect in it); a=0: the HEAD hook cancels with 999.
  assert.equal(rt.runRedirect(0, self, [3]), 66);
  assert.equal(rt.runRedirect(0, self, [0]), 999);
});
