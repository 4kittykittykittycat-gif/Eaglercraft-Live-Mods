import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { generateHooks } from "../src/hookgen/hookgen.ts";
import type { HookTable } from "../src/runtime/hooktable.ts";
import { javaAvailable } from "./helpers.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const decl = JSON.parse(readFileSync(join(root, "spikes/wasm-hooks/hooks.decl.json"), "utf8")) as HookTable;
const java = javaAvailable();
const run = (cmd: string, args: string[]) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));

function compileToy(): { dir: string; classes: Map<string, Uint8Array> } {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-"));
  run("javac", ["--release", "21", "-d", join(dir, "vanilla"), ...files(join(root, "spikes/wasm-hooks/game/src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "vanilla"), ".class")) classes.set(relative(join(dir, "vanilla"), f).slice(0, -6).split("\\").join("/"), new Uint8Array(readFileSync(f)));
  return { dir, classes };
}

test("hookgen: vanilla toy game -> hooked classes + generated Java -> runs on the JVM with verification (26 checks)", { skip: !java && "no java on PATH" }, () => {
  const { dir, classes } = compileToy();
  const r = generateHooks(classes, decl, { backend: "jvm", entry: "spike/Main" });
  const put = (p: string, d: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "src", p), t);
  put(join(dir, "bridge.json"), JSON.stringify(r.bridge, null, 2));
  run("javac", ["--release", "21", "-cp", join(dir, "hooked"), "-d", join(dir, "gen"), ...files(join(dir, "src"), ".java")]);
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "test"), join(root, "spikes/wasm-hooks/jvm-test/HookgenJvmTest.java")]);
  const out = run("java", ["-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "test")].join(":"), "HookgenJvmTest", join(dir, "bridge.json")]);
  assert.match(out, /^OK 26 checks/m);
  // Game-side instanceof and runtime class names for the page (handles.ts isInstance / getClass).
  put(
    join(dir, "isa/IsATest.java"),
    `public class IsATest { public static void main(String[] a) {
  Object mc = net.minecraft.client.Minecraft.getInstance();
  System.out.println(modlab.gen.Exports.isA(mc, "net/minecraft/client/Minecraft") + "," + modlab.gen.Exports.isA(new Object(), "net/minecraft/client/Minecraft") + "," + modlab.gen.Exports.isA(mc, "no/such/Type") + "," + modlab.gen.Exports.isA(null, "net/minecraft/client/Minecraft"));
} }`,
  );
  run("javac", ["--release", "21", "-cp", `${join(dir, "hooked")}:${join(dir, "gen")}`, "-d", join(dir, "isa-out"), join(dir, "isa/IsATest.java")]);
  assert.equal(run("java", ["-cp", [join(dir, "hooked"), join(dir, "gen"), join(dir, "isa-out")].join(":"), "IsATest"]).trim(), "1,0,-1,0");
  assert.match(r.sources.get("modlab/gen/Exports.java")!, /public static String lmClassOf\(int h\)/);
  // Resolved table: call sites know whether they're static; every hook kept its id.
  assert.deepEqual(r.table.hooks.map((h) => h.id), [0, 1, 2, 3, 4, 5, 6, 7, 8]);
  assert.equal(r.table.hooks.find((h) => h.id === 6)?.targetStatic, false);
});

test("hookgen: teavm backend emits @JSBody natives and @JSExport exports", { skip: !java && "no java on PATH" }, () => {
  const { classes } = compileToy();
  const r = generateHooks(classes, decl, { backend: "teavm", entry: "spike/Main" });
  const n = r.sources.get("modlab/gen/N.java")!;
  const e = r.sources.get("modlab/gen/Exports.java")!;
  assert.match(n, /@org\.teavm\.jso\.JSBody\(params = \{"id", "self", "recv", "a0", "a1", "a2", "a3", "e0", "e1"\}, script = "globalThis\.modlab\.fireCall\(id, self, recv, \[a0, a1, a2, a3\], \[e0, e1\]\); return 0;"\)/);
  assert.match(e, /@org\.teavm\.jso\.JSExport\n {2}public static void setHook\(int id, int on\)/);
  assert.match(e, /public static int frame\(float a0\)/);
  assert.ok(!r.sources.has("modlab/gen/JvmDispatch.java"));
});

test("hookgen refuses what it can't hook safely", { skip: !java && "no java on PATH" }, () => {
  const { classes } = compileToy();
  const one = (h: Partial<HookTable["hooks"][number]>) => generateHooks(classes, { ...decl, hooks: [{ id: 0, owner: "net/minecraft/client/gui/Gui", method: "render(Lnet/minecraft/client/gui/GuiGraphics;F)V", at: "HEAD", ...h } as HookTable["hooks"][number]], classes: {} }, { backend: "jvm" });
  assert.throws(() => one({ method: "nope()V" }), /method not found/);
  assert.throws(() => one({ method: "<init>()V" }), /constructors/);
  assert.throws(() => one({ at: "INVOKE", target: "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V", ordinal: 3 }), /not found/);
  assert.throws(() => one({ at: "CONSTANT", constant: { int: 42 } }), /constant .* not found/);
  assert.throws(() => generateHooks(classes, { ...decl, hooks: [decl.hooks[0], { ...decl.hooks[1], id: 0 }] }, { backend: "jvm" }), /duplicate hook id/);
});

test("hookgen resolves name-only hooks, call targets and bridge members against the real classes", { skip: !java && "no java on PATH" }, () => {
  const { classes } = compileToy();
  const loose: HookTable = {
    ...decl,
    hooks: [
      { id: 0, owner: "net/minecraft/client/Minecraft", method: "tick", at: "HEAD", cancellable: true },
      { id: 1, owner: "net/minecraft/client/gui/Gui", method: "renderTitle", at: "INVOKE", target: "Lnet/minecraft/client/gui/GuiGraphics;drawString", ordinal: 0 },
    ],
    classes: { "net/minecraft/client/Minecraft": ["getInstance", "fps"], "net/minecraft/client/gui/GuiGraphics": ["drawString"] },
  };
  const r = generateHooks(classes, loose, { backend: "teavm" });
  assert.equal(r.table.hooks[0].method, "tick()V");
  assert.equal(r.table.hooks[1].method, "renderTitle(Lnet/minecraft/client/gui/GuiGraphics;I)V");
  assert.equal(r.table.hooks[1].target, "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V");
  assert.ok(r.bridge.methods["net/minecraft/client/Minecraft.getInstance()Lnet/minecraft/client/Minecraft;"]);
  assert.ok(r.bridge.fields["net/minecraft/client/Minecraft.fps:I"]);
  assert.ok(r.bridge.methods["net/minecraft/client/gui/GuiGraphics.drawString(Ljava/lang/String;III)V"]);
  // Self-install: one @JSFunctor dispatcher per signature shape; a name table maps names to (shape, id).
  const install = r.sources.get("modlab/gen/Install.java")!;
  assert.match(install, /@org\.teavm\.jso\.JSFunctor/);
  assert.match(install, /case \d+: Exports\.setHook\(a0, a1\); return;/);
  assert.match(install, /names\("[^"]*\bsetHook \d+ \d+/);
  assert.doesNotMatch(install, /Exports::/);
  // Install runs from the first hook on a client-only class (the server build never reaches it).
  assert.match(r.sources.get("modlab/gen/Hooks.java")!, /static void install\(\) \{\s+installed = true;\s+Install\.run\(\);/);
  assert.match(r.sources.get("modlab/gen/Hooks.java")!, /m0\(net\.minecraft\.client\.Minecraft self\)( throws Throwable)? \{\s+if \(!installed\) install\(\);/);
  assert.doesNotMatch(r.sources.get("modlab/gen/Hooks.java")!, /static \{\s+Install\.run/);
  // Ambiguity is an error, not a guess.
  assert.throws(() => generateHooks(classes, { ...decl, hooks: [{ id: 0, owner: "net/minecraft/client/Minecraft", method: "nope", at: "HEAD" }], classes: {} }, { backend: "teavm" }), /no such method; methods: .*getFps/);
});

test("hookgen java hooks call compiled-in Java (always on, errors contained) and widen-only members become public", { skip: !java && "no java on PATH" }, () => {
  const { dir, classes } = compileToy();
  const d: HookTable = {
    ...decl,
    hooks: decl.hooks.filter((h) => h.id === 2),
    javaHooks: [
      { owner: "net/minecraft/client/Minecraft", method: "tick", at: "HEAD", call: "probe/Probe.beforeTick" },
      { owner: "net/minecraft/client/Minecraft", method: "tick", at: "TAIL", call: "probe/Probe.afterTick" },
      { owner: "net/minecraft/client/Minecraft", method: "getFps", at: "TAIL", call: "probe/Probe.boom" },
      { owner: "net/minecraft/client/Minecraft", method: "getLaunchedVersion", at: "RETURN", call: "probe/Probe.version", modifyReturn: true },
    ],
    widen: { "net/minecraft/client/Minecraft": ["INSTANCE"] },
    jdk: { "java/util/List": ["size()I", "add(Ljava/lang/Object;)Z", "get(I)Ljava/lang/Object;"], "java/util/Map$Entry": ["getKey()Ljava/lang/Object;"], "javax/evil/Thing": ["x()V"] },
  };
  const r = generateHooks(classes, d, { backend: "jvm", lenient: true });
  assert.equal(r.table.javaHooks, undefined);
  assert.equal(r.table.widen, undefined);
  assert.equal(r.table.jdk, undefined);
  for (const k of ["java/util/List.size()I", "java/util/List.add(Ljava/lang/Object;)Z", "java/util/List.get(I)Ljava/lang/Object;", "java/util/Map$Entry.getKey()Ljava/lang/Object;"]) assert.ok(r.bridge.methods[k], k);
  assert.ok(!Object.keys(r.bridge.methods).some((k) => k.startsWith("javax/")), "only java/util and java/lang owners");
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  for (const [n, b] of r.classes) put(join(dir, "jh", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "jhsrc", p), t);
  put(
    join(dir, "jhsrc/probe/Probe.java"),
    `package probe;
import net.minecraft.client.Minecraft;
public class Probe {
  public static int before, after;
  public static void beforeTick(Minecraft mc) { if (mc == Minecraft.INSTANCE) before++; }
  public static void afterTick(Minecraft mc) { after = mc.ticks; }
  public static void boom(Minecraft mc) { throw new IllegalStateException("ui bug"); }
  public static String version(Minecraft mc, String v) { return v + "+livemods"; }
  public static void main(String[] a) {
    Minecraft mc = Minecraft.getInstance();
    for (int i = 0; i < 3; i++) Minecraft.bench(1, 1);
    int fps = mc.getFps();
    System.out.println("before=" + before + " after=" + after + " fps=" + fps + " version=" + mc.getLaunchedVersion());
  }
}
`,
  );
  run("javac", ["--release", "21", "-cp", join(dir, "jh"), "-d", join(dir, "jhout"), ...files(join(dir, "jhsrc"), ".java")]);
  const out = execFileSync("java", ["-cp", [join(dir, "jh"), join(dir, "jhout")].join(":"), "probe.Probe"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.match(out, /before=3 after=3 fps=1234 version=26\.2\+livemods/);
});

test("hookgen bridges inherited members under the owner mods use, and lenient mode skips what doesn't resolve", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-inh-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Base.java"), "package g; public class Base { protected int hunger = 7; int food() { return hunger; } }");
  put(join(dir, "src/g/Player.java"), "package g; public class Player extends Base { String name; Player(String name) { this.name = name; } public void tick() {} }");
  put(join(dir, "src/g/Thing.java"), "package g; public abstract class Thing { Thing() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "classes"), ".class")) classes.set(relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f)));
  const d: HookTable = {
    ...decl,
    hooks: [
      { id: 0, owner: "g/Player", method: "tick", at: "HEAD" },
      { id: 1, owner: "g/Player", method: "nope", at: "HEAD" },
      { id: 2, owner: "g/Missing", method: "x", at: "HEAD" },
    ],
    classes: { "g/Player": ["food()I", "hunger:I", "food", "gone()V", "<init>(Ljava/lang/String;)V", "<init>(I)V"], "g/Thing": ["<init>()V"] },
  };
  assert.throws(() => generateHooks(classes, d, { backend: "jvm" }), /nope|no such method/);
  const r = generateHooks(classes, d, { backend: "jvm", lenient: true });
  assert.deepEqual(r.table.hooks.map((h) => h.id), [0]);
  assert.ok(r.bridge.methods["g/Player.food()I"]);
  assert.ok(r.bridge.fields["g/Player.hunger:I"]);
  // Not declared anywhere we can see: assumed inherited from Java; javac decides (here it can't compile,
  // so the build's retry loop would exclude it, as below).
  assert.ok(r.bridge.methods["g/Player.gone()V"] && r.report.some((l) => l.includes("gone()V: not declared")));
  // Constructors: a concrete class's own ones (widened to public); abstract classes are skipped.
  assert.deepEqual(Object.keys(r.bridge.ctors ?? {}), ["g/Player.<init>(Ljava/lang/String;)V"]);
  assert.ok(r.report.some((l) => l.includes("g/Thing.<init>()V: abstract")) && r.report.some((l) => l.includes("<init>(I)V")));
  assert.ok(r.report.some((l) => l.startsWith("skipped hook 1")) && r.report.some((l) => l.startsWith("skipped hook 2")));
  const r2 = generateHooks(classes, d, { backend: "jvm", lenient: true, excludeBridge: new Set(["g/Player.gone()V"]) });
  assert.ok(!r2.bridge.methods["g/Player.gone()V"]);
  for (const [n, b] of r2.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r2.sources) put(join(dir, "gen", p), t);
  run("javac", ["--release", "21", "-cp", join(dir, "hooked"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
});

test("hookgen INVOKE_STRING: the call site right after the given string constant; matching binds only that hook", { skip: !java && "no java on PATH" }, async () => {
  const { matchHooks } = await import("../src/runtime/hooktable.ts");
  const dir = mkdtempSync(join(tmpdir(), "hookgen-ldc-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Prof.java"), 'package g; public class Prof { public static final StringBuilder LOG = new StringBuilder(); public static void push(String s) { LOG.append(s).append(","); } public static void frame() { push("world"); push("hud"); push("chat"); } }');
  run("javac", ["--release", "21", "-d", join(dir, "classes"), join(dir, "src/g/Prof.java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "classes"), ".class")) classes.set(relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f)));
  const T = "Lg/Prof;push(Ljava/lang/String;)V";
  const d: HookTable = {
    ...decl,
    hooks: [
      { id: 1, owner: "g/Prof", method: "frame()V", at: "INVOKE", target: T, ldc: "hud", ordinal: 0 },
      { id: 2, owner: "g/Prof", method: "frame()V", at: "INVOKE", target: T, ldc: "nothing", ordinal: 0 },
      { id: 3, owner: "g/Prof", method: "frame()V", at: "INVOKE", target: T, ldc: "hud", ordinal: 1 },
    ],
    classes: {},
  };
  const r = generateHooks(classes, d, { backend: "jvm", lenient: true });
  assert.deepEqual(r.table.hooks.map((h) => h.id), [1], r.report.join("\n"));
  assert.ok(r.report.some((l) => l.includes('after "nothing"')));
  // An @Inject at INVOKE_STRING "hud" binds hook 1; a plain INVOKE injector doesn't.
  const sel = { raw: "frame", name: "frame" };
  const inj = (value: string, args: string[]) => ({ kind: "inject", at: [{ value, target: { raw: T, owner: "g/Prof", name: "push", desc: "(Ljava/lang/String;)V" }, args }], extra: {} }) as never;
  assert.deepEqual(matchHooks(r.table.hooks, "g/Prof", sel as never, inj("INVOKE_STRING", ["ldc=hud"]), (inj("INVOKE_STRING", ["ldc=hud"]) as { at: never[] }).at[0]).map((h) => h.id), [1]);
  assert.deepEqual(matchHooks(r.table.hooks, "g/Prof", sel as never, inj("INVOKE", []), (inj("INVOKE", []) as { at: never[] }).at[0]).map((h) => h.id), []);
});

test("hookgen Java hooks on shared classes go through slots: the server build never sees their target", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-slot-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Repo.java"), 'package g; import java.util.*; public class Repo { public List<String> open() { return new ArrayList<>(List.of("vanilla")); } }');
  put(join(dir, "src/net/minecraft/client/Main.java"), "package net.minecraft.client; public class Main { public void tick() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "classes"), ".class")) classes.set(relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f)));
  const d: HookTable = {
    ...decl,
    hooks: [{ id: 0, owner: "net/minecraft/client/Main", method: "tick", at: "HEAD" }],
    classes: {},
    javaHooks: [{ owner: "g/Repo", method: "open", at: "RETURN", call: "probe/Packs.add", modifyReturn: true }],
  };
  // TeaVM: Hooks refers to the target only through the slot; JavaSlots (filled by Install) names it.
  const t = generateHooks(classes, d, { backend: "teavm" });
  const hooksJava = t.sources.get("modlab/gen/Hooks.java")!;
  assert.doesNotMatch(hooksJava, /probe\.Packs/);
  assert.match(hooksJava, /public interface JH0 \{\s+java\.util\.List call\(g\.Repo self, java\.util\.List r\);/);
  assert.match(t.sources.get("modlab/gen/JavaSlots.java")!, /Hooks\.jh0 = \(self, r\) -> probe\.Packs\.add\(self, r\);/);
  assert.match(t.sources.get("modlab/gen/Install.java")!, /done = true;\s+W\.off = W\.never\(\);\s+if \(W\.off\) W\.keep\(\);\s+JavaSlots\.fill\(\);/);
  // JVM (no server build): the slots are filled at class init, and the hook replaces the value.
  const r = generateHooks(classes, d, { backend: "jvm" });
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, src] of r.sources) put(join(dir, "gen", p), src);
  put(join(dir, "gen/probe/Packs.java"), 'package probe; import java.util.*; public class Packs { public static List<String> add(g.Repo repo, List<String> packs) { List<String> out = new ArrayList<>(packs); out.add("livemods"); return out; } public static void main(String[] a) { System.out.println(new g.Repo().open()); } }');
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
  const out = execFileSync("java", ["-cp", [join(dir, "hooked"), join(dir, "genout")].join(":"), "probe.Packs"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  assert.equal(out.trim(), "[vanilla, livemods]");
});

test("hookgen bridges public members of the game's libraries without rewriting them", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-lib-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "lib/lib/Json.java"), "package lib; public class Json { public static String quote(String s) { return '\"' + s + '\"'; } static int hidden() { return 1; } public Json() {} public String name() { return \"json\"; } }");
  put(join(dir, "lib/lib/Base.java"), "package lib; public class Base { public int size() { return 3; } }");
  put(join(dir, "src/g/Game.java"), "package g; public class Game extends lib.Base { public void tick() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "libout"), ...files(join(dir, "lib"), ".java")]);
  run("javac", ["--release", "21", "-cp", join(dir, "libout"), "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const load = (root: string) => new Map(files(root, ".class").map((f) => [relative(root, f).slice(0, -6), new Uint8Array(readFileSync(f))] as const));
  const classes = load(join(dir, "classes"));
  const libs = load(join(dir, "libout"));
  const d: HookTable = {
    ...decl,
    hooks: [{ id: 0, owner: "g/Game", method: "tick", at: "HEAD" }, { id: 1, owner: "lib/Json", method: "name", at: "HEAD" }],
    classes: { "lib/Json": ["quote(Ljava/lang/String;)Ljava/lang/String;", "hidden()I", "<init>()V", "name()Ljava/lang/String;"], "g/Game": ["size()I"] },
  };
  const r = generateHooks(classes, d, { backend: "jvm", lenient: true, libs });
  assert.deepEqual(r.table.hooks.map((h) => h.id), [0], "library classes are never hooked");
  assert.ok(r.bridge.methods["lib/Json.quote(Ljava/lang/String;)Ljava/lang/String;"]);
  assert.ok(r.bridge.methods["lib/Json.name()Ljava/lang/String;"]);
  assert.ok(r.bridge.ctors?.["lib/Json.<init>()V"]);
  assert.ok(r.bridge.methods["g/Game.size()I"], "inherited from a library superclass");
  assert.ok(!r.bridge.methods["lib/Json.hidden()I"] && r.report.some((l) => l.includes("hidden()I: library member isn't public")));
  assert.ok(![...r.classes.keys()].some((k) => k.startsWith("lib/")), "no library class in the output");
  assert.deepEqual(Object.keys(r.table.classes).sort(), ["g/Game", "lib/Json"]);
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "gen", p), t);
  run("javac", ["--release", "21", "-nowarn", "-cp", [join(dir, "hooked"), join(dir, "libout")].join(":"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
});

test("hookgen: a private or protected nested class it bridges becomes callable (InnerClasses access too)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-nested-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Biome.java"), "package g; public class Biome { private static final class Climate { float downfall() { return 0.5f; } } protected abstract static class Entry { public int size() { return 1; } } protected static class Slot {} public void pick(Slot s) {} public void tick() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), join(dir, "src/g/Biome.java")]);
  const classes = new Map(files(join(dir, "classes"), ".class").map((f) => [relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f))] as const));
  const d: HookTable = { ...decl, hooks: [{ id: 0, owner: "g/Biome", method: "tick", at: "HEAD" }], classes: { "g/Biome$Climate": ["downfall()F"], "g/Biome$Entry": ["size()I"], "g/Biome": ["pick(Lg/Biome$Slot;)V"] } };
  const r = generateHooks(classes, d, { backend: "jvm" });
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "gen", p), t);
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
});

test("hookgen never bridges the safety deny-list (links/files without a prompt, clipboard, login tokens)", async () => {
  const { BRIDGE_DENY } = await import("../src/hookgen/hookgen.ts");
  const denied = (k: string) => BRIDGE_DENY.some((re) => re.test(k));
  assert.ok(denied("net/minecraft/Util$OS.openUri(Ljava/net/URI;)V"));
  assert.ok(denied("net/minecraft/client/KeyboardHandler.getClipboard()Ljava/lang/String;"));
  assert.ok(denied("net/minecraft/client/User.getAccessToken()Ljava/lang/String;"));
  assert.ok(!denied("net/minecraft/client/Minecraft.getInstance()Lnet/minecraft/client/Minecraft;"));
  assert.ok(!denied("net/minecraft/network/chat/ClickEvent$OpenUrl.<init>(Ljava/net/URI;)V"), "chat links ask the player first");
});

test("hookgen: <enumconstants> bridges every constant of a game enum, in declaration order", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-enum-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Color.java"), "package g; public enum Color { RED, GREEN, BLUE; public static final Color DEFAULT = GREEN; }");
  put(join(dir, "src/g/Game.java"), "package g; public class Game { public void tick() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const classes = new Map(files(join(dir, "classes"), ".class").map((f) => [relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f))] as const));
  const d: HookTable = { ...decl, hooks: [{ id: 0, owner: "g/Game", method: "tick", at: "HEAD" }], classes: { "g/Color": ["BLUE:Lg/Color;", "<enumconstants>"], "g/Game": ["<enumconstants>"] } };
  const r = generateHooks(classes, d, { backend: "jvm", lenient: true });
  assert.deepEqual(r.table.classes["g/Color"], ["RED:Lg/Color;", "GREEN:Lg/Color;", "BLUE:Lg/Color;"], "constants only (not DEFAULT), ordinal order");
  assert.deepEqual(r.table.classes["g/Game"], [], "not an enum: nothing added");
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "gen", p), t);
  run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
});

test("hookgen: compiler bridge methods and generic overloads Java finds ambiguous still compile (ListTag.add(Object), CycleButton.builder)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-erasure-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/g/Tag.java"), "package g; public interface Tag {}");
  put(join(dir, "src/g/ListTag.java"), "package g; public class ListTag extends java.util.AbstractList<Tag> { final java.util.ArrayList<Tag> l = new java.util.ArrayList<>(); public boolean add(Tag t) { return l.add(t); } public Tag get(int i) { return l.get(i); } public int size() { return l.size(); } public void tick() {} }");
  put(join(dir, "src/g/Cycle.java"), "package g; public class Cycle<T> { public static <T> Cycle<T> builder(java.util.function.Function<T, String> f, java.util.function.Supplier<T> s) { return new Cycle<>(); } public static <T> Cycle<T> builder(java.util.function.Function<T, String> f, T initial) { return new Cycle<>(); } }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const classes = new Map(files(join(dir, "classes"), ".class").map((f) => [relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f))] as const));
  const d: HookTable = { ...decl, hooks: [{ id: 0, owner: "g/ListTag", method: "tick", at: "HEAD" }], classes: { "g/ListTag": ["add(Ljava/lang/Object;)Z"], "g/Cycle": ["builder(Ljava/util/function/Function;Ljava/util/function/Supplier;)Lg/Cycle;", "builder(Ljava/util/function/Function;Ljava/lang/Object;)Lg/Cycle;"] } };
  const r = generateHooks(classes, d, { backend: "jvm" });
  for (const [n, b] of r.classes) put(join(dir, "hooked", `${n}.class`), b);
  for (const [p, t] of r.sources) put(join(dir, "gen", p), t);
  try {
    run("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "hooked"), "-d", join(dir, "genout"), ...files(join(dir, "gen"), ".java")]);
  } catch (e) {
    assert.fail(String((e as { stderr?: string }).stderr ?? e));
  }
  // and the right overload is the one called: the Supplier one for the Supplier key
  const exp = r.sources.get("modlab/gen/Exports.java")!;
  assert.match(exp, /Cycle\.<Object>builder\(.*Supplier<Object>\) H\.get\(a1\)\)::get\)/);
  assert.match(exp, /Cycle\.<Object>builder\(.*\(\(Object\) H\.get\(a1\)\)\)/);
  assert.match(exp, /\(\(g\.ListTag\) H\.get\(self\)\)\.add\(\(\(g\.Tag\) H\.get\(a0\)\)\)/);
});

test("hookgen: real clients spill generated game functions into E<k> classes, dispatched from Dsp<k>", { skip: !java && "no java on PATH" }, () => {
  const { classes } = compileToy();
  const r = generateHooks(classes, decl, { backend: "teavm", jsExports: false });
  const files = r.sources;
  const e0 = files.get("modlab/gen/E0.java");
  assert.ok(e0, [...files.keys()].join(", "));
  const exp = files.get("modlab/gen/Exports.java")!;
  const moved = [...e0.matchAll(/public static \S+ ((?:o|b|g|s|n)\d+)\(/g)].map((m) => m[1]);
  assert.ok(moved.length > 0);
  for (const name of moved) {
    assert.ok(!new RegExp(`public static \\S+ ${name}\\(`).test(exp), `${name} also in Exports`);
    const dispatch = [...files].filter(([k]) => /\/(Install|Dsp\d+)\.java$/.test(k)).map(([, v]) => v).join("\n");
    assert.match(dispatch, new RegExp(`E0\\.${name}\\(`));
  }
  assert.ok(!/^\s+lastError = /m.test(e0), "E classes set Exports.lastError");
  assert.match(exp, /static Throwable lastError;/);
});

test("hookgen: a hook on a server class registers the generic functions in the server's worker only (ServerInstall), never Install's client ones", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "hookgen-server-"));
  const put = (p: string, data: string | Uint8Array) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, data));
  put(join(dir, "src/net/minecraft/client/Main.java"), "package net.minecraft.client; public class Main { public void tick() {} }");
  put(join(dir, "src/net/minecraft/server/Bootstrap.java"), "package net.minecraft.server; public class Bootstrap { public static void bootStrap() {} }");
  run("javac", ["--release", "21", "-d", join(dir, "classes"), ...files(join(dir, "src"), ".java")]);
  const classes = new Map<string, Uint8Array>();
  for (const f of files(join(dir, "classes"), ".class")) classes.set(relative(join(dir, "classes"), f).slice(0, -6), new Uint8Array(readFileSync(f)));
  const d: HookTable = {
    ...decl,
    hooks: [
      { id: 0, owner: "net/minecraft/client/Main", method: "tick", at: "HEAD" },
      { id: 1, owner: "net/minecraft/server/Bootstrap", method: "bootStrap", at: "HEAD" },
    ],
    classes: { "net/minecraft/client/Main": ["tick"] },
  };
  const t = generateHooks(classes, d, { backend: "teavm" });
  const hooksJava = t.sources.get("modlab/gen/Hooks.java")!;
  // The server class's hook registers through ServerInstall, the client class's through Install.
  const serverHook = hooksJava.slice(hooksJava.indexOf("net/minecraft/server/Bootstrap.bootStrap"));
  assert.match(serverHook.slice(0, 400), /if \(!serverInstalled\) serverInstall\(\);/);
  assert.doesNotMatch(serverHook.slice(0, 400), /install\(\);\n(?!.*serverInstall)/);
  const si = t.sources.get("modlab/gen/ServerInstall.java")!;
  assert.match(si, /final class ServerInstall/);
  assert.match(si, /if \(!inWorker\(\)\) return;\s+W\.off = W\.never\(\);\s+if \(W\.off\) W\.keep\(\);/);
  assert.doesNotMatch(si, /JavaSlots/);
  assert.match(si, /setHook/);
  assert.match(si, /lmStr/);
  // Nothing that names a game class (the client's bridge member, isA over game types).
  assert.doesNotMatch(si, /net\.minecraft|lmIsA|tick/);
});

test("hookgen: a cut-off member descriptor is skipped, not a build failure (run 49024177721)", { skip: !java && "no java on PATH" }, () => {
  const { classes } = compileToy();
  const r = generateHooks(classes, { ...decl, hooks: [], classes: { "net/minecraft/client/gui/Gui": ["updateSimulation(I", "bogus:Q"] } }, { backend: "jvm", lenient: true } as Parameters<typeof generateHooks>[2]);
  assert.ok(r.report.some((l) => /updateSimulation\(I/.test(l)), r.report.join("\n"));
});
