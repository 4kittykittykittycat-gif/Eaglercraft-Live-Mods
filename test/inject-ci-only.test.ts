/**
 * @Inject handlers that take only the CallbackInfo (Mixin lets them leave out the target's
 * arguments): Iceberg's MinecraftMixin.runTick(CallbackInfo) on runTick(boolean).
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
const GAME = "net/minecraft/client/Ticker";

test("@Inject handlers may take only the CallbackInfo (no target arguments)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "ci-only-"));
  put(join(dir, "src/net/minecraft/client/Ticker.java"), `package net.minecraft.client; public class Ticker { public void runTick(boolean render) {} public int size(int a, String b) { return a; } }`);
  put(join(dir, "src/lm/TickMixin.java"), `package lm;
import net.minecraft.client.Ticker;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Ticker.class)
public class TickMixin {
  public static String log = "";
  @Inject(method = "runTick", at = @At("HEAD"))
  private void lm$tick(CallbackInfo ci) { log += "tick;"; }
  @Inject(method = "size", at = @At("HEAD"), cancellable = true)
  private void lm$size(CallbackInfoReturnable<Integer> cir) { log += "size;"; cir.setReturnValue(42); }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "cionly", version: "1.0.0", environment: "client", mixins: ["cionly.mixins.json"] }));
  put(join(jarDir, "cionly.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["TickMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "cionly.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "ci-only-test",
    minecraftVersion: "26.2",
    hooks: [
      { id: 0, owner: GAME, method: "runTick(Z)V", at: "HEAD", cancellable: true },
      { id: 1, owner: GAME, method: "size(ILjava/lang/String;)I", at: "HEAD", cancellable: true },
    ],
    classes: { [GAME]: [] },
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "cionly.jar"))), "cionly.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const self = new HostRef(GAME, 1, 1);
  rt.fire(0, self, [1]);
  const r = rt.fire(1, self, [5, "x"]);
  assert.equal(r.cancel, true);
  assert.equal(r.value, 42);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TickMixin", "log"), "tick;size;");
});
