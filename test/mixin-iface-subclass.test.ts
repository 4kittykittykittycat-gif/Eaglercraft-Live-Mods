/**
 * A method a mixin adds to a game class (through an interface it puts on it) answers on game objects
 * of subclasses too: Entity Culling's Cullable sits on Entity and is called on players and mobs
 * (run 47446899180: "game method Cullable.setShouldEntityAppearGlowing is not exposed").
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

const ENTITY = "net/minecraft/world/entity/Entity";
const PLAYER = "net/minecraft/world/entity/player/Player";

test("a mixin-added interface method answers on a game subclass of the mixin's target", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "mixin-iface-"));
  put(join(dir, "src/net/minecraft/world/entity/Entity.java"), `package net.minecraft.world.entity; public class Entity { public void tick() {} }`);
  put(join(dir, "src/net/minecraft/world/entity/player/Player.java"), `package net.minecraft.world.entity.player; public class Player extends net.minecraft.world.entity.Entity {}`);
  put(join(dir, "src/lm/Cullable.java"), `package lm; public interface Cullable { void setGlow(boolean b); boolean glow(); default String state() { return glow() ? "glow" : "dim"; } }`);
  put(join(dir, "src/lm/EntityMixin.java"), `package lm;
import net.minecraft.world.entity.Entity;
import org.spongepowered.asm.mixin.*;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Entity.class)
public class EntityMixin implements Cullable {
  @Unique private boolean lm$glow;
  public void setGlow(boolean b) { lm$glow = b; }
  public boolean glow() { return lm$glow; }
  @Inject(method = "tick", at = @At("HEAD")) private void lm$tick(CallbackInfo ci) {}
}`);
  put(join(dir, "src/lm/Use.java"), `package lm;
public class Use { public static String run(Object e) { ((Cullable) e).setGlow(true); return ((Cullable) e).state() + "," + ((Cullable) e).glow(); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "cull", version: "1.0.0", environment: "client", mixins: ["cull.mixins.json"] }));
  put(join(jarDir, "cull.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["EntityMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "cull.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const table: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "mixin-iface-test", minecraftVersion: "26.2", hooks: [{ id: 0, owner: ENTITY, method: "tick()V", at: "HEAD" }], classes: { [ENTITY]: [] } };
  const reached: string[] = [];
  const no = (owner: string, name: string) => {
    reached.push(`${owner}.${name}`);
    throw new HostError("UNSUPPORTED", `${owner}.${name} reached the game`);
  };
  const rt = new ModRuntime({
    table,
    bridge: { invoke: no, getField: no, setField: no, isInstance: (r: HostRef, cls: string) => r.cls === cls || (r.cls === PLAYER && cls === ENTITY) },
    minecraftVersion: "26.2",
    providedMods: ENV.providedMods,
  });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "cull.jar"))), "cull.jar");
  assert.equal(info.status, "active", `${info.reason}`);
  const vm = (rt as unknown as { mods: { vm: { call(c: string, n: string, d: string, self: unknown, a: unknown[]): unknown } }[] }).mods[0].vm;
  const player = new HostRef(PLAYER, 5, 5);
  assert.equal(vm.call("lm/Use", "run", "(Ljava/lang/Object;)Ljava/lang/String;", undefined, [player]), "glow,true");
  assert.deepEqual(reached, []);
});
