/**
 * Values that hook handlers hand back to the game must arrive as game values (handles), never as
 * interpreter objects. Run 47264063504: Iceberg's @ModifyVariable on GuiGraphicsExtractor.tooltip's
 * List (`return new ArrayList<>(list)`) went back to the game as a raw JList because the hook glue
 * converted it without an interpreter: the game read handle 0, a null list, and screen rendering
 * threw a NullPointerException (§8.0). Also: a cancelled call-site hook's return value was handed
 * over unconverted (cancelValue), and a value that can't be converted must strike the mod and give
 * the game its own value back instead of garbage.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { ModRuntime, setupStopReason } from "../src/runtime/runtime.ts";
class GameThrowLike extends Error {}
import { HandleRefs, handleBridge, hookGlue, unwrapValue, wrapValue } from "../src/runtime/handles.ts";
import { HostRef, JBox, JClassRef, JOptional } from "../src/runtime/values.ts";
import { JStream } from "../src/runtime/jutil.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { ENV, javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const GAME = "net/minecraft/client/gui/Tips";

function buildJar(dir: string, mixinSrc: string, entry?: string): Uint8Array {
  put(join(dir, "src/net/minecraft/client/gui/Tips.java"), `package net.minecraft.client.gui;
public class Tips {
  public void tooltip(String title, java.util.List<Object> lines) {}
  public Tips inner() { return this; }
  public Tips pick() { return inner(); }
  public Object any(Object o) { return o; }
  public int bump() { return 1; }
  public int twice() { return bump(); }
  public int addOne(int k) { int a = k; return bump() + a; }
  public int seven() { return 7; }
  public boolean ok() { return true; }
  public void touch() {}
  public void draw() { touch(); }
}`);
  put(join(dir, "src/lm/TipsMixin.java"), mixinSrc);
  if (entry) put(join(dir, "src/lm/Boot.java"), entry);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const jarDir = join(dir, "jar");
  for (const f of files(join(dir, "out", "lm"), ".class")) put(join(jarDir, relative(join(dir, "out"), f)), readFileSync(f));
  put(join(jarDir, "fabric.mod.json"), JSON.stringify({ schemaVersion: 1, id: "tips", version: "1.0.0", environment: "client", mixins: ["tips.mixins.json"], ...(entry ? { entrypoints: { client: ["lm.Boot"] } } : {}) }));
  put(join(jarDir, "tips.mixins.json"), JSON.stringify({ required: true, package: "lm", client: ["TipsMixin"] }));
  execFileSync("jar", ["--create", "--file", join(dir, "tips.jar"), "-C", jarDir, "."], { stdio: "ignore" });
  return new Uint8Array(readFileSync(join(dir, "tips.jar")));
}

const table: HookTable = {
  schema: 1,
  kind: "hooktable",
  baseBuildId: "hook-values-test",
  minecraftVersion: "26.2",
  hooks: [
    { id: 0, owner: GAME, method: "tooltip(Ljava/lang/String;Ljava/util/List;)V", at: "ARG", argType: "Ljava/util/List;", param: 1 },
    { id: 1, owner: GAME, method: "pick()Lnet/minecraft/client/gui/Tips;", at: "INVOKE", target: `L${GAME};inner()L${GAME};`, ordinal: 0, cancellable: true },
    { id: 2, owner: GAME, method: "any(Ljava/lang/Object;)Ljava/lang/Object;", at: "RETURN", cancellable: true },
    { id: 3, owner: GAME, method: "twice()I", at: "INVOKE", target: `L${GAME};bump()I`, ordinal: 0 },
    { id: 5, owner: GAME, method: "seven()I", at: "CONSTANT", constant: { int: 7 } },
    { id: 6, owner: GAME, method: "<init>()V", at: "CTOR_HEAD" },
    { id: 9, owner: GAME, method: "any(Ljava/lang/Object;)Ljava/lang/Object;", at: "HEAD", cancellable: true },
    { id: 10, owner: GAME, method: "ok()Z", at: "HEAD", cancellable: true },
    { id: 11, owner: GAME, method: "draw()V", at: "INVOKE", target: `L${GAME};touch()V`, ordinal: 0 },
    { id: 7, owner: GAME, method: "addOne(I)I", at: "LOAD", local: { slot: 2, desc: "I", name: "a" }, ordinal: 0 },
    { id: 8, owner: GAME, method: "addOne(I)I", at: "STORE", local: { slot: 2, desc: "I", name: "a" }, ordinal: 0 },
    { id: 4, owner: GAME, method: "addOne(I)I", at: "VAR", varAt: "INVOKE", target: `L${GAME};bump()I`, ordinal: 0, local: { slot: 2, desc: "I", name: "a" } },
  ],
  classes: { [GAME]: [] },
};

/** A pretend game: Java objects live in a handle table, as the generated helpers keep them. */
function fakeGame() {
  const heap: unknown[] = [null];
  const of = (v: unknown) => (heap.push(v), heap.length - 1);
  const refs = new HandleRefs();
  refs.values = {
    str: (x) => of({ str: x }),
    box: (k, v) => of({ box: k, v }),
    boxLong: (v) => of({ box: 3, v }),
    kind: (h) => {
      const v = heap[h] as { str?: string; box?: number };
      return v?.str !== undefined ? 1 : (v?.box ?? 0);
    },
    strOf: (h) => (heap[h] as { str: string }).str,
    numOf: (h) => Number((heap[h] as { v: number }).v),
    longOf: (h) => BigInt((heap[h] as { v: bigint }).v),
    newArray: (desc, n) => of({ arr: desc, items: new Array(n).fill(0) }),
    arrLen: (h) => (heap[h] as { items: unknown[] }).items.length,
    arrGet: (h, i) => (heap[h] as { items: number[] }).items[i],
    arrSet: (h, i, v) => void ((heap[h] as { items: number[] }).items[i] = v),
    arrGetN: (h, i) => (heap[h] as { items: number[] }).items[i],
    arrSetN: (h, i, v) => void ((heap[h] as { items: number[] }).items[i] = v),
    arrGetJ: (h, i) => BigInt((heap[h] as { items: number[] }).items[i]),
    arrSetJ: (h, i, v) => void ((heap[h] as { items: unknown[] }).items[i] = v),
    newColl: (k) => of({ coll: k, items: [] as number[] }),
    collAdd: (c, v) => void (heap[c] as { items: number[] }).items.push(v),
    mapPut: (m, k, v) => void (heap[m] as { items: number[] }).items.push(k, v),
    iterOf: (c) => of({ iter: (heap[c] as { items: number[] }).items, i: 0 }),
    newOpt: (v) => of({ opt: v }),
    optGet: (h) => (heap[h] as { opt: number }).opt,
  };
  const spec = {
    methods: {
      "java/lang/Iterable.iterator()Ljava/util/Iterator;": (self: number) => of({ iter: (heap[self] as { items: number[] }).items, i: 0 }),
      "java/util/Iterator.hasNext()Z": (self: number) => {
        const it = heap[self] as { iter: number[]; i: number };
        return it.i < it.iter.length ? 1 : 0;
      },
      "java/util/Iterator.next()Ljava/lang/Object;": (self: number) => {
        const it = heap[self] as { iter: number[]; i: number };
        return it.iter[it.i++];
      },
      "java/util/Collection.size()I": (self: number) => (heap[self] as { items: number[] }).items.length,
    },
  };
  return { heap, of, refs, spec };
}

async function setup(mixinSrc: string, entry?: string, expect = "active") {
  const dir = mkdtempSync(join(tmpdir(), "hook-values-"));
  const jar = buildJar(dir, mixinSrc, entry);
  const g = fakeGame();
  const rt = new ModRuntime({ table, bridge: handleBridge(g.spec, g.refs), minecraftVersion: "26.2", providedMods: ENV.providedMods });
  const calls = { bump: 0 };
  const glue = hookGlue(rt, table, g.refs, { 1: (recv) => recv, 3: () => ++calls.bump });
  const info = await rt.addJar(jar, "tips.jar");
  assert.equal(info.status, expect, `${info.reason}`);
  return { ...g, rt, glue, calls };
}

const MIXIN = `package lm;
import java.util.*;
import net.minecraft.client.gui.Tips;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.*;
import org.spongepowered.asm.mixin.injection.callback.*;
@Mixin(Tips.class)
public class TipsMixin {
  public static String seen = "";
  @ModifyVariable(method = "tooltip", at = @At("HEAD"), argsOnly = true)
  private List<Object> lm$mutable(List<Object> lines) { Object o = lines; seen = o.getClass().getName() + ";" + (o.equals(o)) + ";" + (o.hashCode() != 0); List<Object> copy = new ArrayList<>(lines); copy.add("extra"); return copy; }
  @Inject(method = "pick", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/Tips;inner()Lnet/minecraft/client/gui/Tips;"), cancellable = true)
  private void lm$pick(CallbackInfoReturnable<Tips> cir) { cir.setReturnValue((Tips) (Object) this); }
  @com.llamalad7.mixinextras.injector.wrapoperation.WrapOperation(method = "twice", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/Tips;bump()I"))
  private int lm$wrap(Tips t, com.llamalad7.mixinextras.injector.wrapoperation.Operation<Integer> op) { op.call(t); throw new IllegalStateException("after the original"); }
  @ModifyVariable(method = "addOne", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/Tips;bump()I"), name = "a")
  private int lm$var(int a) { return a * 2; }
  @com.llamalad7.mixinextras.injector.ModifyExpressionValue(method = "seven", at = @At(value = "CONSTANT", args = "intValue=7"))
  private int lm$seven(int v) { return v + 1; }
  public static int atSeven = 0, ctorHeads = 0;
  @Inject(method = "seven", at = @At(value = "CONSTANT", args = "intValue=7"), cancellable = true)
  private void lm$atSeven(CallbackInfoReturnable<Integer> cir) { atSeven++; cir.setReturnValue(99); }
  @Inject(method = "<init>", at = @At("CTOR_HEAD"))
  private void lm$ctorHead(CallbackInfo ci) { ctorHeads++; }
  @Inject(method = "any", at = @At("HEAD"), cancellable = true)
  private void lm$anyHead(Object o, CallbackInfoReturnable<Object> cir) { if ("gamma".equals(o)) cir.setReturnValue(2.5); if ("drop".equals(o)) cir.cancel(); }
  @Inject(method = "ok", at = @At("HEAD"), cancellable = true)
  private void lm$okHead(CallbackInfo ci) { ci.cancel(); }
  public static int stores = 0;
  @com.llamalad7.mixinextras.expression.Definition(id = "a", local = @com.llamalad7.mixinextras.sugar.Local(type = int.class, name = "a"))
  @com.llamalad7.mixinextras.expression.Expression("a")
  @com.llamalad7.mixinextras.injector.ModifyExpressionValue(method = "addOne", at = @At("MIXINEXTRAS:EXPRESSION"))
  private int lm$readA(int a) { return a + 100; }
  @com.llamalad7.mixinextras.expression.Definition(id = "a", local = @com.llamalad7.mixinextras.sugar.Local(type = int.class, name = "a"))
  @com.llamalad7.mixinextras.expression.Expression("a = ?")
  @Inject(method = "addOne", at = @At("MIXINEXTRAS:EXPRESSION"))
  private void lm$storeA(int x, CallbackInfoReturnable<Integer> cir) { stores += x; }
  public static int conds = 0;
  @com.llamalad7.mixinextras.injector.v2.WrapWithCondition(method = "draw", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/Tips;touch()V"))
  private boolean lm$cond(Tips t) { conds++; return t == (Object) this && conds > 1; }
  @Inject(method = "any", at = @At("RETURN"), cancellable = true)
  private void lm$any(Object o, CallbackInfoReturnable<Object> cir) { cir.setReturnValue(new Thing()); }
}
class Thing {}`;

test("hook values: a mod List from an ARG hook reaches the game as a game list (Iceberg's tooltip copy)", { skip: !java && "no java on PATH" }, async () => {
  const { heap, of, glue } = await setup(MIXIN);
  const a = of({ line: "a" });
  const b = of({ line: "b" });
  const list = of({ coll: 1, items: [a, b] });
  const self = of({ tips: true });
  const out = glue.fireArg(0, self, list, [of({ str: "title" }), list]);
  assert.equal(typeof out, "number", `the game got ${typeof out} (${String(out)}), not a handle`);
  const got = heap[out as number] as { coll: number; items: number[] };
  assert.equal(got.coll, 1, "a game ArrayList");
  assert.deepEqual(got.items.slice(0, 2), [a, b], "the game's own elements, in order");
  assert.equal((heap[got.items[2]] as { str: string }).str, "extra");
});

test("hook values: getClass/equals/hashCode on a game object answer without the bridge (Controlling's screen.getClass())", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  const list = of({ coll: 1, items: [] });
  glue.fireArg(0, of({ tips: true }), list, [of({ str: "t" }), list]);
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.deepEqual(m.errors, []);
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TipsMixin", "seen"), "java.util.List;true;true");
});

test("hook values: a cancelled call-site hook's return value reaches the game as a handle", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue } = await setup(MIXIN);
  const self = of({ tips: true });
  glue.fireCall(1, self, self, [], []);
  assert.equal(glue.takeCancel(), 1);
  assert.equal(glue.cancelValue(), self, "the game object's handle, not an interpreter HostRef");
});

test("hook values: a boxed Double a HEAD cancel returns for an Object method reaches the game boxed (GammaUtils' OptionInstance.get)", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, heap } = await setup(MIXIN);
  const self = of({ tips: true });
  assert.equal(glue.fireVoid(9, self, of({ str: "gamma" })), 1);
  const h = glue.cancelValue() as number;
  assert.deepEqual(heap[h], { box: 4, v: 2.5 }, "a game Double, not the raw number 2.5");
});

test("hook values: a cancel with no return value returns false/0 or null, as Mixin does (WaveyCapes cancels addLayer(), a boolean method; run 47565209156)", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  const self = of({ tips: true });
  assert.equal(glue.fireVoid(10, self), 1, "cancelled");
  assert.equal(glue.cancelValue(), 0, "a boolean method returns false");
  assert.equal(glue.fireVoid(9, self, of({ str: "drop" })), 1);
  assert.equal(glue.cancelValue(), 0, "an Object method returns null (handle 0)");
  assert.equal(rt.list().find((x) => x.id === "tips")!.strikes, 0, "no strike: it's what Mixin does");
});

test("hook values: a value the game can't take strikes the mod and the game keeps its own value", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  const self = of({ tips: true });
  const mine = of({ str: "game value" });
  // A plain mod object can't become a game object in this build (no peers here).
  const v = glue.fireValue(2, self, mine, mine);
  assert.equal(v, mine, "the game's own value back");
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.ok(m.errors.length >= 1, "the mod got a strike");
  assert.match(m.errors.map((e) => e.message).join("\n"), /lm\.Thing can't be (passed|handed) to the game/);
});

test("hook values: a game object of the wrong type is refused before the game casts it (lmIsA), and getClass uses the runtime class", () => {
  const refs = new HandleRefs();
  const g = fakeGame();
  refs.values = { ...g.refs.values!, isA: (h, c) => (c === "net/minecraft/A" ? (h === 5 ? 1 : 0) : -1), classOf: (h) => (h === 5 ? "net.minecraft.A$Sub" : "net.minecraft.B") };
  const five = refs.ref("java/lang/Object", 5)!;
  const six = refs.ref("java/lang/Object", 6)!;
  assert.equal(unwrapValue(refs, five, "Lnet/minecraft/A;"), 5);
  assert.throws(() => unwrapValue(refs, six, "Lnet/minecraft/A;"), /a game net\.minecraft\.B can't be handed to the game as net\.minecraft\.A/);
  assert.equal(unwrapValue(refs, six, "Lnet/minecraft/Unknown;"), 6, "-1: the build can't tell, so it goes through");
  const bridge = handleBridge({ methods: {} }, refs);
  assert.equal(bridge.isInstance!(five, "net/minecraft/A"), true);
  assert.equal(bridge.isInstance!(six, "net/minecraft/A"), false);
  assert.equal(bridge.classNameOf!(five), "net.minecraft.A$Sub");
});

test("hook values: a mod Optional reaches the game as a game Optional, and a game Optional comes back as the mod's (Puzzle's RenderPipeline.Builder.withDepthStencilState(Optional))", () => {
  const g = fakeGame();
  const refs = g.refs;
  // Optional.empty() and Optional.of(x): game Optionals made by lmOpt, never a peer or a raw page object
  const empty = unwrapValue(refs, new JOptional(null), "Ljava/util/Optional;");
  assert.equal(typeof empty, "number");
  assert.deepEqual(g.heap[empty as number], { opt: 0 });
  const thing = refs.ref("net/minecraft/Thing", g.of({ thing: 1 }))!;
  const full = unwrapValue(refs, new JOptional(thing), "Ljava/util/Optional;");
  assert.deepEqual(g.heap[full as number], { opt: thing.handle });
  // a string inside: converted like any Object value
  const s = unwrapValue(refs, new JOptional("depth"), "Ljava/lang/Object;");
  assert.deepEqual(g.heap[(g.heap[s as number] as { opt: number }).opt], { str: "depth" });
  // back from the game: the mod gets a JOptional it can call isPresent/get on
  const back = wrapValue(refs, "Ljava/util/Optional;", full);
  assert.ok(back instanceof JOptional, `got ${String(back)}`);
  assert.equal(((back as JOptional).v as { handle: number }).handle, thing.handle, "the same game object (typed Object: generics are erased)");
  const none = wrapValue(refs, "Ljava/util/Optional;", empty);
  assert.ok(none instanceof JOptional && (none.v === null || none.v === undefined));
  // an older build without the helpers: refused with a clear error rather than handing the game a non-Optional
  const old = new HandleRefs();
  old.values = { ...g.refs.values!, newOpt: undefined, optGet: undefined };
  assert.throws(() => unwrapValue(old, new JOptional(null), "Ljava/util/Optional;"), /Optional can't be passed to the game/);
});

test("the game's Gson with a mod's Type: serialized by the value's own class, scalars read by JsonElement's getters (Prickle, run 47554335890)", () => {
  const g = fakeGame();
  const called: string[] = [];
  const G = "com/google/gson/Gson";
  const methods: Record<string, (self: number, args: unknown[]) => unknown> = {
    [`${G}.toJsonTree(Ljava/lang/Object;)Lcom/google/gson/JsonElement;`]: (_s, [v]) => (called.push(`tree(${JSON.stringify(g.heap[v as number])})`), g.of({ el: true })),
    [`${G}.toJson(Lcom/google/gson/JsonElement;Lcom/google/gson/stream/JsonWriter;)V`]: () => (called.push("write"), 0),
    [`${G}.toJson(Ljava/lang/Object;Ljava/lang/reflect/Type;Lcom/google/gson/stream/JsonWriter;)V`]: () => {
      throw new Error("the game would throw ClassCastException here");
    },
    ["com/google/gson/JsonElement.getAsBoolean()Z"]: () => 1,
    ["com/google/gson/JsonElement.getAsString()Ljava/lang/String;"]: () => g.of({ str: "hi" }),
  };
  const bridge = handleBridge({ methods }, g.refs);
  const gson = g.refs.ref(G, g.of({ gson: 1 }))!;
  const writer = g.refs.ref("com/google/gson/stream/JsonWriter", g.of({ w: 1 }))!;
  bridge.invoke(G, "toJson", "(Ljava/lang/Object;Ljava/lang/reflect/Type;Lcom/google/gson/stream/JsonWriter;)V", gson, [new JBox("java/lang/Boolean", 1), new JClassRef("java/lang/Boolean"), writer], undefined as never);
  assert.equal(called.length, 2, called.join(" "));
  assert.match(called[0], /^tree\(\{"box":\d+,"v":1\}\)$/, "the Boolean went through toJsonTree(Object)");
  assert.equal(called[1], "write", "then toJson(JsonElement, JsonWriter)");
  const el = g.refs.ref("com/google/gson/JsonElement", g.of({ el: 2 }))!;
  const b = bridge.invoke(G, "fromJson", "(Lcom/google/gson/JsonElement;Ljava/lang/reflect/Type;)Ljava/lang/Object;", gson, [el, new JClassRef("java/lang/Boolean")], undefined as never);
  assert.ok(b instanceof JBox && b.cls === "java/lang/Boolean" && b.v === 1, String(b));
  // a game Type (a HostRef) goes to the game unchanged
  assert.throws(() => bridge.invoke(G, "toJson", "(Ljava/lang/Object;Ljava/lang/reflect/Type;Lcom/google/gson/stream/JsonWriter;)V", gson, [null, g.refs.ref("java/lang/reflect/Type", g.of({ t: 1 })), writer], undefined as never), /ClassCastException|game would throw/);
});

test("an inherited game method is found under the class that declares it (WaveyCapes' this.addLayer on an AvatarRenderer, run 47573483174)", () => {
  const g = fakeGame();
  const called: number[] = [];
  const L = "net/minecraft/client/renderer/entity/LivingEntityRenderer";
  g.refs.values = { ...g.refs.values!, isA: (h, c) => (c === L && h === 7 ? 1 : 0) };
  const bridge = handleBridge({ methods: { [`${L}.addLayer(Lnet/minecraft/RenderLayer;)Z`]: (self) => (called.push(self), 1) } }, g.refs);
  const avatar = new HostRef("net/minecraft/client/renderer/entity/player/AvatarRenderer", 7, 7);
  assert.equal(bridge.invoke("net/minecraft/client/renderer/entity/player/AvatarRenderer", "addLayer", "(Lnet/minecraft/RenderLayer;)Z", avatar, [null], undefined as never), 1);
  assert.deepEqual(called, [7]);
  // not an instance of the declaring class: still not exposed
  const other = new HostRef("net/minecraft/Other", 8, 8);
  assert.throws(() => bridge.invoke("net/minecraft/Other", "addLayer", "(Lnet/minecraft/RenderLayer;)Z", other, [null], undefined as never), /not exposed/);
});

test("a game stream reaching mod code becomes a page stream over its elements (Cloth Config / AppleSkin / Capes, run 47603014513)", () => {
  const g = fakeGame();
  // A game stream of two strings, read once through lmStreamArr into a game Object[]
  const s1 = g.of({ str: "a" });
  const s2 = g.of({ str: "b" });
  const arr = g.of({ arr: [s1, s2] });
  const stream = g.of({ stream: true });
  let reads = 0;
  g.refs.values = {
    ...g.refs.values!,
    classOf: (h) => (h === stream ? "java.util.stream.impl.StreamOverSpliterator" : null),
    streamArr: (h) => (h === stream ? (reads++, arr) : 0),
    arrLen: (h) => (g.heap[h] as { arr?: number[] }).arr?.length ?? -1,
    arrGet: (h, i) => (g.heap[h] as { arr: number[] }).arr[i],
    kind: (h) => ((g.heap[h] as { str?: string }).str !== undefined ? 1 : 0),
    strOf: (h) => (g.heap[h] as { str: string }).str,
  };
  const st = wrapValue(g.refs, "Ljava/util/stream/Stream;", stream) as JStream;
  assert.ok(st instanceof JStream, String(st));
  assert.deepEqual(st.items, ["a", "b"]);
  assert.equal(reads, 1);
  // typed Object, but the game says it's a stream: the same
  const st2 = wrapValue(g.refs, "Ljava/lang/Object;", stream);
  assert.ok(st2 instanceof JStream);
  // a build without lmStreamArr: the game object as before
  g.refs.values = { ...g.refs.values!, streamArr: undefined };
  assert.ok(wrapValue(g.refs, "Ljava/util/stream/Stream;", stream) instanceof HostRef);
});

test("a game ClassCastException with no message names what the page handed over (TeaVM keeps none)", () => {
  const g = fakeGame();
  g.refs.lastError = () => "java.lang.ClassCastException";
  g.refs.values = { ...g.refs.values!, classOf: () => "net.minecraft.Codec$Impl" };
  const bridge = handleBridge({ methods: { "net/minecraft/Codec.encodeStart(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;": () => { throw new Error("trap"); } } }, g.refs);
  const self = g.refs.ref("net/minecraft/Codec", g.of({}))!;
  assert.throws(
    () => bridge.invoke("net/minecraft/Codec", "encodeStart", "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", self, ["text", null]),
    (e: Error) => /couldn't cast a value it was given \(this: game net\.minecraft\.Codec\$Impl; arg 0 \(Ljava\/lang\/Object;\): String; arg 1 \(Ljava\/lang\/Object;\): null\)/.test(e.message),
  );
});

test("a wrapper that ran the original and then failed: the game gets that result, the original never runs twice", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt, calls } = await setup(MIXIN);
  const self = of({ tips: true });
  const r = glue.fireCall(3, self, self, [], []);
  assert.equal(calls.bump, 1, "the original ran once");
  assert.equal(r, 1, "the game got the original's result");
  assert.match(rt.list().find((x) => x.id === "tips")!.errors.map((e) => e.message).join("\n"), /after the original/);
});

test("a mod whose setup failed: its call replacements are off and the game makes its own calls (Puzzle's splash, run 47451603696)", { skip: !java && "no java on PATH" }, async () => {
  const BOOT = `package lm;
public class Boot implements net.fabricmc.api.ClientModInitializer {
  public void onInitializeClient() { throw new IllegalStateException("setup half way"); }
}`;
  const { of, glue, rt, calls } = await setup(MIXIN, BOOT);
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.equal(m.status, "active", "one strike: still running");
  assert.match(m.errors.map((e) => e.message).join("\n"), /setup half way/);
  // Hook 3 is lm$wrap (@WrapOperation that throws after the original): off, so the game's call is split
  const self = of({ tips: true });
  const r = glue.fireCall(3, self, self, [], []);
  assert.equal(r, 1, "the original's result");
  assert.equal(calls.bump, 1);
  const after = rt.list().find((x) => x.id === "tips")!;
  assert.ok(!after.errors.some((e) => /after the original/.test(e.message)), "the wrapper never ran");
  assert.ok(after.log.some((l) => /its setup failed, so \d+ hook\(s\) that replace or change game calls are off/.test(l)), JSON.stringify(after.log));
  // Plain injects still run (they don't hand the game anything): the constructor head counter
  glue.fireVoid(6, of({ tips: true }));
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TipsMixin", "ctorHeads"), 1);
});

test("a mod whose setup hits a safety block is turned off with a plain reason, its hooks off (Advancement Plaques, run 47451603696)", { skip: !java && "no java on PATH" }, async () => {
  const BOOT = `package lm;
public class Boot implements net.fabricmc.api.ClientModInitializer {
  public void onInitializeClient() { try { Class.forName("net.minecraft.client.User").getDeclaredField("accessToken"); } catch (Exception e) {} }
}`;
  const { of, glue, rt, calls } = await setup(MIXIN, BOOT, "disabled");
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.equal(m.status, "disabled");
  assert.match(m.reason, /turned off: its setup needs access to the player's account \(net\.minecraft\.client\.User\.getDeclaredField\), which live mods block for safety/);
  assert.equal(rt.activeHooks().size, 0);
  const self = of({ tips: true });
  assert.equal(glue.fireCall(3, self, self, [], []), 1);
  assert.equal(calls.bump, 1);
});

test("setup stop reasons: content the game's closed registries refuse; other failures keep the mod going", () => {
  assert.match(setupStopReason(new GameThrowLike("This registry can't create intrusive holders"))!, /adds items or blocks/);
  assert.equal(setupStopReason(new Error("something else")), null);
});

test("split call sites: inject-only hooks let the game make the call itself (no JS frame under a suspending call)", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt, calls } = await setup(MIXIN);
  // Hook 1 has only an @Inject before the call: split. Hook 3 has a @WrapOperation: the page runs the original.
  assert.ok(rt.splitHooks().has(1), `split: ${[...rt.splitHooks()]}`);
  assert.ok(!rt.splitHooks().has(3));
  const self = of({ tips: true });
  assert.equal(glue.fireCallPre(1, self, self, [], []), 0);
  assert.equal(glue.takeCancel(), 1, "the @Inject before the call cancelled");
  assert.equal(glue.cancelValue(), self, "with the game object as the enclosing method's return value");
  // After the game's own call: no handler changes the value, it goes back as it came.
  assert.equal(glue.fireCallPost(1, self, 7, []), 7);
  assert.equal(glue.takeCancel(), 0);
  assert.equal(calls.bump, 0, "the page never made a game call for the split hook");
});

test("split call sites: @WrapWithCondition on a void call runs before it and the game leaves the call out (Impact Frames' GUI, run 47987818687)", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  assert.ok(rt.splitHooks().has(11), `split: ${[...rt.splitHooks()]}`);
  const self = of({ tips: true });
  assert.equal(glue.fireCallPre(11, self, self, [], []), 2, "first condition said no: the game skips the call");
  assert.equal(glue.takeCancel(), 0);
  assert.equal(glue.fireCallPre(11, self, self, [], []), 0, "then yes: the game makes the call");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TipsMixin", "conds"), 2);
});

test("deferred game calls: screen changes from mod code are queued for Java's next tick (never under a JS frame)", () => {
  const g = fakeGame();
  let direct = 0;
  const bridge = handleBridge({ methods: { "net/minecraft/client/gui/Gui.setScreen(Lnet/minecraft/client/gui/screens/Screen;)V": () => void direct++ } }, g.refs);
  const gui = g.refs.ref("net/minecraft/client/gui/Gui", g.of({ gui: true }))!;
  const screen = g.refs.ref("net/minecraft/client/gui/screens/Screen", g.of({ screen: true }))!;
  const desc = "(Lnet/minecraft/client/gui/screens/Screen;)V";
  // A build without the Java side: the call goes to the game as before.
  g.refs.defer = () => false;
  bridge.invoke("net/minecraft/client/gui/Gui", "setScreen", desc, gui, [screen]);
  assert.equal(direct, 1);
  const q: [number, number][] = [];
  g.refs.defer = (k, a) => (q.push([k, a]), true);
  bridge.invoke("net/minecraft/client/gui/Gui", "setScreen", desc, gui, [screen]);
  bridge.invoke("net/minecraft/client/gui/Gui", "setScreen", desc, gui, [null]);
  assert.equal(direct, 1, "not called from the page");
  assert.deepEqual(q, [[0, screen.handle], [0, 0]]);
});

test("@ModifyVariable at a call site binds to a VAR hook and changes the local", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  assert.ok(rt.list().find((x) => x.id === "tips")!.hooks.includes(4), "bound to the VAR hook");
  assert.equal(glue.fireConst(4, of({ tips: true }), 21, [21]), 42);
});

test("@Inject at a constant runs before it (a cancel is ignored and logged); @Inject at CTOR_HEAD binds to the constructor hook", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.ok(m.hooks.includes(5) && m.hooks.includes(6), `bound: ${m.hooks}`);
  assert.equal(glue.fireConst(5, of({ tips: true }), 7, []), 8, "the constant's value is only changed by @ModifyExpressionValue");
  glue.fireVoid(6, of({ tips: true }));
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TipsMixin", "atSeven"), 1);
  assert.equal(vm.getStaticField("lm/TipsMixin", "ctorHeads"), 1);
  assert.equal(m.status, "active");
  const m2 = rt.list().find((x) => x.id === "tips")!;
  assert.ok(m2.log.some((l) => /cancelled at a constant; ignored/.test(l)), JSON.stringify(m2.log));
});

test("MixinExtras expressions on a local: @ModifyExpressionValue on its read (LOAD), @Inject at its store (STORE)", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  const m = rt.list().find((x) => x.id === "tips")!;
  assert.ok(m.hooks.includes(7) && m.hooks.includes(8), `bound: ${m.hooks}`);
  assert.equal(glue.fireConst(7, of({ tips: true }), 5, [3]), 105);
  assert.equal(glue.fireConst(8, of({ tips: true }), 5, [3]), 5, "an @Inject leaves the stored value alone");
  const vm = (rt as unknown as { mods: { vm: { getStaticField(c: string, n: string): unknown } }[] }).mods[0].vm;
  assert.equal(vm.getStaticField("lm/TipsMixin", "stores"), 3);
});

test("@ModifyExpressionValue at a constant binds to the CONSTANT hook", { skip: !java && "no java on PATH" }, async () => {
  const { of, glue, rt } = await setup(MIXIN);
  assert.ok(rt.list().find((x) => x.id === "tips")!.hooks.includes(5), "bound to the CONSTANT hook");
  assert.equal(glue.fireConst(5, of({ tips: true }), 7, []), 8);
});

test("a call-site value the game can't take: the game gets its own call's value, never a made-up null (architectury's MouseHandler wrapper trapped, run 48468515039)", async () => {
  const g = fakeGame();
  const self = g.of({ tips: true });
  let ran = 0;
  // A runtime whose handlers hand back something the game can't take (a page object), with or without running the original.
  const stub = (callOriginal: boolean) =>
    ({
      fireCall: (_id: number, _self: unknown, recv: unknown, args: unknown[], _e: unknown[], original: (r: unknown, a: unknown[]) => unknown) => {
        if (callOriginal) original(recv, args);
        return { value: { notAGameValue: true }, cancel: false };
      },
      toGame: <T>(_w: string, convert: () => T, fallback: () => T): T => {
        try {
          return convert();
        } catch {
          return fallback();
        }
      },
    }) as unknown as ModRuntime;
  for (const callOriginal of [false, true]) {
    ran = 0;
    const glue = hookGlue(stub(callOriginal), table, g.refs, { 1: (recv) => (ran++, recv) });
    assert.equal(glue.fireCall(1, self, self, [], []), self, "the game's own inner() result, not handle 0");
    assert.equal(ran, 1, "the original ran once");
  }
  // An int call whose original came back empty (it ended under the page): 0, never null.
  const glue = hookGlue(stub(true), table, g.refs, { 3: () => null });
  assert.equal(glue.fireCall(3, self, self, [], []), 0);
});
