import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseClass } from "../src/classfile.ts";
import { Interp, mixinView } from "../src/runtime/interp.ts";
import { readMixin as readMixinClass } from "../src/mixin.ts";
import { HostRef } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const root = fileURLToPath(new URL("..", import.meta.url));
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

test("accessor on a game object typed as Object in mod code: the field's owner is the mixin target (AttributeFix's RangedAttribute.maxValue, run 47565209156)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "accessor-owner-"));
  put(join(dir, "src/game/Ranged.java"), "package game; public class Ranged { public double maxValue; }");
  put(join(dir, "src/mod/RangedAccessor.java"), `package mod;
@org.spongepowered.asm.mixin.Mixin(game.Ranged.class)
public interface RangedAccessor {
  @org.spongepowered.asm.mixin.gen.Accessor("maxValue") void lm$setMax(double v);
  @org.spongepowered.asm.mixin.gen.Accessor("maxValue") double lm$getMax();
}`);
  put(join(dir, "src/mod/Fix.java"), "package mod; public class Fix { public static double apply(Object attr) { ((RangedAccessor) attr).lm$setMax(1000000.0); return ((RangedAccessor) attr).lm$getMax(); } }");
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const owners: string[] = [];
  let stored = 0;
  const vm = new Interp({
    invoke: () => {
      throw new Error("no methods");
    },
    getField: (owner) => (owners.push(`get ${owner}`), stored),
    setField: (owner, _n, _d, _s, v) => (owners.push(`set ${owner}`), (stored = Number(v))),
  });
  for (const f of files(join(dir, "out/mod"), ".class")) if (!f.endsWith("RangedAccessor.class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.addMixin(mixinView(readMixinClass(parseClass(new Uint8Array(readFileSync(join(dir, "out/mod/RangedAccessor.class")))))!));
  // The attribute reached mod code from a generic collection: the page knows it only as an Object.
  const attr = new HostRef("java/lang/Object", 5, 5);
  assert.equal(vm.call("mod/Fix", "apply", "(Ljava/lang/Object;)D", undefined, [attr]), 1000000);
  assert.deepEqual(owners, ["set game/Ranged", "get game/Ranged"]);
});
