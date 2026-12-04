/**
 * Mod Menu settings screens: a mod has one only if its Mod Menu entrypoint overrides
 * getModConfigScreenFactory. JamLib implements only getProvidedConfigScreenFactories (screens for
 * other mods), so "open its settings" opened nothing in run 47264063504 (HANDOFF §8.6).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { ModRuntime } from "../src/runtime/runtime.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { HostError } from "../src/runtime/values.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

function jar(dir: string, id: string, api: string): Uint8Array {
  const src = join(dir, id, "src");
  put(join(src, "net/minecraft/client/gui/screens/Screen.java"), "package net.minecraft.client.gui.screens; public class Screen {}");
  put(join(src, "com/terraformersmc/modmenu/api/ConfigScreenFactory.java"), "package com.terraformersmc.modmenu.api; public interface ConfigScreenFactory<S extends net.minecraft.client.gui.screens.Screen> { S create(net.minecraft.client.gui.screens.Screen parent); }");
  put(join(src, "com/terraformersmc/modmenu/api/ModMenuApi.java"), "package com.terraformersmc.modmenu.api; public interface ModMenuApi { default ConfigScreenFactory<?> getModConfigScreenFactory() { return p -> null; } default java.util.Map<String, ConfigScreenFactory<?>> getProvidedConfigScreenFactories() { return java.util.Map.of(); } }");
  put(join(src, `lm/${id}/Api.java`), `package lm.${id};\nimport com.terraformersmc.modmenu.api.*;\n${api}`);
  const out = join(dir, id, "out");
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", out, ...files(src, ".java")], { stdio: "ignore" });
  const jarDir = join(dir, id, "jar");
  for (const f of files(join(out, "lm"), ".class")) put(join(jarDir, relative(out, f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id, version: "1.0.0", environment: "client", entrypoints: { modmenu: [`lm.${id}.Api`] } }));
  execFileSync("jar", ["--create", "--file", join(dir, `${id}.jar`), "-C", jarDir, "."], { stdio: "ignore" });
  return new Uint8Array(readFileSync(join(dir, `${id}.jar`)));
}

test("Mod Menu: a settings screen only for mods that override getModConfigScreenFactory (JamLib has none of its own)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "modmenu-"));
  const table: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "modmenu-test", minecraftVersion: "26.2", hooks: [], classes: {} };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: new Map([...ENV.providedMods, ["modmenu", "17.0.0"]]) });
  const own = await rt.addJar(jar(dir, "withscreen", "public class Api implements ModMenuApi { public ConfigScreenFactory<?> getModConfigScreenFactory() { return p -> null; } }"), "withscreen.jar");
  const lib = await rt.addJar(jar(dir, "provider", "public class Api implements ModMenuApi { public java.util.Map<String, ConfigScreenFactory<?>> getProvidedConfigScreenFactories() { return java.util.Map.of(); } }"), "provider.jar");
  assert.equal(own.status, "active", own.reason);
  assert.equal(lib.status, "active", lib.reason);
  assert.equal(rt.hasConfigScreen("withscreen"), true);
  assert.equal(rt.hasConfigScreen("provider"), false);
});
