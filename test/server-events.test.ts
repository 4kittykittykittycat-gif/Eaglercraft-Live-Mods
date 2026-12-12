/**
 * Server events (TASKS-90 #7): in the integrated server's worker (side "server") a mod's main
 * entrypoint registers ServerTickEvents / ServerLifecycleEvents listeners, and the server's own hooks
 * (woven post-link: tools/real/weave-hooks.ts requests them) fire them.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ModRuntime } from "../src/runtime/runtime.ts";
import { builtinEventHooks } from "../src/runtime/fabric.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { HostError, HostRef } from "../src/runtime/values.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const SERVER = "net/minecraft/server/MinecraftServer";
const INTEGRATED = "net/minecraft/client/server/IntegratedServer";

test("server events: the built-in event hooks the post-link weave always requests include the server's tick and lifecycle", () => {
  const hooks = builtinEventHooks().map((h) => `${h.owner}.${h.method}@${h.at}`);
  for (const k of [`${SERVER}.tickServer@HEAD`, `${SERVER}.tickServer@TAIL`, "net/minecraft/server/level/ServerLevel.tick@TAIL", `${INTEGRATED}.initServer@TAIL`, `${SERVER}.stopServer@HEAD`]) assert.ok(hooks.includes(k), k);
});

test("server events: ServerTickEvents and ServerLifecycleEvents listeners fire from the server's hooks in the worker", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "server-events-"));
  put(
    join(dir, "src/lm/S.java"),
    `package lm;
import net.fabricmc.api.ModInitializer;
import net.fabricmc.fabric.api.event.lifecycle.v1.*;
public class S implements ModInitializer {
  static int ticks;
  public void onInitialize() {
    ServerLifecycleEvents.SERVER_STARTED.register(s -> System.out.println("started"));
    ServerTickEvents.END_SERVER_TICK.register(s -> { if (++ticks % 2 == 0) System.out.println("ticks " + ticks); });
    ServerLifecycleEvents.SERVER_STOPPING.register(s -> System.out.println("stopping after " + ticks));
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), join(dir, "src/lm/S.java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "srvev", version: "1.0.0", entrypoints: { main: ["lm.S"] }, depends: { "fabric-api": "*" } }));
  execFileSync("jar", ["--create", "--file", join(dir, "srvev.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  const table: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "server-events-test",
    minecraftVersion: "26.2",
    hooks: [
      { id: 1, owner: SERVER, method: "tickServer(Ljava/util/function/BooleanSupplier;)V", at: "TAIL" },
      { id: 2, owner: INTEGRATED, method: "initServer()Z", at: "TAIL" },
      { id: 3, owner: SERVER, method: "stopServer()V", at: "HEAD" },
    ],
    classes: {},
  };
  const no = () => {
    throw new HostError("UNSUPPORTED", "no game");
  };
  const rt = new ModRuntime({ table, bridge: { invoke: no, getField: no, setField: no }, minecraftVersion: "26.2", providedMods: ENV.providedMods, side: "server" });
  const [info] = await rt.addJars([{ bytes: new Uint8Array(readFileSync(join(dir, "srvev.jar"))), fileName: "srvev.jar" }]);
  assert.equal(info.status, "active", info.reason);
  assert.ok(rt.activeHooks().has(1) && rt.activeHooks().has(2) && rt.activeHooks().has(3), "the hooks with listeners are switched on");
  const server = new HostRef(INTEGRATED, 1, 1);
  rt.fire(2, server, [], 1);
  for (let i = 0; i < 4; i++) rt.fire(1, server, [null]);
  rt.fire(3, server, []);
  const log = rt.list()[0].log.filter((l) => !l.startsWith("["));
  assert.deepEqual(log, ["started", "ticks 2", "ticks 4", "stopping after 4"]);
});
