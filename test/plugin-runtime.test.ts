/**
 * Mixin config plugins run as mod code at load: onLoad, getRefMapperConfig, acceptTargets, getMixins
 * (extra mixins) and shouldApplyMixin (a mixin it turns down is never bound). Compiled with javac
 * against the real IMixinConfigPlugin signature (test stubs).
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
const mixin = (name: string, tag: string) => `package pm.mixin;
import net.minecraft.client.Toy;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Toy.class)
public class ${name} {
  @Inject(method = "tick", at = @At("HEAD"))
  private void pm$${tag}(CallbackInfo ci) { pm.Plugin.log += "${tag};"; }
}`;
const SRC: Record<string, string> = {
  "net/minecraft/client/Toy.java": `package net.minecraft.client; public class Toy { public void tick() {} }`,
  "pm/Plugin.java": `package pm;
import java.util.*;
import org.objectweb.asm.tree.ClassNode;
import org.spongepowered.asm.mixin.extensibility.*;
public class Plugin implements IMixinConfigPlugin {
  public static String log = "";
  @Override public void onLoad(String pkg) { log += "onLoad:" + pkg + ";"; }
  @Override public String getRefMapperConfig() { return null; }
  @Override public boolean shouldApplyMixin(String target, String mixin) { log += "ask:" + mixin.substring(mixin.lastIndexOf('.') + 1) + "@" + target + ";"; return !mixin.endsWith("SkipMixin"); }
  @Override public void acceptTargets(Set<String> mine, Set<String> others) { log += "targets:" + mine.size() + ":" + mine.contains("net.minecraft.client.Toy") + ";"; }
  @Override public List<String> getMixins() { return List.of("ExtraMixin"); }
  @Override public void preApply(String t, ClassNode c, String m, IMixinInfo i) {}
  @Override public void postApply(String t, ClassNode c, String m, IMixinInfo i) {}
}`,
  "pm/mixin/KeepMixin.java": mixin("KeepMixin", "keep"),
  "pm/mixin/SkipMixin.java": mixin("SkipMixin", "skip"),
  "pm/mixin/ExtraMixin.java": mixin("ExtraMixin", "extra"),
};

const table: HookTable = {
  schema: 1,
  kind: "hooktable",
  baseBuildId: "plugin-test",
  minecraftVersion: "26.2",
  hooks: [{ id: 0, owner: TOY, method: "tick()V", at: "HEAD", cancellable: true }],
  classes: { [TOY]: [] },
};

test("mixin config plugin: runs at load, its getMixins add mixins, shouldApplyMixin turns one down", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "plugin-rt-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "pm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "pluginmod", version: "1.0.0", environment: "client", mixins: ["pluginmod.mixins.json"] }));
  put(join(jarDir, "pluginmod.mixins.json"), JSON.stringify({ required: true, package: "pm.mixin", plugin: "pm.Plugin", client: ["KeepMixin", "SkipMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "pluginmod.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "pluginmod.jar"))), "pluginmod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(rt.list()[0])}`);
  assert.deepEqual(info.hooks, [0]);
  rt.fire(0, new HostRef(TOY, 1, 1), []);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  const log = vm.getStaticField("pm/Plugin", "log") as string;
  assert.match(log, /^onLoad:pm\.mixin;targets:1:true;/);
  assert.ok(log.includes("ask:KeepMixin@net.minecraft.client.Toy;") && log.includes("ask:SkipMixin@net.minecraft.client.Toy;") && log.includes("ask:ExtraMixin@net.minecraft.client.Toy;"), log);
  // KeepMixin and ExtraMixin (added by getMixins) ran; SkipMixin was turned down.
  assert.ok(log.endsWith("keep;extra;") || log.endsWith("extra;keep;"), log);
  assert.ok(!log.includes("skip;"), log);
});

test("addJars: every mod is in before any entrypoint runs (optional integrations see each other)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "batch-rt-"));
  const mk = (id: string, cls: string, src: string) => {
    put(join(dir, id, "src", `${cls}.java`), src);
    execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, id, "out"), join(dir, id, "src", `${cls}.java`)], { stdio: "ignore" });
    put(join(dir, id, "out", "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id, version: "1.0.0", environment: "client", entrypoints: { client: [cls.replace(/\//g, ".")] } }));
    execFileSync("jar", ["--create", "--file", join(dir, `${id}.jar`), "-C", join(dir, id, "out"), "."], { stdio: "ignore" });
    return new Uint8Array(readFileSync(join(dir, `${id}.jar`)));
  };
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  const a = mk("aaa", "ba/A", `package ba; public class A implements net.fabricmc.api.ClientModInitializer { public static String seen; public void onInitializeClient() { seen = "zzz loaded: " + net.fabricmc.loader.api.FabricLoader.getInstance().isModLoaded("zzz"); } }`);
  const z = mk("zzz", "bz/Z", `package bz; public class Z implements net.fabricmc.api.ClientModInitializer { public void onInitializeClient() {} }`);
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const infos = await rt.addJars([
    { bytes: a, fileName: "aaa.jar" },
    { bytes: z, fileName: "zzz.jar" },
  ]);
  assert.deepEqual(infos.map((i) => i.status), ["active", "active"]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("ba/A", "seen"), "zzz loaded: true");
});

test("addJars: a mod's mixin handlers wait for its entrypoints (no strikes from what onInitialize sets up; Bobby, run 49045084209)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "await-rt-"));
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  const src: Record<string, string> = {
    "net/minecraft/client/Toy.java": `package net.minecraft.client; public class Toy { public void tick() {} }`,
    "aw/Mod.java": `package aw; public class Mod implements net.fabricmc.api.ClientModInitializer { public static StringBuilder log; public void onInitializeClient() { log = new StringBuilder("init;"); } }`,
    "aw/mixin/ToyMixin.java": `package aw.mixin;
@org.spongepowered.asm.mixin.Mixin(net.minecraft.client.Toy.class)
public class ToyMixin {
  @org.spongepowered.asm.mixin.injection.Inject(method = "tick", at = @org.spongepowered.asm.mixin.injection.At("HEAD"))
  private void aw$tick(org.spongepowered.asm.mixin.injection.callback.CallbackInfo ci) { aw.Mod.log.append("tick;"); }
}`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "aw"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "awaiter", version: "1.0.0", environment: "client", mixins: ["awaiter.mixins.json"], entrypoints: { client: ["aw.Mod"] } }));
  put(join(jarDir, "awaiter.mixins.json"), JSON.stringify({ required: true, package: "aw.mixin", client: ["ToyMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "awaiter.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const toy = new HostRef(TOY, 1, 1);
  let rt: ModRuntime;
  // The game ticks while the batch is still loading: right after the mod is in, before its entrypoint.
  rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods, onEvent: (e) => void (e.type === "loaded" && rt.fire(0, toy, [])) });
  const [info] = await rt.addJars([{ bytes: new Uint8Array(readFileSync(join(dir, "awaiter.jar"))), fileName: "awaiter.jar" }]);
  assert.equal(info.status, "active", info.reason);
  assert.equal(rt.list()[0].strikes, 0, JSON.stringify(rt.list()[0].errors));
  rt.fire(0, toy, []);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown; str(v: unknown): string } }[] }).mods[0].vm;
  assert.equal(vm.str(vm.getStaticField("aw/Mod", "log")), "init;tick;");
});
