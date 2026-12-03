/**
 * Mixins binding to the newer hook positions through the real runtime: @Inject with locals capture,
 * MixinExtras @Local, INVOKE_ASSIGN, @Redirect of a field write, @WrapOperation of `new`, and
 * @ModifyVariable at STORE. The game side is played by calling the runtime's fire functions directly
 * with the values the generated Java would pass (see test/sites.test.ts for that side).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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

const TOY = "net/minecraft/client/Toy";
const BOX = "net/minecraft/client/Box";
const M = "run(I)Ljava/lang/String;";
const SRC: Record<string, string> = {
  // Game stand-ins (compile-time only, never in the jar).
  "net/minecraft/client/Box.java": `package net.minecraft.client; public class Box { public Box(int s) {} public int grow(int by) { return by; } }`,
  "net/minecraft/client/Toy.java": `package net.minecraft.client; public class Toy { int level; public String run(int k) { return ""; } }`,
  "lm/LocalsMixin.java": `package lm;
import net.minecraft.client.*;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
import com.llamalad7.mixinextras.injector.ModifyExpressionValue;
import com.llamalad7.mixinextras.injector.wrapoperation.*;
import com.llamalad7.mixinextras.sugar.Local;
@Mixin(Toy.class)
public class LocalsMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"), locals = LocalCapture.CAPTURE_FAILSOFT)
  private void lm$capture(int k, CallbackInfoReturnable<String> cir, int local, String name, Box b) { log += "capture:" + k + "," + local + "," + name + "," + (b != null) + ";"; }
  @ModifyExpressionValue(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private int lm$value(int v, @Local(ordinal = 1) int local, @Local String name) { return v + local + name.length(); }
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE_ASSIGN", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private void lm$after(int k, CallbackInfoReturnable<String> cir) { log += "after;"; }
  @Redirect(method = "run(I)Ljava/lang/String;", at = @At(value = "FIELD", target = "Lnet/minecraft/client/Toy;level:I", opcode = 181))
  private void lm$level(Toy self, int value) { log += "level=" + value + ";"; }
  @WrapOperation(method = "run(I)Ljava/lang/String;", at = @At(value = "NEW", target = "net/minecraft/client/Box"))
  private Box lm$box(int s, Operation<Box> op) { log += "new(" + s + ");"; return op.call(s + 1); }
  @ModifyVariable(method = "run(I)Ljava/lang/String;", at = @At("STORE"), name = "stored")
  private int lm$stored(int v) { return v * 2; }
}`,
};

const table: HookTable = {
  schema: 1,
  kind: "hooktable",
  baseBuildId: "locals-test",
  minecraftVersion: "26.2",
  // As the build resolves them (test/sites.test.ts makes the same from bytecode).
  hooks: [
    {
      id: 0, owner: TOY, method: M, at: "INVOKE", target: `L${BOX};grow(I)I`, ordinal: 0, targetStatic: false, cancellable: true,
      locals: [{ slot: 1, desc: "I", name: "k" }, { slot: 2, desc: "I", name: "local" }, { slot: 3, desc: "Ljava/lang/String;", name: "name" }, { slot: 4, desc: `L${BOX};`, name: "b" }],
    },
    { id: 1, owner: TOY, method: M, at: "FIELD", target: `L${TOY};level:I`, fieldOp: "put", ordinal: 0, targetStatic: false, cancellable: true },
    { id: 2, owner: TOY, method: M, at: "NEW", target: `L${BOX};<init>(I)V`, ordinal: 0, targetStatic: true, cancellable: true },
    { id: 3, owner: TOY, method: M, at: "STORE", local: { slot: 6, desc: "I", name: "stored" }, ordinal: 0 },
  ],
  classes: { [TOY]: [], [BOX]: [] },
};

test("runtime binds @Inject locals capture, @Local, INVOKE_ASSIGN, FIELD/NEW redirects and STORE", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "locals-rt-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "localsmod", version: "1.0.0", environment: "client", mixins: ["localsmod.mixins.json"] }));
  put(join(jarDir, "localsmod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["LocalsMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "localsmod.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "localsmod.jar"))), "localsmod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(rt.list()[0])}`);
  assert.deepEqual(info.hooks, [0, 1, 2, 3]);

  const self = new HostRef(TOY, 1, 1);
  const box = new HostRef(BOX, 2, 2);
  // new Box(10): the wrapper adds 1, the original makes the box.
  let made = -1;
  const nb = rt.fireCall(2, self, null, [10], [5], (_r, xs) => ((made = xs[0] as number), box));
  assert.equal(nb.value, box);
  assert.equal(made, 11);
  // b.grow(3): capture sees the locals; the value gets local (10) + name length (2) added.
  const g = rt.fireCall(0, self, box, [3], [5], () => 13, [5, 10, "n5", box]);
  assert.equal(g.value, 13 + 10 + 2);
  // level = v: redirected.
  let wrote = false;
  rt.fireCall(1, self, self, [26], [5], () => ((wrote = true), undefined));
  assert.equal(wrote, false);
  // stored = v + 1: doubled.
  assert.equal(rt.fireConst(3, self, 27, [5]), 54);
  const vm = rt.list().length ? (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm : null;
  assert.equal(vm?.getStaticField("lm/LocalsMixin", "log"), "new(10);capture:5,10,n5,true;after;level=26;");
});
