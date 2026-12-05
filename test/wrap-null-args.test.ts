/**
 * A @WrapOperation that hands the game's call a null object where the game gave a real one gets the
 * game's own value instead (logged once). On the JVM the mod passes an object it made at startup; here
 * it is null only because that setup failed (Puzzle's splash screen: its render pipeline was never built,
 * the game took the null and the next render frame ended the game, run 47433261755).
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

const G = "net/minecraft/client/Splash";

test("@WrapOperation passing null for a game object: the game's own value is used, logged once", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "wrap-null-"));
  put(join(dir, "src/net/minecraft/client/Splash.java"), `package net.minecraft.client;
public class Splash { public void blit(Object pipeline, String id, int x) {} public void draw() { blit(this, "logo", 3); } }`);
  put(join(dir, "src/lm/SplashMixin.java"), `package lm;
import net.minecraft.client.Splash;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import com.llamalad7.mixinextras.injector.wrapoperation.*;
@Mixin(Splash.class)
public class SplashMixin {
  static Object PIPELINE; // never made: the mod's setup failed
  @WrapOperation(method = "draw", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Splash;blit(Ljava/lang/Object;Ljava/lang/String;I)V"))
  private void lm$wrap(Splash s, Object pipeline, String id, int x, Operation<Void> op) { op.call(s, PIPELINE, null, x + 1); }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "splash", version: "1.0.0", environment: "client", mixins: ["splash.mixins.json"] }));
  put(join(jarDir, "splash.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["SplashMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "splash.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "wrap-null-test",
    minecraftVersion: "26.2",
    hooks: [{ id: 0, owner: G, method: "draw()V", at: "INVOKE", target: `L${G};blit(Ljava/lang/Object;Ljava/lang/String;I)V`, ordinal: 0 }],
    classes: { [G]: [] },
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const logs: string[] = [];
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods, onEvent: (e) => void (e.type === "log" && logs.push(e.detail)) });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "splash.jar"))), "splash.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const self = new HostRef(G, 1, 1);
  const pipe = new HostRef("java/lang/Object", 2, 2);
  const seen: unknown[][] = [];
  for (let i = 0; i < 3; i++) rt.fireCall(0, self, self, [pipe, "logo", 3], [], (r, xs) => void seen.push([r, ...xs]));
  assert.equal(seen.length, 3);
  // The null object and the null String both fall back to the game's values; the int the mod changed stays.
  assert.deepEqual(seen[0], [self, pipe, "logo", 4]);
  assert.equal(logs.filter((l) => l.includes("passed null for argument 1")).length, 1, logs.join("\n"));
  assert.equal(logs.filter((l) => l.includes("passed null for argument 2")).length, 1, logs.join("\n"));
});
