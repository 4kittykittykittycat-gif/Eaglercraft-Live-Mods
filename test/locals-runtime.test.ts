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
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private void lm$ref(int k, CallbackInfoReturnable<String> cir, @Local(ordinal = 1) com.llamalad7.mixinextras.sugar.ref.LocalIntRef ref, @Local com.llamalad7.mixinextras.sugar.ref.LocalRef<String> name) { log += "ref:" + ref.get() + "," + name.get() + ";"; ref.set(99); log += "now:" + ref.get() + ";"; }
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
  // LocalRef: reads the local; a write is seen by the handler but doesn't reach the game (logged as a limit).
  assert.equal(vm?.getStaticField("lm/LocalsMixin", "log"), "new(10);capture:5,10,n5,true;ref:10,n5;now:99;after;level=26;");
  assert.ok(rt.list()[0].log.some((l) => /wrote a local through a LocalRef/.test(l)));
});

// Eaglercraft's patched classes can have extra locals and other slots than the official bytecode the
// mod was written against; with the official locals at the site (decl-from-refs), they line up by name.
test("locals capture and @Local line up with the official method when the client's has extra locals", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "locals-off-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "localsmod", version: "1.0.0", environment: "client", mixins: ["localsmod.mixins.json"] }));
  put(join(jarDir, "localsmod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["LocalsMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "localsmod.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  // The client's method: an extra int (eaglerTicks) before the official locals, everything shifted.
  const patched: HookTable = {
    ...table,
    hooks: table.hooks.map((h) =>
      h.id === 0
        ? {
            ...h,
            locals: [{ slot: 1, desc: "I", name: "k" }, { slot: 2, desc: "I", name: "eaglerTicks" }, { slot: 3, desc: "I", name: "local" }, { slot: 4, desc: "Ljava/lang/String;", name: "name" }, { slot: 5, desc: `L${BOX};`, name: "b" }],
            officialLocals: [{ slot: 2, name: "local", desc: "I" }, { slot: 3, name: "name", desc: "Ljava/lang/String;" }, { slot: 4, name: "b", desc: `L${BOX};` }],
          }
        : h,
    ),
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table: patched, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "localsmod.jar"))), "localsmod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(rt.list()[0])}`);
  const self = new HostRef(TOY, 1, 1);
  const box = new HostRef(BOX, 2, 2);
  // Values in the client's slot order: k=5, eaglerTicks=99, local=10, name="n5", b.
  const g = rt.fireCall(0, self, box, [3], [5], () => 13, [5, 99, 10, "n5", box]);
  assert.equal(g.value, 13 + 10 + 2, "@Local(ordinal = 1) int is the official second int (local), not eaglerTicks");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.ok(String(vm.getStaticField("lm/LocalsMixin", "log")).includes("capture:5,10,n5,true;"), String(vm.getStaticField("lm/LocalsMixin", "log")));
});

test("locals capture: a loop's hidden iterator the client's code doesn't keep at the site comes as null (Enchantment Descriptions)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "locals-iter-"));
  const src: Record<string, string> = {
    "net/minecraft/client/Box.java": SRC["net/minecraft/client/Box.java"],
    "net/minecraft/client/Toy.java": SRC["net/minecraft/client/Toy.java"],
    "lm/IterMixin.java": `package lm;
import net.minecraft.client.*;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Toy.class)
public class IterMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"), locals = LocalCapture.CAPTURE_FAILHARD)
  private void lm$each(int k, CallbackInfoReturnable<String> cir, String name, java.util.Iterator<?> it, Box b) { log += name + "," + (it == null) + "," + (b != null) + ";"; }
}`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "itermod", version: "1.0.0", environment: "client", mixins: ["itermod.mixins.json"] }));
  put(join(jarDir, "itermod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["IterMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "itermod.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const t: HookTable = {
    ...table,
    hooks: [
      {
        id: 0, owner: TOY, method: M, at: "INVOKE", target: `L${BOX};grow(I)I`, ordinal: 0, targetStatic: false, cancellable: true,
        // The client's code at the site: no iterator local (its loop keeps it elsewhere).
        locals: [{ slot: 1, desc: "I", name: "k" }, { slot: 2, desc: "Ljava/lang/String;", name: "name" }, { slot: 4, desc: `L${BOX};`, name: "b" }],
        officialLocals: [{ slot: 2, name: "name", desc: "Ljava/lang/String;" }, { slot: 3, name: "", desc: "Ljava/util/Iterator;" }, { slot: 4, name: "b", desc: `L${BOX};` }],
      },
    ],
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table: t, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "itermod.jar"))), "itermod.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const box = new HostRef(BOX, 2, 2);
  rt.fireCall(0, new HostRef(TOY, 1, 1), box, [3], [5], () => 13, [5, "n5", box]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/IterMixin", "log"), "n5,true,true;");
});

test("@Local by type of an enclosing argument the site's locals don't list: the argument (YACL, run 49045084209)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "locals-arg-"));
  const src: Record<string, string> = {
    "net/minecraft/client/Box.java": SRC["net/minecraft/client/Box.java"],
    "net/minecraft/client/Toy.java": SRC["net/minecraft/client/Toy.java"],
    "lm/IterMixin.java": `package lm;
import net.minecraft.client.*;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Toy.class)
public class IterMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private void lm$each(CallbackInfoReturnable<String> cir, @com.llamalad7.mixinextras.sugar.Local int kk, @com.llamalad7.mixinextras.sugar.Local String name) { log += kk + "," + name + ";"; }
}`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "itermod", version: "1.0.0", environment: "client", mixins: ["itermod.mixins.json"] }));
  put(join(jarDir, "itermod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["IterMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "itermod.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const t: HookTable = {
    ...table,
    hooks: [
      {
        id: 0, owner: TOY, method: M, at: "INVOKE", target: `L${BOX};grow(I)I`, ordinal: 0, targetStatic: false, cancellable: true,
        // The client's code at the site: no iterator local (its loop keeps it elsewhere).
        // The locals at the site, without the method's arguments.
        locals: [{ slot: 2, desc: "Ljava/lang/String;", name: "name" }, { slot: 4, desc: `L${BOX};`, name: "b" }],
      },
    ],
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table: t, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "itermod.jar"))), "itermod.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const box = new HostRef(BOX, 2, 2);
  rt.fireCall(0, new HostRef(TOY, 1, 1), box, [3], [5], () => 13, ["n5", box]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/IterMixin", "log"), "5,n5;");
});

test("locals capture: a hidden iterator neither side lists, the element next: null for the iterator (Enchantment Descriptions, run 49045084209)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "locals-iter2-"));
  const src: Record<string, string> = {
    "net/minecraft/client/Box.java": SRC["net/minecraft/client/Box.java"],
    "net/minecraft/client/Toy.java": SRC["net/minecraft/client/Toy.java"],
    "lm/IterMixin.java": `package lm;
import net.minecraft.client.*;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Toy.class)
public class IterMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"), locals = LocalCapture.CAPTURE_FAILHARD)
  private void lm$each(int k, CallbackInfoReturnable<String> cir, String name, java.util.Iterator<?> it, Box b) { log += name + "," + (it == null) + "," + (b != null) + ";"; }
}`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "itermod", version: "1.0.0", environment: "client", mixins: ["itermod.mixins.json"] }));
  put(join(jarDir, "itermod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["IterMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "itermod.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const t: HookTable = {
    ...table,
    hooks: [
      {
        id: 0, owner: TOY, method: M, at: "INVOKE", target: `L${BOX};grow(I)I`, ordinal: 0, targetStatic: false, cancellable: true,
        // The client's code at the site: no iterator local (its loop keeps it elsewhere).
        locals: [{ slot: 1, desc: "I", name: "k" }, { slot: 2, desc: "Ljava/lang/String;", name: "name" }, { slot: 4, desc: `L${BOX};`, name: "b" }],
        officialLocals: [{ slot: 2, name: "name", desc: "Ljava/lang/String;" }, { slot: 4, name: "b", desc: `L${BOX};` }],
      },
    ],
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table: t, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "itermod.jar"))), "itermod.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const box = new HostRef(BOX, 2, 2);
  rt.fireCall(0, new HostRef(TOY, 1, 1), box, [3], [5], () => 13, [5, "n5", box]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/IterMixin", "log"), "n5,true,true;");
});

// MixinExtras @Share: handlers of one mixin pass a value through a shared LocalRef (Chat Heads,
// Falling Leaves, Do a Barrel Roll, AzureLib: run 48068642023 "extra parameters aren't ...").
test("@Share: one handler writes a shared reference, another reads it", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "share-rt-"));
  const src: Record<string, string> = {
    "net/minecraft/client/Box.java": SRC["net/minecraft/client/Box.java"],
    "net/minecraft/client/Toy.java": SRC["net/minecraft/client/Toy.java"],
    "lm/ShareMixin.java": `package lm;
import net.minecraft.client.*;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
import com.llamalad7.mixinextras.sugar.Share;
import com.llamalad7.mixinextras.sugar.ref.*;
@Mixin(Toy.class)
public class ShareMixin {
  public static String log = "";
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private void lm$put(int k, CallbackInfoReturnable<String> cir, @Share("seen") LocalIntRef seen, @Share("who") LocalRef<String> who) { seen.set(seen.get() + k); who.set("k" + k); }
  @Inject(method = "run(I)Ljava/lang/String;", at = @At(value = "INVOKE_ASSIGN", target = "Lnet/minecraft/client/Box;grow(I)I"))
  private void lm$get(int k, CallbackInfoReturnable<String> cir, @Share("seen") LocalIntRef seen, @Share("who") LocalRef<String> who) { log += who.get() + "=" + seen.get() + ";"; }
}`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "sharemod", version: "1.0.0", environment: "client", mixins: ["sharemod.mixins.json"] }));
  put(join(jarDir, "sharemod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["ShareMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "sharemod.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "sharemod.jar"))), "sharemod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(rt.list()[0])}`);
  assert.deepEqual(info.partsOff ?? [], []);
  const self = new HostRef(TOY, 1, 1);
  const box = new HostRef(BOX, 2, 2);
  rt.fireCall(0, self, box, [3], [5], () => 13, [5, 10, "n5", box]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/ShareMixin", "log"), "k5=5;");
});
