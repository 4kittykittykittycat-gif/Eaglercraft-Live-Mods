import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ModRuntime } from "../src/runtime/runtime.ts";
import { HandleRefs, handleBridge } from "../src/runtime/handles.ts";
import { FABRIC_PROVIDED } from "../src/runtime/fabric.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { scanBytes, CAPS_LIVE } from "../src/scan.ts";
import { javaAvailable } from "./helpers.ts";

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

test("Fabric Loader live: dependency order, mod metadata, own entrypoints, config files in the virtual mod storage", async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const fx = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/jars/${n}.jar`, import.meta.url)));
  const vfs = new Vfs();
  const saved: string[] = [];
  vfs.onChange = (p, d) => saved.push(`${p}:${d ? d.length : "deleted"}`);
  const make = () => new ModRuntime({ table, bridge: handleBridge({ methods: {} }, new HandleRefs()), minecraftVersion: "26.2", providedMods: provided, vfs });

  // The mod comes before the library it needs: it waits, then loads by itself.
  const rt = make();
  const first = await rt.addJar(fx("loader"), "loader.jar");
  assert.equal(first.status, "rejected");
  assert.match(first.reason, /requires mod "deplib".*loads by itself/);
  const lib = await rt.addJar(fx("deplib"), "deplib.jar");
  assert.equal(lib.status, "active", lib.reason);
  const mod = rt.list().find((m) => m.id === "loadermod")!;
  assert.equal(mod.status, "active", mod.reason);
  assert.equal(rt.list().filter((m) => m.id === "loadermod").length, 1, "the waiting record is replaced, not duplicated");
  assert.equal(mod.strikes, 0, mod.errors.join("\n"));
  assert.deepEqual(mod.log, [
    "[loader] meta: Loader Test Mod 2.3.1 by Ada;Grace; missing=false",
    `[loader] deplib loaded: true, mods: ${provided.size + 2}`,
    "[loader] entrypoint from loadermod: plugin says hi",
    "[loader] config /config/loadermod.json starts=1",
    "INFO config has 1 start(s) in loadermod.json",
    "WARN careful (java.lang.IllegalStateException: boom)",
    "WARN warned 1 x",
    "[loader] notes: first|second| exists=true dir=true",
    "[loader] escape: /etc/passwd exists=false",
    "[loader] missing file: NoSuchFileException",
  ]);
  assert.equal(new TextDecoder().decode(vfs.files.get("/config/loadermod.json")), '{"starts": 1}');
  assert.equal(new TextDecoder().decode(vfs.files.get("/config/loadermod/notes.txt")), "first\nsecond");
  assert.ok(saved.includes("/config/loadermod.json:13"));

  // Next start (same storage): the config file is read back.
  const rt2 = make();
  await rt2.addJar(fx("deplib"), "deplib.jar");
  await rt2.addJar(fx("loader"), "loader.jar");
  const again = rt2.list().find((m) => m.id === "loadermod")!;
  assert.ok(again.log.includes("[loader] config /config/loadermod.json starts=2"), JSON.stringify({ log: again.log, errors: again.errors, status: again.status, reason: again.reason }));
});

test("virtual mod storage: limits are IOExceptions, paths stay inside", async () => {
  const { Vfs, VFS_LIMITS, normPath } = await import("../src/runtime/vfs.ts");
  assert.equal(normPath("../../a/./b/../c"), "/a/c");
  assert.equal(normPath("C:\\\\Windows\\\\x"), "/C:/Windows/x");
  const v = new Vfs();
  assert.equal(v.write("/config/big", new Uint8Array(VFS_LIMITS.fileBytes + 1)), `/config/big: file too large for mod storage (max ${VFS_LIMITS.fileBytes} bytes)`);
  for (let i = 0; i < 8; i++) assert.equal(v.write(`/f${i}`, new Uint8Array(VFS_LIMITS.fileBytes)), null);
  assert.equal(v.write("/one-more", new Uint8Array(1)), "mod storage is full");
  assert.equal(v.write("/config", new Uint8Array(1)), "/config is a directory");
});

test("Fabric API live: ItemTooltipCallback fires after ItemStack.getTooltipLines; mods add lines to the game's own list", async () => {
  const IS = "net/minecraft/world/item/ItemStack";
  const C = "net/minecraft/network/chat/Component";
  const F = "net/minecraft/world/item/TooltipFlag";
  const getTooltipLines = "getTooltipLines(Lnet/minecraft/world/item/Item$TooltipContext;Lnet/minecraft/world/entity/player/Player;Lnet/minecraft/world/item/TooltipFlag;)Ljava/util/List;";
  const ttable: HookTable = {
    schema: 1,
    kind: "hooktable",
    baseBuildId: "tooltip-test",
    minecraftVersion: "26.2",
    hooks: [{ id: 0, owner: IS, method: getTooltipLines, at: "RETURN" }],
    classes: { [IS]: ["isDamageableItem()Z", "getMaxDamage()I", "getDamageValue()I", getTooltipLines], [C]: [`literal(Ljava/lang/String;)L${C};`], [F]: ["isAdvanced()Z"] },
  };
  // The game side: handles -> objects.
  const objs = new Map<number, unknown>();
  let next = 100;
  const stack = { damageable: true, max: 250, damage: 40 };
  const lines: string[] = ["Diamond Pickaxe"];
  const flag = { advanced: true };
  objs.set(1, stack);
  objs.set(2, flag);
  objs.set(3, lines);
  const methods: Record<string, (self: number, args: unknown[]) => unknown> = {
    [`${IS}.isDamageableItem()Z`]: (s) => ((objs.get(s) as typeof stack).damageable ? 1 : 0),
    [`${IS}.getMaxDamage()I`]: (s) => (objs.get(s) as typeof stack).max,
    [`${IS}.getDamageValue()I`]: (s) => (objs.get(s) as typeof stack).damage,
    [`${C}.literal(Ljava/lang/String;)L${C};`]: (_s, [text]) => (objs.set(++next, String(text)), next),
    [`${F}.isAdvanced()Z`]: (s) => ((objs.get(s) as typeof flag).advanced ? 1 : 0),
    "java/util/List.add(Ljava/lang/Object;)Z": (s, [h]) => ((objs.get(s) as string[]).push(objs.get(h as number) as string), 1),
    "java/util/List.add(ILjava/lang/Object;)V": (s, [i, h]) => void (objs.get(s) as string[]).splice(i as number, 0, objs.get(h as number) as string),
  };
  const refs = new HandleRefs();
  let active: number[] = [];
  const rt = new ModRuntime({ table: ttable, bridge: handleBridge({ methods }, refs), minecraftVersion: "26.2", providedMods: provided, onHooksChanged: (a) => (active = [...a]) });
  const info = await rt.addJar(new Uint8Array(readFileSync(new URL("./fixtures/jars/tooltip.jar", import.meta.url))), "tooltip.jar");
  assert.equal(info.status, "active", info.reason);
  assert.deepEqual(active, [0], "the tooltip hook is switched on for the listener");
  rt.fire(0, refs.ref(IS, 1), [null, null, refs.ref(F, 2)], refs.ref("java/util/List", 3));
  assert.deepEqual(rt.list()[0].errors, []);
  assert.deepEqual(lines, ["Diamond Pickaxe", "(advanced)", "Durability: 210 / 250"]);
});

test("library mods: a mod calls another loaded mod's classes (shared statics, callbacks); missing optional integrations are a limit", async () => {
  const fx = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/jars/${n}.jar`, import.meta.url)));
  const rt = new ModRuntime({ table, bridge: handleBridge({ methods: {} }, new HandleRefs()), minecraftVersion: "26.2", providedMods: provided });
  // The user first: it waits for its library, then loads by itself.
  const user = await rt.addJar(fx("apiuser"), "apiuser.jar");
  assert.equal(user.status, "rejected");
  const lib = await rt.addJar(fx("apilib"), "apilib.jar");
  assert.equal(lib.status, "active", lib.reason);
  const u = rt.list().find((m) => m.id === "apiuser")!;
  assert.equal(u.status, "active", u.reason);
  assert.equal(u.verdict, "WORKS", u.reason);
  assert.deepEqual(u.errors, []);
  assert.deepEqual(u.log, ["[apiuser] hi user (1) hi again (2) names=[user, again] calls=2", "[apiuser] fired: got event"]);
  // Optional integration with a mod that isn't there: runs, with a limit in its verdict.
  const opt = await rt.addJar(fx("optuser"), "optuser.jar");
  assert.equal(opt.status, "active", opt.reason);
  assert.equal(opt.verdict, "WORKS_WITH_LIMITS");
  assert.ok(rt.report("optuser")!.findings.some((f) => f.rule === "OTHER_MOD_CLASSES" && f.message.includes("com.example.absent.Thing")));
  assert.deepEqual(rt.list().find((m) => m.id === "optuser")!.log, ["[optuser] absent mod not loaded, integration off"]);
});

test("commons-lang / commons-io parts mods use are provided by the class library (the libraries aren't bridged)", async () => {
  const rt = new ModRuntime({ table, bridge: handleBridge({ methods: {} }, new HandleRefs()), minecraftVersion: "26.2", providedMods: provided });
  const info = await rt.addJar(new Uint8Array(readFileSync(new URL("./fixtures/jars/commonsmod.jar", import.meta.url))), "commonsmod.jar");
  assert.equal(info.verdict, "WORKS", info.reason);
  assert.equal(info.status, "active", info.reason);
  const m = rt.list()[0];
  assert.deepEqual(m.errors, []);
  assert.deepEqual(m.log, ["[commons] 007|ab  |xyxy|true|true|true|'q'|true|Steve|c|2|2.5|k3|set|gz|dir/file"]);
});

test("a dependency on a Fabric API module (fabric-resource-loader-v0) is met by Fabric API; separate fabric-* libraries aren't", { skip: !javaAvailable() && "no java on PATH" }, async () => {
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { execFileSync } = await import("node:child_process");
  const dir = mkdtempSync(join(tmpdir(), "fabmod-"));
  writeFileSync(join(dir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "moddep", version: "1.0.0", depends: { "fabric-resource-loader-v0": ">=3.0.0", "fabric-api-base": "*", "fabric-permissions-api-v0": "*" } }));
  execFileSync("jar", ["--create", "--file", join(dir, "m.jar"), "-C", dir, "fabric.mod.json"], { stdio: "ignore" });
  const r = await scanBytes(new Uint8Array(readFileSync(join(dir, "m.jar"))), "m.jar", { minecraftVersion: "26.2", caps: CAPS_LIVE, providedMods: provided });
  const missing = r.findings.filter((f) => f.rule === "MISSING_DEPENDENCY").map((f) => f.message);
  assert.deepEqual(missing, ['requires mod "fabric-permissions-api-v0" which this client does not provide']);
  assert.ok(!r.findings.some((f) => f.rule === "DEPENDENCY_VERSION"), JSON.stringify(r.findings));
});

test("FabricParticleTypes.simple() makes a real game particle type (Falling Leaves, Particle Rain)", async () => {
  const { fabricInvokeStatic } = await import("../src/runtime/fabric.ts");
  const made: unknown[][] = [];
  const vm = {
    newGameObject: (owner: string, desc: string, args: unknown[]) => (made.push([owner, desc, ...args]), { game: owner }),
  } as unknown as Parameters<typeof fabricInvokeStatic>[4];
  const t = fabricInvokeStatic("net/fabricmc/fabric/api/particle/v1/FabricParticleTypes", "simple", "()Lnet/minecraft/core/particles/SimpleParticleType;", [], vm);
  assert.deepEqual(t, { game: "net/minecraft/core/particles/SimpleParticleType" });
  assert.deepEqual(made, [["net/minecraft/core/particles/SimpleParticleType", "(Z)V", 0]]);
  fabricInvokeStatic("net/fabricmc/fabric/api/particle/v1/FabricParticleTypes", "simple", "(Z)Lnet/minecraft/core/particles/SimpleParticleType;", [1], vm);
  assert.deepEqual(made[1], ["net/minecraft/core/particles/SimpleParticleType", "(Z)V", 1]);
});

test("No-effect Fabric calls: the stand-in passes a cast to the type they return; Event.DEFAULT_PHASE is a real Identifier (Balm)", async () => {
  const { fabricInvokeStatic, fabricInstanceOf, fabricGetStatic } = await import("../src/runtime/fabric.ts");
  const id = { game: "fabric:default" };
  const vm = { invokeStaticGame: (o: string, n: string, _d: string, a: unknown[]) => (o === "net/minecraft/resources/Identifier" && n === "fromNamespaceAndPath" && a.join(":") === "fabric:default" ? id : null) } as unknown as Parameters<typeof fabricInvokeStatic>[4];
  const look = fabricInvokeStatic("net/fabricmc/fabric/api/lookup/v1/block/BlockApiLookup", "get", "(Lnet/minecraft/resources/Identifier;Ljava/lang/Class;Ljava/lang/Class;)Lnet/fabricmc/fabric/api/lookup/v1/block/BlockApiLookup;", [null, null, null], vm);
  assert.equal(fabricInstanceOf(look, "net/fabricmc/fabric/api/lookup/v1/block/BlockApiLookup"), true);
  assert.equal(fabricGetStatic("net/fabricmc/fabric/api/event/Event", "DEFAULT_PHASE", vm), id);
});

test("FabricParticleTypes.complex() / no exported constructor: a vanilla particle type stands in (Falling Leaves)", async () => {
  const { fabricInvokeStatic } = await import("../src/runtime/fabric.ts");
  const cherry = { game: "cherry" };
  const vm = {
    newGameObject: () => {
      throw new Error("not exported");
    },
    getGameField: (owner: string, name: string) => (owner === "net/minecraft/core/particles/ParticleTypes" && name === "CHERRY_LEAVES" ? cherry : null),
  } as unknown as Parameters<typeof fabricInvokeStatic>[4];
  const t = fabricInvokeStatic("net/fabricmc/fabric/api/particle/v1/FabricParticleTypes", "complex", "(Lcom/mojang/serialization/MapCodec;Lnet/minecraft/network/codec/StreamCodec;)Lnet/minecraft/core/particles/ParticleType;", [null, null], vm);
  assert.equal(t, cherry);
});

test("Fabric Loader live: a mod waiting for a library is retried only once that library is in", async () => {
  const fx = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/jars/${n}.jar`, import.meta.url)));
  const rejected: string[] = [];
  const rt = new ModRuntime({
    table,
    bridge: handleBridge({ methods: {} }, new HandleRefs()),
    minecraftVersion: "26.2",
    providedMods: provided,
    onEvent: (e) => e.type === "rejected" && rejected.push(e.mod),
  });
  assert.equal((await rt.addJar(fx("loader"), "loader.jar")).status, "rejected");
  assert.deepEqual(rejected, ["loadermod"]);
  // An unrelated mod loading does not re-scan the waiting one (that cost minutes in the server worker).
  assert.equal((await rt.addJar(jar, "fabric.jar")).status, "active");
  assert.deepEqual(rejected, ["loadermod"], "not retried for an unrelated mod");
  // Its library arrives: now it loads by itself.
  assert.equal((await rt.addJar(fx("deplib"), "deplib.jar")).status, "active");
  assert.equal(rt.list().find((m) => m.id === "loadermod")?.status, "active");
});

test("runtime: one record per mod id; a jar loaded again after a rejection replaces the rejected record", async () => {
  const fx = (n: string) => new Uint8Array(readFileSync(new URL(`./fixtures/jars/${n}.jar`, import.meta.url)));
  const rt = new ModRuntime({ table, bridge: handleBridge({ methods: {} }, new HandleRefs()), minecraftVersion: "26.2", providedMods: provided });
  assert.equal((await rt.addJar(fx("loader"), "loader.jar")).status, "rejected");
  assert.equal((await rt.addJar(fx("loader"), "loader.jar")).status, "rejected", "still waiting");
  assert.equal(rt.list().filter((m) => m.id === "loadermod").length, 1, "rejected twice: one record");
  await rt.addJar(fx("deplib"), "deplib.jar");
  assert.deepEqual(rt.list().filter((m) => m.id === "loadermod").map((m) => m.status), ["active"]);
});

test("Fabric Loader live: a dependency on another mod's \"provides\" id is met by that mod (Balm provides balm-fabric)", async () => {
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const dir = mkdtempSync(join(tmpdir(), "provides-"));
  const jarOf = (id: string, extra: object) => {
    const d = join(dir, id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id, version: "1.0.0", environment: "client", ...extra }));
    execFileSync("jar", ["--create", "--file", join(dir, `${id}.jar`), "-C", d, "."], { stdio: "ignore" });
    return new Uint8Array(readFileSync(join(dir, `${id}.jar`)));
  };
  const user = jarOf("defaultoptions", { depends: { "balm-fabric": "*" } });
  const lib = jarOf("balm", { provides: ["balm-fabric"] });
  const rt = new ModRuntime({ table, bridge: handleBridge({ methods: {} }, new HandleRefs()), minecraftVersion: "26.2", providedMods: provided });
  assert.equal((await rt.addJar(user, "defaultoptions.jar")).status, "rejected", "balm isn't there yet");
  assert.equal((await rt.addJar(lib, "balm.jar")).status, "active");
  assert.equal(rt.list().find((m) => m.id === "defaultoptions")?.status, "active", "balm-fabric is balm");
});

test("runtime: a changed constant keeps the game's numeric kind (a long stays a BigInt: no Wasm TypeError)", async () => {
  const { sameKind } = await import("../src/runtime/runtime.ts");
  assert.equal(sameKind(2097152n, -1), -1n);
  assert.equal(sameKind(5, 7n), 7);
  assert.equal(sameKind(3n, null), 3n);
  assert.equal(sameKind("a", "b"), "b");
  assert.equal(sameKind(1.5, 2.5), 2.5);
});

test("Entrypoints run with the built-in registries open (frozen cleared, intrusive holders given back), closed after", async () => {
  const refs = new HandleRefs();
  const base = handleBridge({ methods: {} }, refs);
  const REG = "net/minecraft/core/MappedRegistry";
  const items = refs.ref(REG, 7);
  const state: { frozen: number; holders: unknown } = { frozen: 1, holders: null };
  const log: string[] = [];
  const bridge = Object.assign(Object.create(base), {
    getField(owner: string, name: string, desc: string, self: unknown) {
      if (owner === "net/minecraft/core/registries/BuiltInRegistries") {
        if (name === "ITEM" && desc === "Lnet/minecraft/core/DefaultedRegistry;") return items;
        throw new Error(`no ${name} in this test`);
      }
      if (owner === REG && name === "frozen") return state.frozen;
      if (owner === REG && name === "unregisteredIntrusiveHolders") return state.holders;
      return base.getField(owner, name, desc, self as never);
    },
    setField(owner: string, name: string, _desc: string, _self: unknown, value: unknown) {
      if (owner !== REG) throw new Error(`set ${owner}.${name}`);
      log.push(`${name}=${value === null ? "null" : typeof value === "number" ? value : "map"}`);
      if (name === "frozen") state.frozen = value as number;
      else state.holders = value;
    },
    invoke(owner: string, name: string, desc: string, self: unknown, args: unknown[]) {
      if (owner === "com/google/common/collect/Maps" && name === "newHashMap") return refs.ref("java/util/HashMap", 9);
      if (name === "size") return 0;
      return base.invoke(owner, name, desc, self as never, args);
    },
  });
  const rt = new ModRuntime({ table, bridge, minecraftVersion: "26.2", providedMods: provided, minecraft: () => refs.ref(MC, 1) });
  const info = await rt.addJar(jar, "fabric.jar");
  assert.equal(info.status, "active", info.reason);
  // Each entrypoint: holders map + unfreeze, then refreeze + map dropped (empty).
  assert.deepEqual(log.slice(0, 4), ["unregisteredIntrusiveHolders=map", "frozen=0", "frozen=1", "unregisteredIntrusiveHolders=null"]);
  assert.equal(state.frozen, 1);
  assert.equal(state.holders, null);
  const off = new ModRuntime({ table, bridge, minecraftVersion: "26.2", providedMods: provided, minecraft: () => refs.ref(MC, 1), liveRegistries: false });
  log.length = 0;
  await off.addJar(jar, "fabric2.jar");
  assert.deepEqual(log, [], "liveRegistries: false leaves them alone");
});

test("FabricBlockEntityTypeBuilder.create(...).build() makes the game's BlockEntityType; its factory calls the mod's (Easy Magic, run 49045084209)", async () => {
  const { fabricInvokeStatic, fabricInvokeVirtual } = await import("../src/runtime/fabric.ts");
  const { JArray, HostRef } = await import("../src/runtime/values.ts");
  const made: unknown[][] = [];
  const calls: unknown[][] = [];
  const BLOCK = "net/minecraft/world/level/block/Block";
  const table = new HostRef(BLOCK, 1, 1), table2 = { host: new HostRef(BLOCK, 2, 2) }, modOnly = { host: null };
  const be = new HostRef("net/minecraft/world/level/block/entity/BlockEntity", 3, 3);
  let next: unknown = be;
  const vm = {
    invokeStaticGame: (o: string, n: string, _d: string, a: unknown[]) => (o === "com/google/common/collect/ImmutableSet" && n === "copyOf" ? { set: Array.from((a[0] as InstanceType<typeof JArray>).data as ArrayLike<unknown>) } : null),
    newGameObject: (owner: string, desc: string, args: unknown[]) => (made.push([owner, desc, ...args]), { game: owner }),
    callLambda: (fn: unknown, a: unknown[]) => (calls.push([fn, ...a]), next),
  } as unknown as Parameters<typeof fabricInvokeStatic>[4];
  const B = "net/fabricmc/fabric/api/object/builder/v1/block/entity/FabricBlockEntityTypeBuilder";
  const builder = fabricInvokeStatic(B, "create", `(L${B}$Factory;[Lnet/minecraft/world/level/block/Block;)L${B};`, ["factory", new JArray("[Lnet/minecraft/world/level/block/Block;", [table, modOnly])], vm);
  fabricInvokeVirtual(builder, "addBlock", "(Lnet/minecraft/world/level/block/Block;)L" + B + ";", [table2], vm);
  const t = fabricInvokeVirtual(builder, "build", "()Lnet/minecraft/world/level/block/entity/BlockEntityType;", [], vm);
  assert.deepEqual(t, { game: "net/minecraft/world/level/block/entity/BlockEntityType" });
  const [owner, desc, supplier, blocks] = made[0] as [string, string, { f: (a: unknown[]) => unknown }, unknown];
  assert.equal(owner, "net/minecraft/world/level/block/entity/BlockEntityType");
  assert.equal(desc, "(Lnet/minecraft/world/level/block/entity/BlockEntityType$BlockEntitySupplier;Ljava/util/Set;)V");
  assert.deepEqual(blocks, { set: [table, table2] }, "a block only the mod holds stays out of the game's set (run 49198757832 shard 8)");
  assert.equal(supplier.f(["pos", "state"]), be);
  assert.deepEqual(calls, [["factory", "pos", "state"]]);
  next = { host: null };
  assert.equal(supplier.f(["pos", "state"]), null, "a block entity the game can't hold is no block entity");
  const onlyMod = fabricInvokeStatic(B, "create", `(L${B}$Factory;[Lnet/minecraft/world/level/block/Block;)L${B};`, ["factory", new JArray("[Lnet/minecraft/world/level/block/Block;", [modOnly])], vm);
  assert.equal(made.length, 1);
  assert.notEqual(fabricInvokeVirtual(onlyMod, "build", "()Lnet/minecraft/world/level/block/entity/BlockEntityType;", [], vm), undefined);
  assert.equal(made.length, 1, "no game type from mod-only blocks");
});
