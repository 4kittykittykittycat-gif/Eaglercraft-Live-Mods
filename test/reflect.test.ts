import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError, HostRef } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

// A config library's pattern (AutoConfig-style): annotations on the class and fields, read and written by reflection.
const SRC: Record<string, string> = {
  "mod/Config.java": `package mod;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) @Target(ElementType.TYPE)
public @interface Config { String name(); int version() default 3; String[] tags() default {"a", "b"}; }`,
  "mod/Entry.java": `package mod;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) @Target(ElementType.FIELD)
public @interface Entry { int min() default 0; int max() default 100; Kind kind() default Kind.SLIDER; }`,
  "mod/Kind.java": `package mod;
public enum Kind { SLIDER, TOGGLE }`,
  "mod/Hidden.java": `package mod;
import java.lang.annotation.*;
@Retention(RetentionPolicy.CLASS) @Target(ElementType.FIELD)
public @interface Hidden {}`,
  "mod/MyConfig.java": `package mod;
@Config(name = "mymod")
public class MyConfig {
  @Entry(min = 1, max = 10) public int speed = 5;
  @Entry(kind = Kind.TOGGLE) public boolean enabled = true;
  @Hidden public String label = "x";
  public static transient int counter;
  public MyConfig() {}
  public MyConfig(int s) { speed = s; }
  public int twice(int k) { return speed * k; }
}`,
  "mod/Main.java": `package mod;
import java.lang.reflect.*;
import java.util.*;
public class Main {
  public static String run() throws Exception {
    StringBuilder sb = new StringBuilder();
    Class<?> c = MyConfig.class;
    Config cfg = c.getAnnotation(Config.class);
    sb.append(cfg.name()).append(',').append(cfg.version()).append(',').append(Arrays.toString(cfg.tags()));
    sb.append(';').append(c.isAnnotationPresent(Config.class)).append(c.isAnnotationPresent(Entry.class));
    MyConfig obj = (MyConfig) c.getDeclaredConstructor().newInstance();
    for (Field f : c.getDeclaredFields()) {
      sb.append(';').append(f.getName()).append(':').append(f.getType().getSimpleName());
      sb.append(Modifier.isStatic(f.getModifiers()) ? ":static" : "").append(Modifier.isTransient(f.getModifiers()) ? ":transient" : "");
      Entry e = f.getAnnotation(Entry.class);
      if (e != null) sb.append(":").append(e.min()).append('-').append(e.max()).append(':').append(e.kind());
      sb.append(f.isAnnotationPresent(Hidden.class) ? ":hidden" : "");
      if (!Modifier.isStatic(f.getModifiers())) sb.append('=').append(f.get(obj));
    }
    Field speed = c.getField("speed");
    speed.setAccessible(true);
    speed.set(obj, 9);
    speed.setInt(obj, speed.getInt(obj) + 1);
    c.getDeclaredField("enabled").set(obj, false);
    c.getDeclaredField("counter").set(null, 4);
    sb.append(";after=").append(obj.speed).append(',').append(obj.enabled).append(',').append(MyConfig.counter);
    Method m = c.getMethod("twice", int.class);
    sb.append(";twice=").append(m.invoke(obj, 3)).append(',').append(m.getReturnType() == int.class);
    MyConfig other = (MyConfig) c.getConstructor(int.class).newInstance(7);
    sb.append(";ctor=").append(other.speed);
    Map.Entry<String, Integer> en = new AbstractMap.SimpleEntry<>("k", 1);
    en.setValue(2);
    sb.append(";entry=").append(en.getKey()).append(en.getValue());
    try { c.getDeclaredField("nope"); } catch (NoSuchFieldException ex) { sb.append(";nsfe"); }
    // toString of members (AutoConfig logs fields with "{}"), Modifier.toString, String.valueOf.
    sb.append(";").append(speed).append(";").append(String.valueOf(c.getDeclaredField("counter"))).append(";").append(m).append(";").append(c.getConstructor(int.class));
    sb.append(";").append(Modifier.toString(c.getDeclaredField("counter").getModifiers())).append(";").append("f=" + c.getDeclaredField("label"));
    // Reflection on Java's own classes lists nothing here (the JVM lists String's fields): only the lookups that fail are compared.
    try { String.class.getDeclaredMethod("nope"); } catch (NoSuchMethodException ex) { sb.append(";nsme"); }
    return sb.toString();
  }
  public static void main(String[] a) throws Exception { System.out.print(run()); }
}`,
};

test("reflection on a mod's own classes matches the JVM (annotations, defaults, fields, methods, constructors)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "reflect-"));
  for (const [p, t] of Object.entries(SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const want = execFileSync("java", ["-cp", out, "mod.Main"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });

  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("mod/Main", "run", "()Ljava/lang/String;", undefined, []);
  // Field order is the class file's (HotSpot keeps declaration order in practice).
  assert.equal(got, want);
});

test("reflection never reaches game or Java classes", () => {
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  assert.equal(vm.modClass("net/minecraft/client/Minecraft"), null);
  assert.equal(vm.modClass("java/lang/String"), null);
});

// Gson for mod config objects: the game's Gson never sees mod classes; the runtime does it.
const GSON_SRC: Record<string, string> = {
  "com/google/gson/Gson.java": `package com.google.gson;
public class Gson { public String toJson(Object o) { return null; } public <T> T fromJson(String s, Class<T> c) { return null; } public <T> T fromJson(java.io.Reader r, Class<T> c) { return null; } }`,
  "com/google/gson/GsonBuilder.java": `package com.google.gson;
public class GsonBuilder { public GsonBuilder setPrettyPrinting() { return this; } public Gson create() { return null; } }`,
  "com/google/gson/annotations/SerializedName.java": `package com.google.gson.annotations;
import java.lang.annotation.*;
@Retention(RetentionPolicy.RUNTIME) public @interface SerializedName { String value(); }`,
  "cfg/Mode.java": `package cfg; public enum Mode { FAST, SLOW }`,
  "cfg/Inner.java": `package cfg; public class Inner { public double scale = 1.5; public String note; }`,
  "cfg/Base.java": `package cfg; public class Base { public long seed = 42L; }`,
  "cfg/Settings.java": `package cfg;
import java.util.*;
public class Settings extends Base {
  public int speed = 5;
  public float ratio = 0.25f;
  public boolean on = true;
  @com.google.gson.annotations.SerializedName("display_name") public String name = "hi <b>";
  public Mode mode = Mode.SLOW;
  public List<String> tags = new ArrayList<>(List.of("a", "b"));
  public Map<String, Integer> limits = new LinkedHashMap<>();
  public int[] nums = {1, 2};
  public Inner inner = new Inner();
  public transient int cache = 9;
  public static int counter = 3;
  public String missing;
  public static String run() {
    com.google.gson.Gson g = new com.google.gson.GsonBuilder().setPrettyPrinting().create();
    Settings s = new Settings();
    s.limits.put("x", 7);
    String json = g.toJson(s);
    Settings back = g.fromJson(json.replace("\\"speed\\": 5", "\\"speed\\": 8").replace("SLOW", "FAST"), Settings.class);
    return json + "|" + back.speed + "," + back.mode + "," + back.tags + "," + back.limits.get("x") + "," + back.inner.scale + "," + back.seed + "," + back.name + "," + back.nums[1] + "," + back.cache;
  }
}`,
};

test("Gson with a mod config object: pretty JSON out, typed fields back (lists, maps, enums, nested, superclass)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "gson-"));
  for (const [p, t] of Object.entries(GSON_SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  // The fake game: GsonBuilder/Gson are game objects (HostRefs); only the builder calls reach it.
  const vm = new Interp({
    invoke: (owner, name) => {
      if (owner === "com/google/gson/GsonBuilder" && name === "setPrettyPrinting") return new HostRef("com/google/gson/GsonBuilder", 1, 1);
      if (owner === "com/google/gson/GsonBuilder" && name === "create") return new HostRef("com/google/gson/Gson", 2, 2);
      throw new HostError("UNSUPPORTED", `${owner}.${name} reached the game`);
    },
    getField: no,
    setField: no,
    construct: (owner) => {
      if (owner === "com/google/gson/GsonBuilder") return new HostRef(owner, 1, 1);
      throw new HostError("UNSUPPORTED", owner);
    },
  });
  for (const f of files(join(out, "cfg"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = String(vm.call("cfg/Settings", "run", "()Ljava/lang/String;", undefined, []));
  const [json, back] = got.split("|");
  assert.equal(
    json,
    `{
  "speed": 5,
  "ratio": 0.25,
  "on": true,
  "display_name": "hi \\u003cb\\u003e",
  "mode": "SLOW",
  "tags": [
    "a",
    "b"
  ],
  "limits": {
    "x": 7
  },
  "nums": [
    1,
    2
  ],
  "inner": {
    "scale": 1.5
  },
  "seed": 42
}`,
  );
  assert.equal(back, "8,FAST,[a, b],7,1.5,42,hi <b>,2,9");
});

const SVC_SRC: Record<string, string> = {
  "svc/Platform.java": `package svc; public interface Platform { String name(); }`,
  "svc/FabricPlatform.java": `package svc; public class FabricPlatform implements Platform { public String name() { return "fabric"; } }`,
  "svc/Main.java": `package svc;
import java.util.*;
public class Main {
  public static String run() {
    Platform p = ServiceLoader.load(Platform.class).findFirst().orElseThrow();
    StringBuilder sb = new StringBuilder(p.name());
    for (Platform q : ServiceLoader.load(Platform.class)) sb.append(",").append(q.name());
    sb.append(",").append(ServiceLoader.load(Platform.class).stream().map(ServiceLoader.Provider::get).map(Platform::name).findFirst().get());
    sb.append(",").append(ServiceLoader.load(Runnable.class).findFirst().isPresent());
    return sb.toString();
  }
}`,
};

test("ServiceLoader finds providers from the mods' META-INF/services files", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "svc-"));
  for (const [p, t] of Object.entries(SVC_SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.serviceProviders = (s) => (s === "svc/Platform" ? ["svc/FabricPlatform"] : []);
  assert.equal(vm.call("svc/Main", "run", "()Ljava/lang/String;", undefined, []), "fabric,fabric,fabric,false");
});

const JDK_SRC: Record<string, string> = {
  "x/Key.java": `package x; public record Key(String ns, int id) {}`,
  "x/Holder.java": `package x; public class Holder {}`,
  "x/Kind.java": `package x; public enum Kind { A, B }`,
  "x/Counted.java": `package x; public class Counted extends java.util.ArrayList<String> { int adds; @Override public boolean add(String s) { adds++; return super.add(s.toUpperCase()); } @Override public String toString() { return adds + super.toString(); } }`,
  "x/Ring.java": `package x; public class Ring extends java.util.AbstractList<Integer> { private final java.util.ArrayList<Integer> xs = new java.util.ArrayList<>(); public boolean add(Integer v) { modCount++; return xs.add(v); } public Integer get(int i) { return xs.get(i); } public int size() { return xs.size(); } public int mods() { return modCount; } }`,
  "x/Sup.java": `package x; public interface Sup extends java.util.function.Supplier<String> {}`,
  "x/Src.java": `package x; public interface Src { String get(); default Src or(Src o) { return () -> get() != null ? get() : o.get(); } static Src of(String s) { return () -> s; } }`,
  "x/Main.java": `package x;
import java.util.*;
import java.util.concurrent.locks.*;
public class Main {
  static final Map<Class<?>, String> REG = new HashMap<>();
  static int ran;
  public static String run() throws Exception {
    StringBuilder sb = new StringBuilder();
    REG.put(Holder.class, "h");
    Class<?> c = Class.forName("x.Holder");
    sb.append(REG.get(c)).append(REG.containsKey(Holder.class)).append(',');
    Map<Key, Integer> m = new HashMap<>();
    m.put(new Key("a", 1), 5);
    sb.append(m.get(new Key("a", 1))).append(m.containsKey(new Key("a", 2))).append(',');
    Set<Class<?>> seen = new HashSet<>(List.of(String.class));
    sb.append(seen.contains(String.class)).append(',');
    Vector<String> v = new Vector<>();
    v.addElement("p"); v.add("q"); v.insertElementAt("o", 0);
    sb.append(v.elementAt(1)).append(v.firstElement()).append(v.lastElement()).append(v.size()).append(',');
    Stack<Integer> st = new Stack<>();
    st.push(1); st.push(2); st.push(3);
    sb.append(st.peek()).append(st.pop()).append(st.search(1)).append(st.empty()).append(st).append(',');
    ReentrantReadWriteLock rw = new ReentrantReadWriteLock(true);
    rw.writeLock().lock();
    try { sb.append("locked"); } finally { rw.writeLock().unlock(); }
    ReentrantLock l = new ReentrantLock();
    sb.append(l.tryLock()).append(',');
    l.unlock();
    Thread t = new Thread(() -> ran++, "worker");
    t.start();
    t.join();
    sb.append(ran).append(t.getName()).append(Thread.currentThread() != null).append(',');
    Src none = () -> null;
    sb.append(none.or(Src.of("fallback")).get()).append(Src.of("first").or(none).get()).append(',');
    Object lam = (Sup) () -> "s";
    sb.append(lam instanceof java.util.function.Supplier).append(lam instanceof Sup).append(lam instanceof Runnable).append(((java.util.function.Supplier<?>) lam).get()).append(',');
    java.util.logging.Logger jul = java.util.logging.Logger.getLogger(Main.class.getPackage().getName());
    jul.fine("dropped");
    sb.append(jul.getName()).append(jul.isLoggable(java.util.logging.Level.INFO)).append(jul.isLoggable(java.util.logging.Level.FINE)).append(java.util.logging.Level.WARNING.intValue()).append(java.util.logging.Logger.getLogger("x") == jul).append(String.class.getPackage().getName()).append(Main.class.getPackage()).append(',');
    java.nio.charset.CharsetDecoder dec = java.nio.charset.StandardCharsets.UTF_8.newDecoder().onMalformedInput(java.nio.charset.CodingErrorAction.REPORT);
    sb.append(dec.charset()).append(java.nio.charset.CodingErrorAction.REPLACE).append(',');
    java.util.Map<String, Integer> dbl = new java.util.HashMap<>() {{ put("a", 1); put("b", 2); }};
    sb.append(dbl.get("b")).append(dbl.size()).append(dbl instanceof java.util.HashMap).append(dbl instanceof java.util.Map).append(new java.util.TreeMap<>(dbl)).append(dbl).append(',');
    java.util.List<String> counted = new Counted();
    counted.add("x");
    counted.add("y");
    java.util.List<String> copy = new java.util.ArrayList<>(counted);
    sb.append(counted).append(counted.get(1)).append(String.join("+", counted)).append(copy).append(counted.contains("X")).append(',');
    java.util.Map<Object, String> idm = new java.util.IdentityHashMap<>() { @Override public String put(Object k, String v) { return super.put(k, v + "!"); } };
    idm.put("k", "v");
    for (java.util.Map.Entry<Object, String> e : idm.entrySet()) sb.append(e.getKey()).append('=').append(e.getValue());
    sb.append(',');
    Ring ring = new Ring();
    ring.add(4);
    ring.add(5);
    sb.append(ring.mods()).append(ring).append(',');
    Runnable[] handlers = (Runnable[]) java.lang.reflect.Array.newInstance(Runnable.class, 2);
    int[][] grid = (int[][]) java.lang.reflect.Array.newInstance(int.class, 2, 3);
    java.lang.reflect.Array.set(grid[1], 2, 7);
    sb.append(handlers.length).append(handlers.getClass().getSimpleName()).append(grid[1][2]).append(java.lang.reflect.Array.getLength(grid[0])).append(java.lang.reflect.Array.get(grid[1], 2)).append(',');
    Thread t2 = java.util.concurrent.Executors.defaultThreadFactory().newThread(() -> ran += 10);
    t2.setDaemon(true);
    t2.start();
    t2.join();
    sb.append(ran).append(',');
    Object[] kinds = Kind.values();
    Enum<?>[] asEnum = (Enum<?>[]) kinds;
    sb.append(asEnum.length).append(kinds instanceof Enum[]).append(kinds instanceof Comparable[]).append(',');
    try (var in = Main.class.getResourceAsStream("/x/data.json")) {
      sb.append(new String(in.readAllBytes()).trim());
    }
    sb.append(Main.class.getClassLoader().getResourceAsStream("nope.txt") == null).append(',');
    sb.append(new ArrayList<>().getClass().getSimpleName());
    return sb.toString();
  }
  public static void main(String[] a) throws Exception { System.out.print(run()); }
}`,
};

test("class library extras match the JVM: Class/record map keys, Vector, Stack, locks, threads, resources, array covariance", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkx-"));
  for (const [p, t] of Object.entries(JDK_SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  put(join(out, "x/data.json"), '{"ok":true}\n');
  const want = execFileSync("java", ["-cp", out, "x.Main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  vm.ownResource = (n) => (n === "x/data.json" ? new TextEncoder().encode('{"ok":true}\n') : null);
  assert.equal(vm.call("x/Main", "run", "()Ljava/lang/String;", undefined, []), want);
});

const FMT_SRC: Record<string, string> = {
  "y/Tag.java": `package y; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) @Repeatable(Tags.class) public @interface Tag { String value(); }`,
  "y/Tags.java": `package y; import java.lang.annotation.*; @Retention(RetentionPolicy.RUNTIME) public @interface Tags { Tag[] value(); }`,
  "y/Main.java": `package y;
import java.text.*;
import java.time.*;
import java.math.RoundingMode;
@Tag("a") @Tag("b")
public class Main {
  public static String run() throws Exception {
    StringBuilder sb = new StringBuilder();
    double[] vs = {0, 1.5, 2.675, 0.125, -3.14159, 1234567.891, 0.005, 1e-7, 12.0};
    for (String p : new String[] {"#.##", "0.0", "#,##0.###", "0.#%", "00.00", "#", "0.00 'hp'"}) {
      DecimalFormat f = new DecimalFormat(p);
      sb.append(p).append(':');
      for (double v : vs) sb.append(f.format(v)).append('|');
      sb.append(f.format(42L)).append(';');
    }
    DecimalFormat up = new DecimalFormat("0.0");
    up.setRoundingMode(RoundingMode.HALF_UP);
    sb.append(up.format(0.25)).append(up.format(0.35)).append(';');
    Duration d = Duration.ofMillis(90500);
    sb.append(d).append(',').append(d.toSeconds()).append(',').append(d.toMillis()).append(',').append(Duration.ofSeconds(-5).toString()).append(',').append(d.plus(Duration.ofMinutes(2)).toMinutes()).append(',').append(Duration.ZERO.isZero()).append(';');
    String s = "a.b.c.d";
    sb.append(s.indexOf('.', 2)).append(s.indexOf(".", 4)).append(s.lastIndexOf('.', 4)).append(s.lastIndexOf(".", 2)).append(';');
    java.net.URI u = java.net.URI.create("https://example.com:8080/a/b?q=1#top");
    sb.append(u.getScheme()).append(u.getHost()).append(u.getPort()).append(u.getPath()).append(u.getQuery()).append(u.getFragment()).append(';');
    Tag[] tags = Main.class.getAnnotationsByType(Tag.class);
    sb.append(tags.length).append(tags[0].value()).append(tags[1].value());
    return sb.toString();
  }
  public static void main(String[] a) throws Exception { System.out.print(run()); }
}`,
};

test("DecimalFormat, Duration, URI, indexOf(from) and repeatable annotations match the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "fmt-"));
  for (const [p, t] of Object.entries(FMT_SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const want = execFileSync("java", ["-Duser.language=en", "-Duser.country=US", "-cp", out, "y.Main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("y/Main", "run", "()Ljava/lang/String;", undefined, []), want);
});

const MORE_SRC: Record<string, string> = {
  "z/Few.java": `package z;
import java.util.*;
public class Few extends AbstractList<String> { public String get(int i) { return "e" + i; } public int size() { return 3; } }`,
  "z/Counter.java": `package z; public class Counter extends ThreadLocal<int[]> { protected int[] initialValue() { return new int[] {7}; } }`,
  "z/Main.java": `package z;
import java.util.*;
public class Main {
  public static String run() {
    StringBuilder sb = new StringBuilder();
    Class<?> a = String.class, b = "x".getClass();
    sb.append(a == b).append(Integer.TYPE == int.class).append(',');
    List<String> copy = new ArrayList<>(new Few());
    sb.append(copy).append(new HashSet<>(new Few()).size()).append(',');
    Iterable<String> it = new Few();
    for (String s : it) sb.append(s);
    ThreadLocal<String> tl = ThreadLocal.withInitial(() -> "init");
    sb.append(',').append(tl.get());
    tl.set("v");
    sb.append(tl.get()).append(new Counter().get()[0]).append(',');
    try { throw new IllegalStateException("x"); } catch (IllegalStateException e) { sb.append(e.getStackTrace().length > 0); }
    java.lang.reflect.Type t = String.class;
    sb.append(t.equals(String.class)).append(t.getTypeName());
    return sb.toString();
  }
  public static void main(String[] a) { System.out.print(run()); }
}`,
};

test("Class identity, mod collections into the class library, ThreadLocal, stack traces match the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "more-"));
  for (const [p, t] of Object.entries(MORE_SRC)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const want = execFileSync("java", ["-cp", out, "z.Main"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("z/Main", "run", "()Ljava/lang/String;", undefined, []), want);
});

// Streams are lazy as in Java: stages run element by element, short-circuiting stops early.
const STREAM_SRC = `package lz;
import java.util.*;
import java.util.stream.*;
public class Lazy {
  public static String run() {
    StringBuilder sb = new StringBuilder();
    List<Integer> l = List.of(1, 2, 3, 4, 5);
    Optional<Integer> f = l.stream().peek(x -> sb.append("p").append(x)).map(x -> { sb.append("m").append(x); return x * 2; }).filter(x -> x > 4).findFirst();
    sb.append("=").append(f.get()).append(';');
    sb.append(l.stream().peek(x -> sb.append("a").append(x)).anyMatch(x -> x == 2)).append(';');
    sb.append(l.stream().peek(x -> sb.append("n").append(x)).allMatch(x -> x < 3)).append(';');
    l.stream().limit(2).forEach(x -> sb.append("L").append(x));
    Stream.of("x", "y", "z").peek(sb::append).skip(1).limit(1).forEach(x -> sb.append("!").append(x));
    sb.append(';').append(IntStream.range(0, 10).filter(i -> { sb.append(i); return i % 3 == 0; }).limit(2).sum());
    sb.append(';').append(Stream.iterate(1, x -> x < 100, x -> x * 3).takeWhile(x -> x < 30).map(String::valueOf).collect(Collectors.joining(",")));
    sb.append(';').append(l.stream().dropWhile(x -> x < 3).flatMap(x -> Stream.of(x, -x)).limit(3).collect(Collectors.toList()));
    sb.append(';').append(Stream.of("b", "a", "c").peek(sb::append).sorted().findFirst().get());
    sb.append(';').append(l.stream().map(x -> x * x).noneMatch(x -> x == 16));
    return sb.toString();
  }
  public static void main(String[] a) { System.out.print(run()); }
}`;

test("streams are lazy like Java's: element-by-element stages, short-circuiting terminals", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "lazy-"));
  put(join(dir, "src/lz/Lazy.java"), STREAM_SRC);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, join(dir, "src/lz/Lazy.java")], { stdio: "ignore" });
  const want = execFileSync("java", ["-cp", out, "lz.Lazy"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("lz/Lazy", "run", "()Ljava/lang/String;", undefined, []), want);
});

// Pattern-matching switches (SwitchBootstraps.typeSwitch / enumSwitch), as javac 21 compiles them.
const SWITCH_SRC = `package sw;
import java.util.*;
public class Sw {
  sealed interface Shape permits Circle, Square, Rect {}
  record Circle(double r) implements Shape {}
  record Square(int side) implements Shape {}
  record Rect(int w, int h) implements Shape {}
  enum Color { RED, GREEN, BLUE }
  static String kind(Object o) {
    return switch (o) {
      case null -> "null";
      case Integer i when i > 10 -> "big" + i;
      case Integer i -> "int" + i;
      case String s when s.isEmpty() -> "empty";
      case String s -> "str" + s.length();
      case Circle c -> "circle" + c.r();
      case Rect(int w, int h) when w == h -> "squareRect" + w;
      case Rect r -> "rect" + (r.w() * r.h());
      case Color c -> "color" + c.ordinal();
      case List<?> l -> "list" + l.size();
      default -> "other:" + o.getClass().getSimpleName();
    };
  }
  static String shape(Shape s) {
    return switch (s) { case Circle c -> "C"; case Square q -> "S" + q.side(); case Rect r -> "R"; };
  }
  static String color(Color c) {
    return switch (c) { case RED -> "r"; case GREEN -> "g"; case BLUE -> "b"; };
  }
  static String mixed(Object o) {
    return switch (o) { case Color c when c == Color.GREEN -> "green!"; case Color c -> "c" + c; case String s -> s; default -> "?"; };
  }
  public static String run() {
    StringBuilder sb = new StringBuilder();
    for (Object o : new Object[] {null, 5, 50, "", "abc", new Circle(1.5), new Rect(2, 2), new Rect(2, 3), Color.BLUE, List.of(1, 2), 3.5, 'x'})
      sb.append(kind(o)).append(',');
    sb.append(shape(new Square(4))).append(shape(new Circle(1))).append(shape(new Rect(1, 2))).append(',');
    for (Color c : Color.values()) sb.append(color(c));
    sb.append(',').append(mixed(Color.GREEN)).append(mixed(Color.RED)).append(mixed("s")).append(mixed(1));
    return sb.toString();
  }
  public static void main(String[] a) { System.out.print(run()); }
}`;

test("pattern-matching switches (type patterns, guards, records, enums, sealed) match the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "switch-"));
  put(join(dir, "src/sw/Sw.java"), SWITCH_SRC);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, join(dir, "src/sw/Sw.java")], { stdio: "ignore" });
  const want = execFileSync("java", ["-cp", out, "sw.Sw"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(out, ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("sw/Sw", "run", "()Ljava/lang/String;", undefined, []), want);
});

// Exceptions the game throws in a bridge call reach mod code as Java exceptions it can catch.
test("game exceptions are catchable in mod code (Java classes as themselves, game classes as RuntimeException)", { skip: !java && "no java on PATH" }, async () => {
  const { HandleRefs, handleBridge } = await import("../src/runtime/handles.ts");
  const dir = mkdtempSync(join(tmpdir(), "gamethrow-"));
  put(join(dir, "src/net/minecraft/Game.java"), `package net.minecraft; public class Game { public static int parse(String s) { return 0; } }`);
  put(
    join(dir, "src/gt/Mod.java"),
    `package gt;
public class Mod {
  public static String run() {
    StringBuilder sb = new StringBuilder();
    try { net.minecraft.Game.parse("x"); } catch (IllegalArgumentException e) { sb.append("iae:").append(e.getMessage()); }
    try { net.minecraft.Game.parse("crash"); } catch (RuntimeException e) { sb.append(";rt:").append(e.getMessage()); }
    return sb.toString();
  }
}`,
  );
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const refs = new HandleRefs();
  let last: string | null = null;
  refs.lastError = () => {
    const t = last;
    last = null;
    return t;
  };
  const bridge = handleBridge(
    {
      methods: {
        "net/minecraft/Game.parse(Ljava/lang/String;)I": (_self, [s]) => {
          last = s === "x" ? "java.lang.NumberFormatException\nFor input string: \"x\"" : "net.minecraft.ReportedException\nboom";
          throw new Error("(could not fetch message)");
        },
      },
    },
    refs,
  );
  const vm = new Interp(bridge);
  vm.addClass(parseClass(new Uint8Array(readFileSync(join(out, "gt/Mod.class")))));
  assert.equal(vm.call("gt/Mod", "run", "()Ljava/lang/String;", undefined, []), 'iae:For input string: "x";rt:net.minecraft.ReportedException: boom');
});

// Game enums in config libraries: getDeclaringClass().getEnumConstants(), name(), ordinal(), compareTo.
test("game enum constants: getDeclaringClass().getEnumConstants() and Enum methods on game objects", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "gameenum-"));
  put(join(dir, "src/net/minecraft/Color.java"), `package net.minecraft; public enum Color { RED, GREEN, BLUE }`);
  put(
    join(dir, "src/ge/Entry.java"),
    `package ge;
public class Entry<T extends Enum<T>> {
  public static String run() { return new Entry<>(net.minecraft.Color.GREEN).text; }
  final String text;
  Entry(T def) {
    StringBuilder sb = new StringBuilder();
    for (T v : def.getDeclaringClass().getEnumConstants()) sb.append(v.name()).append(v.ordinal()).append(',');
    sb.append(def.compareTo(Enum.valueOf(def.getDeclaringClass(), "RED")) > 0);
    text = sb.toString();
  }
}`,
  );
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const C = "net/minecraft/Color";
  const names = ["RED", "GREEN", "BLUE"];
  const refs = names.map((n, i) => new HostRef(C, i + 1, i + 1));
  const vm = new Interp({
    invoke: (owner, name, _desc, self) => {
      const i = refs.indexOf(self as HostRef);
      if (owner === "java/lang/Enum" && name === "name") return names[i];
      if (owner === "java/lang/Enum" && name === "ordinal") return i;
      throw new HostError("UNSUPPORTED", `${owner}.${name}`);
    },
    getField: (owner, name) => (owner === C ? refs[names.indexOf(name)] : no()),
    setField: no,
  });
  vm.gameClass = (n) => n === C;
  vm.gameEnumConstants = (n) => (n === C ? [...refs] : null);
  vm.addClass(parseClass(new Uint8Array(readFileSync(join(out, "ge/Entry.class")))));
  assert.equal(vm.call("ge/Entry", "run", "()Ljava/lang/String;", undefined, []), "RED0,GREEN1,BLUE2,true");
});

// Strings, boxed numbers and arrays cross where the game takes or returns Object or arrays (varargs like
// Component.translatable(key, args...), values() of game enums, game maps with String keys).
test("strings, boxes and arrays cross to and from the game (varargs, Object returns, enum arrays)", { skip: !java && "no java on PATH" }, async () => {
  const { HandleRefs, handleBridge } = await import("../src/runtime/handles.ts");
  const dir = mkdtempSync(join(tmpdir(), "values-"));
  put(join(dir, "src/net/minecraft/Dir.java"), `package net.minecraft; public enum Dir { UP, DOWN }`);
  put(join(dir, "src/net/minecraft/Game.java"), `package net.minecraft; public class Game {
  public static String join(String sep, Object... parts) { return null; }
  public static Object get(int k) { return null; }
  public static int[] nums() { return null; }
  public static Dir[] dirs() { return null; }
  public static int sum(int[] xs) { return 0; }
  public static String list(java.util.Collection<?> c) { return null; }
  public static String map(java.util.Map<?, ?> m) { return null; }
  public static int count(java.util.Iterator<?> it) { return 0; }
}`);
  put(join(dir, "src/vm/Mod.java"), `package vm;
import net.minecraft.*;
public class Mod {
  public static String run() {
    StringBuilder sb = new StringBuilder();
    sb.append(Game.join("-", "a", 1, 2.5, 'c', true, 7L));
    Object s = Game.get(0);
    sb.append(';').append(s instanceof String ? "str:" + s : "?");
    Object n = Game.get(1);
    sb.append(';').append(n instanceof Integer i ? "int:" + (i + 1) : "?");
    int[] xs = Game.nums();
    sb.append(';').append(xs.length).append(xs[2]);
    Dir[] ds = Game.dirs();
    sb.append(';').append(ds.length).append(ds[1] == ds[1]);
    sb.append(';').append(Game.sum(new int[] {4, 5, 6}));
    sb.append(';').append(Game.list(java.util.List.of("x", 3)));
    java.util.Map<String, Integer> m = new java.util.LinkedHashMap<>();
    m.put("k", 9);
    sb.append(';').append(Game.map(m));
    java.util.Iterator<String> it = java.util.List.of("a", "b", "c").iterator();
    it.next();
    sb.append(';').append(Game.count(it)).append(it.hasNext());
    return sb.toString();
  }
}`);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  // A pretend game: Java values live in a handle table, as the generated helpers keep them.
  const heap: unknown[] = [null];
  const of = (v: unknown) => (heap.push(v), heap.length - 1);
  const BOX = ["", "", "Integer", "Long", "Double", "Float", "Boolean", "Character", "Short", "Byte"];
  const refs = new HandleRefs();
  refs.values = {
    str: (x) => of({ str: x }),
    box: (k, v) => of({ box: BOX[k], v }),
    boxLong: (v) => of({ box: "Long", v }),
    kind: (h) => {
      const v = heap[h] as { str?: string; box?: string };
      return v?.str !== undefined ? 1 : v?.box ? BOX.indexOf(v.box) : 0;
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
    iterOf: (c) => of({ iter: (heap[c] as { items: number[] }).items }),
  };
  const show = (h: number): string => {
    const v = heap[h] as { str?: string; box?: string; v?: unknown };
    return v.str !== undefined ? v.str : `${v.box}(${String(v.v)})`;
  };
  const G = "net/minecraft/Game";
  const dirs = [of({ enum: "UP" }), of({ enum: "DOWN" })];
  const bridge = handleBridge(
    {
      methods: {
        [`${G}.join(Ljava/lang/String;[Ljava/lang/Object;)Ljava/lang/String;`]: (_s, [sep, arr]) => (heap[arr as number] as { items: number[] }).items.map(show).join(sep as string),
        [`${G}.get(I)Ljava/lang/Object;`]: (_s, [k]) => (k === 0 ? of({ str: "hello" }) : of({ box: "Integer", v: 41 })),
        [`${G}.nums()[I`]: () => of({ arr: "[I", items: [7, 8, 9] }),
        [`${G}.dirs()[Lnet/minecraft/Dir;`]: () => of({ arr: "[Lnet/minecraft/Dir;", items: dirs }),
        [`${G}.sum([I)I`]: (_s, [a]) => (heap[a as number] as { items: number[] }).items.reduce((x, y) => x + y, 0),
        [`${G}.list(Ljava/util/Collection;)Ljava/lang/String;`]: (_s, [c]) => `L${(heap[c as number] as { coll: number }).coll}[${(heap[c as number] as { items: number[] }).items.map(show).join(",")}]`,
        [`${G}.count(Ljava/util/Iterator;)I`]: (_s, [c]) => (heap[c as number] as { iter: number[] }).iter.length,
        [`${G}.map(Ljava/util/Map;)Ljava/lang/String;`]: (_s, [c]) => `M${(heap[c as number] as { coll: number }).coll}[${(heap[c as number] as { items: number[] }).items.map(show).join(",")}]`,
      },
    },
    refs,
  );
  const vm = new Interp(bridge);
  vm.addClass(parseClass(new Uint8Array(readFileSync(join(out, "vm/Mod.class")))));
  assert.equal(vm.call("vm/Mod", "run", "()Ljava/lang/String;", undefined, []), "a-Integer(1)-Double(2.5)-Character(99)-Boolean(1)-Long(7);str:hello;int:42;39;2true;15;L1[x,Integer(3)];M3[k,Integer(9)];2false");
});

test("Gson.toJson of a mod object into a game JsonWriter goes token by token; into a StringBuilder appends", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "gson-writer-"));
  const src: Record<string, string> = {
    "com/google/gson/Gson.java": `package com.google.gson;
public class Gson { public void toJson(Object o, java.lang.reflect.Type t, com.google.gson.stream.JsonWriter w) {} public void toJson(Object o, Appendable a) {} }`,
    "com/google/gson/stream/JsonWriter.java": `package com.google.gson.stream; public class JsonWriter { public JsonWriter(java.io.Writer w) {} }`,
    "cfg/Opt.java": `package cfg;
public class Opt { public int size = 3; public String name = "x"; public boolean on = true; public double r = 0.5; public int[] xs = {1};
  public static String run(com.google.gson.Gson g, com.google.gson.stream.JsonWriter w) { g.toJson(new Opt(), Opt.class, w); StringBuilder sb = new StringBuilder("<"); g.toJson(new Opt(), sb); return sb.toString(); } }`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const calls: string[] = [];
  const vm = new Interp({
    invoke: (owner, name, desc, _self, args) => {
      if (owner === "com/google/gson/stream/JsonWriter") {
        calls.push(`${name}${desc.slice(0, desc.indexOf(")") + 1)}${args.map((a) => String(a)).join(",")}`);
        return _self;
      }
      throw new HostError("UNSUPPORTED", `${owner}.${name} reached the game`);
    },
    getField: no,
    setField: no,
  });
  for (const f of files(join(out, "cfg"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("cfg/Opt", "run", "(Lcom/google/gson/Gson;Lcom/google/gson/stream/JsonWriter;)Ljava/lang/String;", undefined, [new HostRef("com/google/gson/Gson", 1, 1), new HostRef("com/google/gson/stream/JsonWriter", 2, 2)]);
  assert.deepEqual(calls, [
    "beginObject()",
    "name(Ljava/lang/String;)size", "jsonValue(Ljava/lang/String;)3",
    "name(Ljava/lang/String;)name", "value(Ljava/lang/String;)x",
    "name(Ljava/lang/String;)on", "value(Z)1",
    "name(Ljava/lang/String;)r", "jsonValue(Ljava/lang/String;)0.5",
    "name(Ljava/lang/String;)xs", "beginArray()", "jsonValue(Ljava/lang/String;)1", "endArray()",
    "endObject()",
  ]);
  assert.match(String(got), /^<\{"size":3,"name":"x"/, "compact, as a Gson without setPrettyPrinting writes");
});

test("Gson with game values in a mod config: an Identifier as its text both ways; compact unless the builder asked for pretty printing", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "gson-game-"));
  const src: Record<string, string> = {
    "com/google/gson/Gson.java": `package com.google.gson;
public class Gson { public String toJson(Object o) { return null; } public <T> T fromJson(String s, Class<T> c) { return null; } }`,
    "net/minecraft/resources/Identifier.java": `package net.minecraft.resources; public class Identifier { public static Identifier tryParse(String s) { return null; } }`,
    "cfg/Look.java": `package cfg;
public class Look { public net.minecraft.resources.Identifier icon; public String name = "n";
  public static String run(com.google.gson.Gson g, net.minecraft.resources.Identifier id) { Look l = new Look(); l.icon = id; String out = g.toJson(l); Look back = g.fromJson("{\\"icon\\": \\"mymod:star\\"}", Look.class); return out + "|" + (back.icon == null ? "null" : back.icon.getClass().getSimpleName()); } }`,
  };
  for (const [p, t] of Object.entries(src)) put(join(dir, "src", p), t);
  const out = join(dir, "out");
  execFileSync("javac", ["--release", "21", "-d", out, ...files(join(dir, "src"), ".java")], { stdio: "ignore" });
  const ID = "net/minecraft/resources/Identifier";
  const parsed: string[] = [];
  const vm = new Interp({
    invoke: (owner, name, _desc, self, args) => {
      if (owner === ID && name === "tryParse") return (parsed.push(String(args[0])), new HostRef(ID, 9, 9));
      if (name === "toString" && self instanceof HostRef && self.cls === ID) return "minecraft:stone";
      throw new HostError("UNSUPPORTED", `${owner}.${name} reached the game`);
    },
    getField: no,
    setField: no,
  });
  for (const f of files(join(out, "cfg"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = String(vm.call("cfg/Look", "run", `(Lcom/google/gson/Gson;L${ID};)Ljava/lang/String;`, undefined, [new HostRef("com/google/gson/Gson", 1, 1), new HostRef(ID, 2, 2)]));
  assert.equal(got, `{"icon":"minecraft:stone","name":"n"}|Identifier`);
  assert.deepEqual(parsed, ["mymod:star"]);
});

test("a library mod's jar resources are found from a mod that imports it (Forge Config API Port's default config, run 49198757832)", () => {
  const no = () => {
    throw new Error("no game");
  };
  const lib = new Interp({ invoke: no, getField: no, setField: no });
  const mod = new Interp({ invoke: no, getField: no, setField: no });
  lib.ownResource = (n) => (n === "forgeconfigapiport.toml" ? new Uint8Array([1]) : null);
  mod.ownResource = (n) => (n === "own.json" ? new Uint8Array([2]) : null);
  assert.equal(mod.resource!("forgeconfigapiport.toml"), null, "not imported yet");
  mod.importFrom(lib);
  assert.deepEqual(mod.resource!("forgeconfigapiport.toml"), new Uint8Array([1]));
  assert.deepEqual(mod.resource!("own.json"), new Uint8Array([2]), "its own jar first");
  assert.equal(lib.resource!("own.json"), null, "not the other way round");
});
