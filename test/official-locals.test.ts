/**
 * Official locals at a site include compiler-made unnamed ones (a for-each loop's iterator), so mods
 * capturing them still line up when the client's patched method has extra locals.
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
import { officialLocalsAt } from "../tools/real/official-locals.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

const LOOP = "net/minecraft/client/Loop";
const M = "run(Ljava/util/List;)I";
const TARGET = "Ljava/util/Objects;hash([Ljava/lang/Object;)I";

test("official locals include a for-each iterator; capture lines it up past the client's extra locals", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "official-locals-"));
  put(join(dir, "src/net/minecraft/client/Loop.java"), `package net.minecraft.client; import java.util.*;
public class Loop { public int run(List<String> xs) { int total = 0; for (String s : xs) { total += s.length(); Objects.hash(s); } return total; } }`);
  put(join(dir, "src/lm/LoopMixin.java"), `package lm;
import java.util.*;
import net.minecraft.client.Loop;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Loop.class)
public class LoopMixin {
  public static String log = "";
  @Inject(method = "${M}", at = @At(value = "INVOKE", target = "${TARGET}"), locals = LocalCapture.CAPTURE_FAILHARD)
  private void lm$cap(List<String> xs, CallbackInfoReturnable<Integer> cir, int total, Iterator<String> it, String s) { log += total + "," + s + "," + (it != null) + ";"; }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-g", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });

  const official = officialLocalsAt(join(dir, "out"), LOOP, M, { at: "INVOKE", target: TARGET, ordinal: 0 });
  assert.deepEqual(official, [
    { slot: 2, name: "total", desc: "I" },
    { slot: 3, name: "", desc: "Ljava/util/Iterator;" },
    { slot: 4, name: "s", desc: "Ljava/lang/String;" },
  ]);

  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "loopmod", version: "1.0.0", environment: "client", mixins: ["loopmod.mixins.json"] }));
  put(join(jarDir, "loopmod.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["LoopMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "loopmod.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  // The client's method has an extra named int first; the iterator is unnamed there too.
  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "official-locals-test",
    minecraftVersion: "26.2",
    hooks: [
      {
        id: 0, owner: LOOP, method: M, at: "INVOKE", target: TARGET, ordinal: 0, targetStatic: true, cancellable: true,
        locals: [{ slot: 1, desc: "Ljava/util/List;", name: "xs" }, { slot: 2, desc: "I", name: "eaglerTicks" }, { slot: 3, desc: "I", name: "total" }, { slot: 4, desc: "Ljava/util/Iterator;" }, { slot: 5, desc: "Ljava/lang/String;", name: "s" }],
        officialLocals: official!,
      },
    ],
    classes: { [LOOP]: [] },
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "loopmod.jar"))), "loopmod.jar");
  assert.equal(info.status, "active", `${info.reason} ${JSON.stringify(rt.list()[0])}`);
  const self = new HostRef(LOOP, 1, 1);
  const xs = new HostRef("java/util/List", 2, 2);
  const it = new HostRef("java/util/Iterator", 3, 3);
  rt.fireCall(0, self, null, [null], [xs], () => 0, [xs, 99, 7, it, "abc"]);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/LoopMixin", "log"), "7,abc,true;");
});
