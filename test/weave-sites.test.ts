/**
 * Live weaving B3.1 (docs/TASKS-90.md): HEAD / RETURN / TAIL sites made in a game method's bytecode at
 * run time. A real mixin jar binds to them through ModRuntime (as to compiled hooks); the woven game
 * method runs in its own interpreter and calls the runtime at each site.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { ModRuntime } from "../src/runtime/runtime.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { HostError, type HostRef } from "../src/runtime/values.ts";
import { weaveCalls, weaveHeadReturn } from "../src/weave/sites.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

const TOY = "net/minecraft/client/Toy";
const M = "run(I)Ljava/lang/String;";
const SRC: Record<string, string> = {
  "net/minecraft/client/Toy.java": `package net.minecraft.client; public class Toy { public String run(int k) { if (k < 0) return "neg"; return "v" + k; } public static String go(int k) { return new Toy().run(k); } }`,
  "lm/ToyMixin.java": `package lm;
import net.minecraft.client.Toy;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Toy.class)
public class ToyMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At("HEAD"), cancellable = true)
  private void lm$head(int k, CallbackInfoReturnable<String> cir) { log += "head" + k + ";"; if (k == 5) cir.setReturnValue("cancelled"); }
  @Inject(method = "run(I)Ljava/lang/String;", at = @At("RETURN"), cancellable = true)
  private void lm$ret(int k, CallbackInfoReturnable<String> cir) { log += "ret:" + cir.getReturnValue() + ";"; if (k == 7) cir.setReturnValue("seven"); }
  @Inject(method = "run(I)Ljava/lang/String;", at = @At("TAIL"))
  private void lm$tail(int k, CallbackInfoReturnable<String> cir) { log += "tail;"; }
}`,
};

test("live weaving: HEAD/RETURN/TAIL sites woven at run time; a real mixin binds to them and changes the game method", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wsites-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "toymod", version: "1.0.0", environment: "client", mixins: ["toymod.mixins.json"] }));
  put(join(jarDir, "toymod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["ToyMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "toymod.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  // A build with no hooks at all: the sites are made at run time.
  const table: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "weave-test", minecraftVersion: "26.2", hooks: [], classes: { [TOY]: [] } };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const ids = { head: 1_000_000, ret: 1_000_001, tail: 1_000_002 };
  rt.addHooks([
    { id: ids.head, owner: TOY, method: M, at: "HEAD", cancellable: true },
    { id: ids.ret, owner: TOY, method: M, at: "RETURN", cancellable: true, modifyReturn: true },
    { id: ids.tail, owner: TOY, method: M, at: "TAIL", cancellable: true, modifyReturn: true },
  ]);
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "toymod.jar"))), "toymod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(info.partsOff)}`);
  assert.deepEqual([...(info.hooks ?? [])].sort(), [ids.head, ids.ret, ids.tail]);
  assert.deepEqual(info.partsOff ?? [], []);

  // The game: Toy.run woven with the three sites, run in its own interpreter.
  const cf = parseClass(new Uint8Array(readFileSync(join(dir, "out", `${TOY}.class`))));
  const run = cf.methods.find((m) => m.name === "run")!;
  const w = weaveHeadReturn(run, false, [{ id: ids.head, at: "HEAD" }, { id: ids.ret, at: "RETURN" }, { id: ids.tail, at: "TAIL" }], {
    fire: (id, self, args, ret) => rt.fire(id, self as HostRef | null, args, ret),
  });
  Object.assign(run.code!, { bytes: w.bytes, handlers: w.handlers, length: w.bytes.length });
  Object.assign(run, { weave: w.actions });
  const game = new Interp({ invoke: no, getField: no, setField: no });
  game.addClass(cf);
  const call = (k: number) => game.call(TOY, "go", "(I)Ljava/lang/String;", undefined, [k]);
  assert.equal(call(-1), "neg");
  assert.equal(call(3), "v3");
  assert.equal(call(5), "cancelled", "HEAD cancel with a value");
  assert.equal(call(7), "seven", "RETURN changes the value");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/ToyMixin", "log"), "head-1;ret:neg;head3;ret:v3;tail;head5;head7;ret:v7;");
  // k = 7: the RETURN handler's setReturnValue returns at once, so the TAIL callback after it at the
  // same return doesn't run (as Mixin: callbacks at one point run in apply order; a cancel returns).
});

const CALC_SRC: Record<string, string> = {
  "net/minecraft/client/Calc.java": `package net.minecraft.client; public class Calc { public static int helper(int x) { return x * 2; } public static int calc(int k) { return helper(k) + helper(k + 1); } }`,
  "lm/CalcMixin.java": `package lm;
import net.minecraft.client.Calc;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import com.llamalad7.mixinextras.injector.ModifyExpressionValue;
@Mixin(Calc.class)
public class CalcMixin {
  public static String log = "";
  @Redirect(method = "calc(I)I", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;helper(I)I", ordinal = 0))
  private static int lm$first(int x) { log += "redirect " + x + ";"; return 100; }
  @ModifyExpressionValue(method = "calc(I)I", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Calc;helper(I)I", ordinal = 1))
  private static int lm$second(int v) { log += "value " + v + ";"; return v + 5; }
}`,
};

test("live weaving: call sites woven at run time (@Redirect on the first call, @ModifyExpressionValue on the second)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wcalls-"));
  for (const [p, t] of Object.entries(CALC_SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "calcmod", version: "1.0.0", environment: "client", mixins: ["calcmod.mixins.json"] }));
  put(join(jarDir, "calcmod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["CalcMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "calcmod.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const CALC = "net/minecraft/client/Calc";
  const target = `L${CALC};helper(I)I`;
  const table: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "weave-test", minecraftVersion: "26.2", hooks: [], classes: { [CALC]: [] } };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  rt.addHooks([0, 1].map((ordinal) => ({ id: 2_000_000 + ordinal, owner: CALC, method: "calc(I)I", at: "INVOKE" as const, target, ordinal, targetStatic: true, static: true, cancellable: true })));
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "calcmod.jar"))), "calcmod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(info.partsOff)}`);
  assert.deepEqual(info.partsOff ?? [], []);

  const cf = parseClass(new Uint8Array(readFileSync(join(dir, "out", `${CALC}.class`))));
  const calc = cf.methods.find((m) => m.name === "calc")!;
  const game = new Interp({ invoke: no, getField: no, setField: no });
  const w = weaveCalls(cf, calc, true, [0, 1].map((ordinal) => ({ id: 2_000_000 + ordinal, target, ordinal })), {
    fireCall: (id, self, recv, args, enc, original, locals) => rt.fireCall(id, self as HostRef | null, recv, args, enc, original, locals),
    invoke: (owner, name, desc, _kind, _recv, args) => game.call(owner, name, desc, undefined, args),
  });
  Object.assign(calc.code!, { bytes: w.bytes, handlers: w.handlers, length: w.bytes.length });
  Object.assign(calc, { weave: w.actions });
  game.addClass(cf);
  assert.equal(game.call(CALC, "calc", "(I)I", undefined, [3]), 100 + (8 + 5), "first call redirected, second call's value changed");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/CalcMixin", "log"), "redirect 3;value 8;");
});
