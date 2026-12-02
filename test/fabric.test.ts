import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ModRuntime } from "../src/runtime/runtime.ts";
import { HandleRefs, handleBridge } from "../src/runtime/handles.ts";
import { FABRIC_PROVIDED } from "../src/runtime/fabric.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { scanBytes, CAPS_LIVE } from "../src/scan.ts";

const MC = "net/minecraft/client/Minecraft";
const table: HookTable = {
  schema: 1,
  kind: "hooktable",
  baseBuildId: "fabric-test",
  minecraftVersion: "26.2",
  hooks: [
    { id: 0, owner: MC, method: "tick()V", at: "HEAD", cancellable: true },
    { id: 1, owner: MC, method: "tick()V", at: "TAIL" },
  ],
  classes: { [MC]: [] },
};
const provided = new Map(Object.entries({ fabricloader: "0.19.3", java: "25", minecraft: "26.2", ...FABRIC_PROVIDED }));
const jar = new Uint8Array(readFileSync(new URL("./fixtures/jars/fabric.jar", import.meta.url)));

test("Fabric API live: loader basics, own events, CLIENT_STARTED, client tick events fired from game hooks", async () => {
  const refs = new HandleRefs();
  let active: number[] = [];
  const rt = new ModRuntime({
    table,
    bridge: handleBridge({ methods: {} }, refs),
    minecraftVersion: "26.2",
    providedMods: provided,
    minecraft: () => refs.ref(MC, 1),
    onHooksChanged: (a) => (active = [...a].sort()),
  });
  const info = await rt.addJar(jar, "fabric.jar");
  assert.equal(info.verdict, "WORKS", info.reason);
  assert.equal(info.status, "active", info.reason);
  assert.deepEqual(info.hooks, [], "no mixins: everything comes from Fabric events");
  assert.deepEqual(active, [0, 1], "tick hooks switched on because the mod listens to tick events");
  const mc = refs.ref(MC, 1);
  for (let i = 0; i < 10; i++) {
    rt.fire(0, mc, []);
    rt.fire(1, mc, []);
  }
  const log = rt.list()[0].log;
  assert.deepEqual(log, [
    "loader: fabric-api=true jei=false client=true dev=false",
    "started, client present",
    "ping A hello",
    "ping B hello",
    "end ticks 5 starts 5",
    "end ticks 10 starts 10",
  ]);
  // Disabling the mod switches the hooks back off.
  rt.setEnabled("fabricmod", false);
  assert.deepEqual(active, []);
});

test("Fabric API live: without Fabric API provided the mod is a missing dependency; unsupported parts are flagged", async () => {
  const noFabric = await scanBytes(jar, "fabric.jar", { minecraftVersion: "26.2", caps: CAPS_LIVE, providedMods: new Map([["fabricloader", "0.19.3"], ["minecraft", "26.2"]]) });
  assert.ok(noFabric.findings.some((f) => f.rule === "MISSING_DEPENDENCY"));
  const withFabric = await scanBytes(jar, "fabric.jar", { minecraftVersion: "26.2", caps: CAPS_LIVE, providedMods: provided });
  assert.ok(!withFabric.findings.some((f) => f.rule === "FABRIC_API_MEMBER" || f.rule === "MISSING_DEPENDENCY"), JSON.stringify(withFabric.findings));
});
