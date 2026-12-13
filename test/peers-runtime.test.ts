import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp, mixinView } from "../src/runtime/interp.ts";
import { readMixin as readMixinClass } from "../src/mixin.ts";
import { fileURLToPath } from "node:url";
import { HandleRefs, handleBridge } from "../src/runtime/handles.ts";
import { PeerHost, type PeerSpec } from "../src/runtime/peers.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const root = fileURLToPath(new URL("..", import.meta.url));
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));

const SRC: Record<string, string> = {
  "game/Screen.java": `package game;
public abstract class Screen {
  public int width; protected String title;
  protected Screen(String t) { title = t; }
  protected void init() {}
  public String render() { return "vanilla"; }
  public int twice() { return width * 2; }
  protected void add(Object w) {}
}`,
  "mod/ScreenAccessor.java": `package mod;
@org.spongepowered.asm.mixin.Mixin(game.Screen.class)
public interface ScreenAccessor {
  @org.spongepowered.asm.mixin.gen.Accessor("width") int lm$getWidth();
  @org.spongepowered.asm.mixin.gen.Accessor("title") String lm$getTitle();
}`,
  "game/OnPress.java": `package game;
public interface OnPress { void onPress(Object b); }`,
  "game/Game.java": `package game;
public class Game {
  public static void setScreen(Screen s) {}
  public static Object button(String label, OnPress p) { return null; }
  public static void execute(Runnable r) {}
  public static Screen screen() { return null; }
  public static boolean shift() { return false; }
}`,
  "mod/MyScreen.java": `package mod;
public class MyScreen extends game.Screen {
  public int inits;
  static int pressed;
  static int ran;
  public MyScreen() { super("My"); }
  @Override protected void init() { inits++; this.width = 7; add(game.Game.button("hi", b -> pressed++)); viaAccessor = ((mod.ScreenAccessor) this).lm$getWidth() + ((mod.ScreenAccessor) this).lm$getTitle(); }
  public String viaAccessor;
  public static String viaAccessor(Object s) { return ((MyScreen) s).viaAccessor; }
  @Override public String render() { return "mod:" + super.render() + ":" + twice() + ":" + title + ":" + (hasShift() ? "S" : "-"); }
  static boolean hasShift() { return game.Game.shift(); }
  public static String go() {
    MyScreen s = new MyScreen();
    game.Game.setScreen(s);
    game.Game.execute(() -> ran++);
    return (s instanceof game.Screen ? "ok" : "no") + (game.Game.screen() == s ? "+same" : "+other");
  }
  public static int pressed() { return pressed; }
  public static int ran() { return ran; }
  public static int inits(Object s) { return ((MyScreen) s).inits; }
}`,
};

test("peers at runtime: a mod screen subclass, lambdas as game callbacks, super calls and protected fields", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-rt-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });

  // A fake client: objects by handle, and the exports the generated Java would provide.
  const objs: Record<string, unknown>[] = [{}];
  const add = (o: Record<string, unknown>) => objs.push(o) - 1;
  const refs = new HandleRefs();
  let peers: PeerHost;
  let current = 0;
  let pressHandler = 0;
  const added: unknown[] = [];
  const screenMethods = [
    { name: "init", desc: "()V" },
    { name: "render", desc: "()Ljava/lang/String;" },
    { name: "twice", desc: "()I" },
    { name: "add", desc: "(Ljava/lang/Object;)V" },
  ];
  const vanilla: Record<string, (self: Record<string, unknown>, a: unknown[]) => unknown> = {
    init: () => 0,
    render: () => "vanilla",
    twice: (self) => (self.width as number) * 2,
    add: (_s, a) => void added.push(a[0]),
  };
  const specs: PeerSpec[] = [
    {
      key: "game/Screen",
      super: "game/Screen",
      interfaces: [],
      ancestors: ["game/Screen", "java/lang/Object"],
      ctors: { "(Ljava/lang/String;)V": (o, a) => add({ o, mask: peers.mask(o), width: 0, title: a[0] }) },
      methods: screenMethods.map((m) => ({ ...m, sup: (self: number, a: unknown[]) => vanilla[m.name](objs[self], a) })),
      fields: {
        "width:I": { get: (h) => objs[h].width, set: (h, v) => void (objs[h].width = v) },
        "title:Ljava/lang/String;": { get: (h) => objs[h].title },
      },
    },
    { key: "java/lang/Object&game/OnPress", super: "java/lang/Object", interfaces: ["game/OnPress"], ancestors: ["game/OnPress"], ctors: { "()V": (o) => add({ o, mask: peers.mask(o) }) }, methods: [{ name: "onPress", desc: "(Ljava/lang/Object;)V", abstract: true }], fields: {} },
    { key: "java/lang/Object&java/lang/Runnable", super: "java/lang/Object", interfaces: ["java/lang/Runnable"], ancestors: ["java/lang/Runnable"], ctors: { "()V": (o) => add({ o, mask: peers.mask(o) }) }, methods: [{ name: "run", desc: "()V", abstract: true }], fields: {} },
  ];
  peers = new PeerHost(specs, refs);
  // The game calling a peer method: the generated Java checks the mask, then calls the page or runs vanilla.
  const gameCall = (h: number, k: number, args: unknown[] = []) => {
    const o = objs[h];
    return (o.mask as string)[k] === "1" ? peers.call(o.o as number, k, args) : vanilla[screenMethods[k].name](o, args);
  };
  const bridge = handleBridge(
    {
      methods: {
        "game/Game.setScreen(Lgame/Screen;)V": (_s, a) => void (current = a[0] as number),
        "game/Game.button(Ljava/lang/String;Lgame/OnPress;)Ljava/lang/Object;": (_s, a) => ((pressHandler = a[1] as number), add({ label: a[0] })),
        "game/Game.execute(Ljava/lang/Runnable;)V": (_s, a) => void peers.call(objs[a[0] as number].o as number, 0, []),
        "game/Game.screen()Lgame/Screen;": () => current,
        "game/Game.shift()Z": () => 1,
      },
      fields: {
        "game/Screen.width:I": { get: (h: number) => objs[h].width },
        "game/Screen.title:Ljava/lang/String;": { get: (h: number) => objs[h].title },
      },
    },
    refs,
  );
  const vm = new Interp(bridge);
  for (const f of files(join(dir, "out/mod"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.addMixin(mixinView(readMixinClass(parseClass(new Uint8Array(readFileSync(join(dir, "out/mod/ScreenAccessor.class")))))!));
  const M = "mod/MyScreen";

  assert.equal(vm.call(M, "go", "()Ljava/lang/String;", undefined, []), "ok+same");
  assert.equal(vm.call(M, "ran", "()I", undefined, []), 1, "a lambda handed to the game as Runnable ran");
  assert.ok(current > 0);
  assert.equal(objs[current].mask, "1100", "the mod overrides init and render, not twice/add");
  gameCall(current, 0);
  assert.equal(objs[current].width, 7, "this.width = 7 went to the game object");
  assert.equal(vm.call(M, "viaAccessor", "(Ljava/lang/Object;)Ljava/lang/String;", undefined, [refs.peerTargets.get(current)]), "7My", "an accessor interface on the mod screen reads its game part (TRender's CottonClientScreen)");
  assert.equal(added.length, 1, "add(...) ran the game's own (protected) method");
  assert.equal(gameCall(current, 1), "mod:vanilla:14:My:S", "render: super.render(), inherited twice(), protected field, inherited static");
  assert.equal(vm.call(M, "inits", "(Ljava/lang/Object;)I", undefined, [refs.peerTargets.get(current)]), 1);
  assert.ok(pressHandler > 0);
  peers.call(objs[pressHandler].o as number, 0, [0]);
  peers.call(objs[pressHandler].o as number, 0, [0]);
  assert.equal(vm.call(M, "pressed", "()I", undefined, []), 2, "the button callback lambda ran twice");
});

test("a mod enum the game held as a plain Object keeps its own Enum methods (Mouse Tweaks' switch maps)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-plain-"));
  put(join(dir, "src/game/Holder.java"), `package game; public class Holder { public static void hold(Object o) {} public static Object held() { return null; } }`);
  put(join(dir, "src/mod/Mode.java"), `package mod; public enum Mode { A, B }`);
  put(join(dir, "src/mod/Use.java"), `package mod;
public class Use {
  public static String go() {
    game.Holder.hold(Mode.B);
    Object o = game.Holder.held();
    String s = switch ((Mode) o) { case A -> "a"; case B -> "b"; };
    return s + ((Mode) o).ordinal() + Mode.B.name() + Mode.B.ordinal() + (o == Mode.B) + Mode.B.compareTo(Mode.A) + Mode.B.getDeclaringClass().getSimpleName() + Mode.B;
  }
}`);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const objs: Record<string, unknown>[] = [{}];
  const refs = new HandleRefs();
  let heldHandle = 0;
  const specs: PeerSpec[] = [{ key: "java/lang/Object", super: "java/lang/Object", interfaces: [], ancestors: ["java/lang/Object"], ctors: { "()V": (o) => objs.push({ o }) - 1 }, methods: [], fields: {} }];
  const peers = new PeerHost(specs, refs);
  const bridge = handleBridge(
    {
      methods: {
        "game/Holder.hold(Ljava/lang/Object;)V": (_s, a) => void (heldHandle = a[0] as number),
        "game/Holder.held()Ljava/lang/Object;": () => heldHandle,
      },
    },
    refs,
  );
  void peers;
  const vm = new Interp(bridge);
  for (const f of files(join(dir, "out/mod"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Use", "go", "()Ljava/lang/String;", undefined, []), "b1B1true1ModeB");
});

test("collection methods on game sets the build bridges only under Iterable/Collection (a NavigableSet's iterator, size, stream)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-nav-"));
  put(join(dir, "src/game/Names.java"), `package game; public class Names { public static java.util.NavigableSet<Object> all() { return null; } }`);
  put(join(dir, "src/mod/Walk.java"), `package mod;
public class Walk {
  public static String go() {
    java.util.NavigableSet<Object> s = game.Names.all();
    int n = 0;
    for (Object o : s) n++;
    java.util.List<Object> copy = new java.util.ArrayList<>(s);
    java.util.List<Object> more = new java.util.ArrayList<>();
    more.addAll(s);
    return n + ":" + s.size() + ":" + (s.first() != s.last()) + ":" + s.stream().count() + ":" + s.contains(s.first()) + ":" + copy.size() + more.size() + (copy.get(0) == s.first());
  }
}`);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const refs = new HandleRefs();
  // Game objects by handle (the set's elements): only Iterable.iterator and Collection.size/contains are bridged.
  const data = [11, 12, 13];
  const iters = new Map<number, number>();
  let nextIt = 100;
  const bridge = handleBridge(
    {
      methods: {
        "game/Names.all()Ljava/util/NavigableSet;": () => 1,
        "java/lang/Iterable.iterator()Ljava/util/Iterator;": () => (iters.set(++nextIt, 0), nextIt),
        "java/util/Iterator.hasNext()Z": (s) => (iters.get(s as number)! < data.length ? 1 : 0),
        "java/util/Iterator.next()Ljava/lang/Object;": (s) => {
          const i = iters.get(s as number)!;
          iters.set(s as number, i + 1);
          return data[i];
        },
        "java/util/Collection.size()I": () => data.length,
        "java/util/Collection.contains(Ljava/lang/Object;)Z": (_s, a) => (data.includes(a[0] as number) ? 1 : 0),
      },
    },
    refs,
  );
  const vm = new Interp(bridge);
  for (const f of files(join(dir, "out/mod"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Walk", "go", "()Ljava/lang/String;", undefined, []), "3:3:true:3:true:33true");
});

test("a mod renderer provider that fails falls back to the game's own provider, not null (BetterBlockEntities, run 49045084209)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-alt-"));
  const P = "net/minecraft/client/renderer/blockentity";
  put(join(dir, `src/${P}/BlockEntityRendererProvider.java`), `package net.minecraft.client.renderer.blockentity; public interface BlockEntityRendererProvider { Object create(Object ctx); }`);
  put(join(dir, `src/${P}/BlockEntityRenderers.java`), `package net.minecraft.client.renderer.blockentity; public class BlockEntityRenderers { public static void register(Object type, BlockEntityRendererProvider p) {} }`);
  put(join(dir, "src/game/Missing.java"), `package game; public class Missing { public static Object make() { return null; } }`);
  put(join(dir, "src/mod/Reg.java"), `package mod;
public class Reg {
  public static void go(Object chest, Object pot) {
    net.minecraft.client.renderer.blockentity.BlockEntityRenderers.register(chest, ctx -> game.Missing.make());
    net.minecraft.client.renderer.blockentity.BlockEntityRenderers.register(pot, ctx -> ctx);
  }
}`);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const objs: Record<string, unknown>[] = [{ name: "null" }, { name: "PROVIDERS" }, { name: "chest" }, { name: "pot" }, { name: "vanilla chest provider" }, { name: "vanilla chest renderer" }];
  const refs = new HandleRefs();
  const IFACE = `${P}/BlockEntityRendererProvider`;
  const specs: PeerSpec[] = [{ key: `java/lang/Object&${IFACE}`, super: "java/lang/Object", interfaces: [IFACE], ancestors: [IFACE], ctors: { "()V": (o) => objs.push({ o }) - 1 }, methods: [{ name: "create", desc: "(Ljava/lang/Object;)Ljava/lang/Object;", abstract: true }], fields: {} }];
  const peers = new PeerHost(specs, refs);
  let struck = 0;
  peers.guard = (_vm, _w, run, fallback) => {
    try {
      return run();
    } catch {
      struck++;
      return fallback();
    }
  };
  const registered = new Map<number, number>();
  const bridge = handleBridge(
    {
      methods: {
        [`${P}/BlockEntityRenderers.register(Ljava/lang/Object;L${IFACE};)V`]: (_s, a) => void registered.set(a[0] as number, a[1] as number),
        "java/util/Map.get(Ljava/lang/Object;)Ljava/lang/Object;": (_s, a) => (a[0] === 2 ? 4 : 0),
        [`${IFACE}.create(Ljava/lang/Object;)Ljava/lang/Object;`]: (s) => (s === 4 ? 5 : 0),
      },
      fields: { [`${P}/BlockEntityRenderers.PROVIDERS:Ljava/util/Map;`]: { get: () => 1 } },
    },
    refs,
  );
  const vm = new Interp(bridge);
  for (const f of files(join(dir, "out/mod"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.call("mod/Reg", "go", "(Ljava/lang/Object;Ljava/lang/Object;)V", undefined, [refs.ref("game/T", 2), refs.ref("game/T", 3)]);
  const chestPeer = objs[registered.get(2)!].o as number;
  const potPeer = objs[registered.get(3)!].o as number;
  assert.equal(peers.call(chestPeer, 0, [0]), 5, "the mod's chest provider failed: the game's own chest renderer, not null");
  assert.equal(struck, 1);
  assert.equal(peers.call(potPeer, 0, [3]), 3, "a working mod provider still runs (and has no fallback)");
});

test("Map.containsValue and forEach on a game map the build bridges only get/entrySet (Skyboxify, run 49045084209)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-map-"));
  put(join(dir, "src/game/Dims.java"), `package game; public class Dims { public static java.util.Map<Object, Object> map() { return null; } }`);
  put(join(dir, "src/mod/Sky.java"), `package mod;
public class Sky {
  public static String go() {
    java.util.Map<Object, Object> m = game.Dims.map();
    StringBuilder b = new StringBuilder();
    int[] n = {0};
    m.forEach((k, v) -> n[0]++);
    Object v = m.entrySet().iterator().next().getValue();
    return m.containsValue(v) + ":" + m.containsValue(new Object()) + ":" + n[0];
  }
}`);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const refs = new HandleRefs();
  const entries: [number, number][] = [[1, 21], [2, 22]];
  // Handles: 50 = the map, 60 = its entry set, 70+i = entry i, 100+ = iterators.
  const iters = new Map<number, number>();
  let nextIt = 100;
  const bridge = handleBridge(
    {
      methods: {
        "game/Dims.map()Ljava/util/Map;": () => 50,
        "java/util/Map.entrySet()Ljava/util/Set;": () => 60,
        "java/lang/Iterable.iterator()Ljava/util/Iterator;": () => (iters.set(++nextIt, 0), nextIt),
        "java/util/Iterator.hasNext()Z": (s) => (iters.get(s as number)! < entries.length ? 1 : 0),
        "java/util/Iterator.next()Ljava/lang/Object;": (s) => {
          const i = iters.get(s as number)!;
          iters.set(s as number, i + 1);
          return 70 + i;
        },
        "java/util/Map$Entry.getKey()Ljava/lang/Object;": (s) => 200 + entries[(s as number) - 70][0],
        "java/util/Map$Entry.getValue()Ljava/lang/Object;": (s) => 300 + entries[(s as number) - 70][1],
      },
    },
    refs,
  );
  const vm = new Interp(bridge);
  for (const f of files(join(dir, "out/mod"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Sky", "go", "()Ljava/lang/String;", undefined, []), "true:false:2");
});

test("a library mod's accessor mixin works in the mods that use its classes (YACL's TabNavigationBarAccessor, run 49045084209)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "peers-libmixin-"));
  put(join(dir, "src/game/Bar.java"), `package game; public class Bar { protected int w; }`);
  put(join(dir, "src/lib/BarAccessor.java"), `package lib;
@org.spongepowered.asm.mixin.Mixin(game.Bar.class)
public interface BarAccessor { @org.spongepowered.asm.mixin.gen.Accessor("w") int lib$getW(); }`);
  put(join(dir, "src/lib/L.java"), `package lib; public class L { public static int check(Object o) { return o instanceof BarAccessor ? ((BarAccessor) o).lib$getW() : -1; } }`);
  put(join(dir, "src/user/U.java"), `package user; public class U { public static int go(Object o) { return lib.L.check(o); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const refs = new HandleRefs();
  const bridge = handleBridge({ methods: {}, fields: { "game/Bar.w:I": { get: () => 7 } } }, refs);
  const lib = new Interp(bridge);
  for (const f of files(join(dir, "out/lib"), ".class")) if (!f.endsWith("BarAccessor.class")) lib.addClass(parseClass(new Uint8Array(readFileSync(f))));
  lib.addClass(parseClass(new Uint8Array(readFileSync(join(dir, "out/lib/BarAccessor.class")))));
  lib.addMixin(mixinView(readMixinClass(parseClass(new Uint8Array(readFileSync(join(dir, "out/lib/BarAccessor.class")))))!));
  const user = new Interp(bridge);
  for (const f of files(join(dir, "out/user"), ".class")) user.addClass(parseClass(new Uint8Array(readFileSync(f))));
  user.importFrom(lib);
  const bar = refs.ref("game/Bar", 5);
  assert.equal(user.call("user/U", "go", "(Ljava/lang/Object;)I", undefined, [bar]), 7);
});

test("a mod's logger handed to the game as an slf4j Logger is the game's own logger (CraftPresence, run 49045084209)", async () => {
  const { unwrapValue } = await import("../src/runtime/handles.ts");
  const { JLogger } = await import("../src/runtime/jutil.ts");
  const refs = new HandleRefs();
  const bridge = handleBridge({ methods: { "com/mojang/logging/LogUtils.getLogger()Lorg/slf4j/Logger;": () => 42 } }, refs);
  const vm = new Interp(bridge);
  assert.equal(unwrapValue(refs, new JLogger("craftpresence", "slf4j"), "Lorg/slf4j/Logger;", vm), 42);
});
