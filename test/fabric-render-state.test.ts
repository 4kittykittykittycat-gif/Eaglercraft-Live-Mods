/**
 * Census gaps (HANDOFF §9 item 6): Fabric's render-state data (RenderStateDataKey + the data methods
 * Fabric injects into the game's render states; Puzzles Lib, Skyboxify...) and client tags
 * (Dynamic Crosshair, Sounds: empty here, reported as a limit).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { ModRuntime } from "../src/runtime/runtime.ts";
import { HandleRefs, handleBridge } from "../src/runtime/handles.ts";
import { FABRIC_PROVIDED, NOT_FABRIC, fabricConstruct, fabricGetStatic, fabricInstanceOf, fabricInvokeStatic, fabricMemberLimit, fabricMemberSupported, fabricOnGameObject } from "../src/runtime/fabric.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const STATE = "net/minecraft/client/renderer/entity/state/EntityRenderState";

test("Fabric render-state data keys and data on game render states; client tags are empty (limit)", { skip: !java && "no java on PATH" }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "render-state-"));
  const src = join(dir, "src");
  put(join(src, "net/fabricmc/fabric/api/client/rendering/v1/RenderStateDataKey.java"), "package net.fabricmc.fabric.api.client.rendering.v1; public final class RenderStateDataKey<T> { public static <T> RenderStateDataKey<T> create(java.util.function.Supplier<String> name) { return null; } }");
  put(join(src, "net/fabricmc/fabric/api/client/rendering/v1/FabricRenderState.java"), "package net.fabricmc.fabric.api.client.rendering.v1; public interface FabricRenderState { default <T> T getData(RenderStateDataKey<T> k) { return null; } default <T> T getDataOrDefault(RenderStateDataKey<T> k, T d) { return d; } default <T> void setData(RenderStateDataKey<T> k, T v) {} default void clearExtraData() {} }");
  put(join(src, "net/fabricmc/fabric/api/tag/client/v1/ClientTags.java"), "package net.fabricmc.fabric.api.tag.client.v1; public final class ClientTags { public static java.util.Set<Object> getOrCreateLocalTag(Object tag) { return null; } public static boolean isInLocal(Object tag, Object key) { return false; } }");
  put(join(src, "net/fabricmc/loader/impl/util/DefaultLanguageAdapter.java"), "package net.fabricmc.loader.impl.util; public final class DefaultLanguageAdapter { public static final DefaultLanguageAdapter INSTANCE = new DefaultLanguageAdapter(); public <T> T create(Object mod, String value, Class<T> type) { return null; } }");
  put(join(src, "lm/rs/Module.java"), "package lm.rs; public class Module { public String hi() { return \"module\"; } }");
  // The game's render state, as mods see it compiled with Fabric's injected interface.
  put(join(src, "net/minecraft/client/renderer/entity/state/EntityRenderState.java"), "package net.minecraft.client.renderer.entity.state; public class EntityRenderState implements net.fabricmc.fabric.api.client.rendering.v1.FabricRenderState {}");
  put(join(src, "lm/rs/Data.java"), `package lm.rs;
import net.fabricmc.fabric.api.client.rendering.v1.RenderStateDataKey;
import net.fabricmc.fabric.api.tag.client.v1.ClientTags;
import net.minecraft.client.renderer.entity.state.EntityRenderState;
public class Data {
  static final RenderStateDataKey<String> GLOW = RenderStateDataKey.create(() -> "glow");
  public static String run(EntityRenderState a, EntityRenderState b) {
    a.setData(GLOW, "on");
    String r = a.getData(GLOW) + "," + b.getData(GLOW) + "," + b.getDataOrDefault(GLOW, "dflt");
    a.clearExtraData();
    Module m = net.fabricmc.loader.impl.util.DefaultLanguageAdapter.INSTANCE.create(null, "lm.rs.Module", Module.class);
    return r + "," + a.getData(GLOW) + "," + ClientTags.getOrCreateLocalTag(null).size() + "," + ClientTags.isInLocal(null, null) + "," + m.hi();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), ...files(src, ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "rsdata", version: "1.0.0", environment: "client", depends: { "fabric-api": "*" } }));
  execFileSync("jar", ["--create", "--file", join(dir, "rs.jar"), "-C", jarDir, "."], { stdio: "ignore" });

  const table: HookTable = { schema: 1, kind: "hooktable", baseBuildId: "rs-test", minecraftVersion: "26.2", hooks: [], classes: { [STATE]: [] } };
  const refs = new HandleRefs();
  const rt = new ModRuntime({ table, bridge: handleBridge({ methods: {} }, refs), minecraftVersion: "26.2", providedMods: new Map(Object.entries({ fabricloader: "0.19.3", java: "25", minecraft: "26.2", ...FABRIC_PROVIDED })) });
  const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, "rs.jar"))), "rs.jar");
  assert.equal(info.status, "active", info.reason);
  assert.notEqual(info.verdict, "NEEDS_CATALOG_BUILD", info.reason);
  assert.match(fabricMemberLimit("net/fabricmc/fabric/api/tag/client/v1/ClientTags") ?? "", /client-side tags, which are empty here/);
  const vm = (rt as unknown as { mods: { vm: { call(c: string, n: string, d: string, s: unknown, a: unknown[]): unknown } }[] }).mods[0].vm;
  const out = vm.call("lm/rs/Data", "run", `(L${STATE};L${STATE};)Ljava/lang/String;`, undefined, [refs.ref(STATE, 7), refs.ref(STATE, 8)]);
  assert.equal(out, "on,null,dflt,null,0,false,module");
});

test("Fabric census gaps: members the scanner accepts and what they give", () => {
  const ok = (o: string, n: string) => assert.ok(fabricMemberSupported(`net/fabricmc/${o}`, n), `${o}.${n}`);
  ok("fabric/api/message/v1/ServerMessageDecoratorEvent", "EVENT"); // Architectury
  ok("loader/api/FabricLoader", "getRawGameVersion"); // Vein Miner
  ok("loader/api/entrypoint/EntrypointContainer", "getDefinition"); // Jade
  ok("fabric/api/client/rendering/v1/BuiltInBlockModelsCallback", "EVENT"); // Puzzles Lib
  ok("fabric/impl/gametest/FabricGameTestRunner", "ENABLED"); // Bookshelf
  ok("loader/api/entrypoint/PreLaunchEntrypoint", "onPreLaunch");
  ok("fabric/api/networking/v1/ClientboundPlayChannelEvents", "REGISTER"); // Shulker Box Tooltip
  ok("fabric/api/resource/ResourcePackActivationType", "NORMAL");
  ok("fabric/api/client/screen/v1/Screens", "getMinecraft");
  ok("loader/impl/FabricLoaderImpl", "INSTANCE");
  ok("loader/impl/util/DefaultLanguageAdapter", "create"); // SuperMartijn642's Core Lib
  ok("fabric/api/event/client/player/ClientHotbarScrollEvents", "ALLOW"); // Puzzles Lib
  ok("loader/FabricLoader", "INSTANCE"); // SuperMartijn642's Core Lib (the pre-0.4 loader class)
  ok("loader/FabricLoader", "isModLoaded");
  ok("loader/api/VersionParsingException", "getMessage"); // Carpet
  ok("loader/impl/gui/FabricStatusTree", "<init>"); // Kiwi
  ok("fabric/api/blockgetter/v2/FabricBlockGetter", "getBiomeFabric"); // Fusion
  assert.match(fabricMemberLimit("net/fabricmc/fabric/api/blockgetter/v2/FabricBlockGetter") ?? "", /no biome data/);
  assert.equal(fabricOnGameObject("net/fabricmc/fabric/api/blockgetter/v2/FabricBlockGetter", "hasBiomes", "()Z"), 0);
  assert.equal(fabricOnGameObject("net/fabricmc/fabric/api/blockgetter/v2/FabricBlockGetter", "getBiomeFabric", "(Lnet/minecraft/core/BlockPos;)Lnet/minecraft/core/Holder;"), null);
  assert.equal(fabricOnGameObject("net/fabricmc/fabric/api/other/Thing", "x", "()V"), NOT_FABRIC);
  assert.ok(!fabricMemberSupported("net/fabricmc/loader/impl/gui/FabricGuiEntry", "displayError"));
  const vm = {} as never;
  assert.equal(fabricGetStatic("net/fabricmc/loader/FabricLoader", "INSTANCE", vm), fabricInvokeStatic("net/fabricmc/loader/api/FabricLoader", "getInstance", "()Lnet/fabricmc/loader/api/FabricLoader;", [], vm));
  const tree = fabricConstruct("net/fabricmc/loader/impl/gui/FabricStatusTree", "(Ljava/lang/String;Ljava/lang/String;)V", ["t", "m"], vm);
  assert.equal(fabricInstanceOf(tree, "net/fabricmc/loader/impl/gui/FabricStatusTree"), true);
  assert.equal(fabricGetStatic("net/fabricmc/fabric/impl/gametest/FabricGameTestRunner", "ENABLED", vm), 0);
  assert.equal(fabricGetStatic("net/fabricmc/loader/impl/FabricLoaderImpl", "INSTANCE", vm), fabricInvokeStatic("net/fabricmc/loader/api/FabricLoader", "getInstance", "()Lnet/fabricmc/loader/api/FabricLoader;", [], vm));
});

test("Fabric renderer API (meshes, quads) and datagen are accepted with a clear limit", () => {
  for (const [o, n] of [["fabric/api/client/renderer/v1/mesh/QuadEmitter", "square"], ["fabric/api/client/renderer/v1/Renderer", "get"], ["fabric/api/client/renderer/v1/mesh/MutableMesh", "emitter"], ["fabric/api/client/datagen/v1/provider/FabricModelProvider", "<init>"], ["fabric/impl/resource/pack/ModResourcePackCreator", "<init>"]]) {
    assert.ok(fabricMemberSupported(`net/fabricmc/${o}`, n), o);
  }
  assert.match(fabricMemberLimit("net/fabricmc/fabric/api/client/renderer/v1/mesh/QuadEmitter") ?? "", /render as vanilla/);
  const vm = { newList: (x: unknown[]) => x } as never;
  const r = fabricInvokeStatic("net/fabricmc/fabric/api/client/renderer/v1/Renderer", "get", "()Lnet/fabricmc/fabric/api/client/renderer/v1/Renderer;", [], vm);
  assert.ok(r !== null && typeof r === "object", "a stand-in renderer whose calls do nothing");
});
