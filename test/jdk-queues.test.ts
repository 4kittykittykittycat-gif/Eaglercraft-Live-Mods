import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

// PriorityQueue (Collective's setup), EnumSet (Not Enough Animations), ConcurrentSkipListMap (CraftPresence).
const SRC = `package mod;
import java.util.*;
import java.util.concurrent.*;
public class Q {
  enum Part { HEAD, BODY, ARMS, LEGS, FEET }
  public static String run() {
    StringBuilder o = new StringBuilder();
    PriorityQueue<Integer> p = new PriorityQueue<>();
    for (int x : new int[] {5, 1, 4, 2, 3}) p.add(x);
    o.append(p.size()).append(' ').append(p.peek()).append(' ');
    while (!p.isEmpty()) o.append(p.poll());
    o.append('|');
    PriorityQueue<String> r = new PriorityQueue<>(Comparator.comparingInt(String::length).thenComparing(Comparator.reverseOrder()));
    r.offer("ccc"); r.offer("a"); r.offer("bb"); r.offer("z"); r.addAll(List.of("dddd", "y"));
    while (!r.isEmpty()) o.append(r.poll()).append(',');
    PriorityQueue<Integer> c = new PriorityQueue<>(List.of(9, 7, 8));
    o.append(c.poll()).append(c instanceof Queue).append('|');
    EnumSet<Part> s = EnumSet.of(Part.LEGS, Part.HEAD);
    o.append(s.contains(Part.HEAD)).append(s.contains(Part.BODY)).append(s.size()).append(' ');
    EnumSet<Part> all = EnumSet.allOf(Part.class);
    o.append(all.size()).append(' ').append(EnumSet.noneOf(Part.class).isEmpty()).append(' ');
    o.append(EnumSet.range(Part.BODY, Part.LEGS)).append(' ').append(EnumSet.complementOf(EnumSet.of(Part.HEAD, Part.FEET))).append(' ');
    o.append(EnumSet.of(Part.FEET, Part.ARMS, Part.HEAD, Part.BODY, Part.LEGS).size()).append('|');
    ConcurrentSkipListMap<String, Integer> m = new ConcurrentSkipListMap<>();
    m.put("b", 2); m.put("a", 1); m.put("c", 3);
    o.append(m.firstKey()).append(m.keySet()).append(' ');
    ConcurrentSkipListMap<String, Integer> d = new ConcurrentSkipListMap<>(Comparator.reverseOrder());
    d.putAll(m);
    o.append(d.firstKey());
    return o.toString();
  }
}`;

test("PriorityQueue, EnumSet and ConcurrentSkipListMap: same output as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkq-"));
  put(join(dir, "src/mod/Q.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Q.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) { System.out.print(mod.Q.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("mod/Q", "run", "()Ljava/lang/String;", undefined, []);
  assert.deepEqual(String(got).split("|"), jvm.split("|"));
});

test("printf on System.out and PrintWriter, PrintWriter(path, charset), BufferedReader.lines(): same as the JVM", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "jdkio-"));
  put(
    join(dir, "src/mod/Io.java"),
    `package mod;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.stream.Collectors;
public class Io {
  public static String run() throws Exception {
    new File("config").mkdirs();
    System.out.printf("[%s] %d%n", "log", 7);
    try (PrintWriter w = new PrintWriter("config/names.txt", StandardCharsets.UTF_8)) {
      w.printf("%s=%03d%n", "a", 5);
      w.format("%s=%.1f%n", "b", 2.25);
      w.println("c");
    }
    try (BufferedReader r = new BufferedReader(new FileReader("config/names.txt"))) {
      String first = r.readLine();
      return first + "|" + r.lines().collect(Collectors.joining(","));
    }
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Io.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) throws Exception { String r = mod.Io.run(); System.err.print(r); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = spawnSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8", cwd: dir }).stderr.replace(/^Picked up .*\n/gm, "");
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Io", "run", "()Ljava/lang/String;", undefined, []), jvm);
});

test("Files.list / Files.walk, Stream.collect(supplier, accumulator, combiner), GC beans: same as the JVM (owo, Xaero's Minimap, BetterF3)", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "jdkfl-"));
  put(
    join(dir, "src/mod/Fl.java"),
    `package mod;
import java.nio.file.*;
import java.util.*;
import java.util.stream.*;
public class Fl {
  public static String run() throws Exception {
    Path root = Paths.get("cfgl");
    Files.createDirectories(root.resolve("sub"));
    Files.writeString(root.resolve("a.json"), "1");
    Files.writeString(root.resolve("sub/b.json"), "2");
    String listed;
    try (Stream<Path> s = Files.list(root)) { listed = s.map(p -> p.getFileName().toString()).sorted().collect(Collectors.joining(",")); }
    String walked;
    try (Stream<Path> s = Files.walk(root)) { walked = s.map(Path::toString).map(x -> x.replace('\\\\', '/')).sorted().collect(Collectors.joining(",")); }
    ArrayList<String> got = Stream.of("x", "y", "z").collect(ArrayList::new, ArrayList::add, ArrayList::addAll);
    int beans = java.lang.management.ManagementFactory.getGarbageCollectorMXBeans().size() >= 0 ? 1 : 0;
    return listed + "|" + walked + "|" + got + "|" + beans;
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Fl.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) throws Exception { String r = mod.Fl.run(); System.err.print(r); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = spawnSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8", cwd: dir }).stderr.replace(/^Picked up .*\n/gm, "");
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Fl", "run", "()Ljava/lang/String;", undefined, []), jvm);
});

test("Files.newDirectoryStream (glob, filter), walkFileTree with a SimpleFileVisitor, find, readAttributes, mismatch, Path.toUri: same as the JVM", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "jdkfw-"));
  put(
    join(dir, "src/mod/Fw.java"),
    `package mod;
import java.io.IOException;
import java.nio.file.*;
import java.nio.file.attribute.BasicFileAttributes;
import java.util.*;
import java.util.stream.*;
public class Fw {
  public static String run() throws Exception {
    Path root = Paths.get("cfgw");
    Files.createDirectories(root.resolve("sub/deep"));
    Files.writeString(root.resolve("a.json"), "11");
    Files.writeString(root.resolve("b.txt"), "12");
    Files.writeString(root.resolve("sub/c.json"), "3");
    Files.writeString(root.resolve("sub/deep/d.json"), "4");
    List<String> globbed = new ArrayList<>();
    try (DirectoryStream<Path> ds = Files.newDirectoryStream(root, "*.json")) { for (Path p : ds) globbed.add(p.getFileName().toString()); }
    List<String> filtered = new ArrayList<>();
    try (DirectoryStream<Path> ds = Files.newDirectoryStream(root, p -> Files.isDirectory(p))) { for (Path p : ds) filtered.add(p.getFileName().toString()); }
    List<String> visited = new ArrayList<>();
    Files.walkFileTree(root, new SimpleFileVisitor<Path>() {
      @Override public FileVisitResult visitFile(Path file, BasicFileAttributes attrs) { visited.add(file.getFileName() + ":" + attrs.size() + ":" + attrs.isDirectory()); return FileVisitResult.CONTINUE; }
      @Override public FileVisitResult preVisitDirectory(Path d, BasicFileAttributes attrs) { return d.getFileName().toString().equals("deep") ? FileVisitResult.SKIP_SUBTREE : FileVisitResult.CONTINUE; }
    });
    Collections.sort(visited);
    String found;
    try (Stream<Path> s = Files.find(root, 5, (p, at) -> p.toString().endsWith(".json") && at.isRegularFile())) { found = s.map(p -> p.getFileName().toString()).sorted().collect(Collectors.joining(",")); }
    BasicFileAttributes at = Files.readAttributes(root.resolve("a.json"), BasicFileAttributes.class);
    long mm = Files.mismatch(root.resolve("a.json"), root.resolve("b.txt"));
    boolean uri = root.resolve("a.json").toUri().toString().endsWith("cfgw/a.json");
    Collections.sort(globbed);
    return globbed + "|" + filtered + "|" + visited + "|" + found + "|" + at.size() + at.isRegularFile() + "|" + mm + "|" + uri + "|" + Files.isSameFile(root, root);
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Fw.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) throws Exception { String r = mod.Fw.run(); System.err.print(r); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = spawnSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8", cwd: dir }).stderr.replace(/^Picked up .*\n/gm, "");
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Fw", "run", "()Ljava/lang/String;", undefined, []), jvm);
});

test("a long handed to the game where it takes an int: its low 32 bits (PacketFixer's NbtAccounter quota)", async () => {
  const { checkedRaw } = await import("../src/runtime/handles.ts");
  assert.equal(checkedRaw("I", 2097152n), 2097152);
  assert.equal(checkedRaw("I", (1n << 32n) + 5n), 5);
  assert.equal(checkedRaw("J", 7n), 7n);
});

test("JDK interface defaults on a mod class that doesn't declare them: Iterable.forEach, Iterator.forEachRemaining (e4mc's config keys)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkdef-"));
  put(
    join(dir, "src/mod/It.java"),
    `package mod;
import java.util.*;
public class It {
  interface Key extends Iterable<String> {}
  static class K implements Key { public Iterator<String> iterator() { return List.of("a", "b").iterator(); } }
  static class Two implements Iterator<String> {
    int i;
    public boolean hasNext() { return i < 2; }
    public String next() { return "n" + (i++); }
  }
  public static String run() {
    StringBuilder o = new StringBuilder();
    Key k = new K();
    k.forEach(o::append);
    new Two().forEachRemaining(o::append);
    return o.toString();
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/It.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/It", "run", "()Ljava/lang/String;", undefined, []), "abn0n1");
});

test("Gson's new TypeToken<X>() {} in a mod: getType() is X from the class's generic signature, also its generic superclass", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "tt-"));
  // A stand-in for Gson's TypeToken to compile against (the runtime never runs it).
  put(join(dir, "stub/com/google/gson/reflect/TypeToken.java"), `package com.google.gson.reflect;
public class TypeToken<T> { protected TypeToken() { throw new IllegalStateException("game TypeToken"); } public java.lang.reflect.Type getType() { return null; } public Class<? super T> getRawType() { return null; } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), join(dir, "stub/com/google/gson/reflect/TypeToken.java")], { stdio: "ignore" });
  put(
    join(dir, "src/mod/Tt.java"),
    `package mod;
import java.util.*;
import com.google.gson.reflect.TypeToken;
public class Tt {
  static class Cfg { int a; }
  public static String run() {
    TypeToken<Map<String, List<Cfg>>> t = new TypeToken<Map<String, List<Cfg>>>() {};
    java.lang.reflect.Type type = t.getType();
    return type.getTypeName() + "|" + t.getRawType().getName() + "|" + t.getClass().getGenericSuperclass().getTypeName() + "|" + new TypeToken<Cfg>() {}.getType().getTypeName();
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/Tt.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = String(vm.call("mod/Tt", "run", "()Ljava/lang/String;", undefined, [])).split("|");
  assert.equal(got[0], "java.util.Map<java.lang.String, java.util.List<mod.Tt$Cfg>>");
  assert.equal(got[1], "java.util.Map");
  assert.equal(got[2], "com.google.gson.reflect.TypeToken<java.util.Map<java.lang.String, java.util.List<mod.Tt$Cfg>>>");
  assert.equal(got[3], "mod.Tt$Cfg");
});

// Collectors a mod builds itself: Collector.of (both forms) and a class implementing Collector
// (ShulkerBoxTooltip's RootConfigNode.Builder: "Stream.collect(Collector) is not available").
const COLL = `package mod;
import java.util.*;
import java.util.function.*;
import java.util.stream.*;
public class C {
  static final class Joiner implements Collector<String, StringBuilder, String> {
    public Supplier<StringBuilder> supplier() { return StringBuilder::new; }
    public BiConsumer<StringBuilder, String> accumulator() { return (b, s) -> b.append('<').append(s).append('>'); }
    public BinaryOperator<StringBuilder> combiner() { return StringBuilder::append; }
    public Function<StringBuilder, String> finisher() { return b -> b.toString().toUpperCase(); }
    public Set<Characteristics> characteristics() { return Set.of(); }
  }
  public static String run() {
    List<String> xs = List.of("a", "bb", "c");
    String one = xs.stream().collect(new Joiner());
    ArrayList<String> two = xs.stream().collect(Collector.of(ArrayList::new, ArrayList::add, (l, r) -> { l.addAll(r); return l; }));
    Integer three = xs.stream().collect(Collector.of(() -> new int[1], (t, s) -> t[0] += s.length(), (l, r) -> l, t -> t[0]));
    return one + "|" + two + "|" + three;
  }
}`;

test("Collectors of a mod's own: Collector.of and a class implementing Collector, same as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkc-"));
  put(join(dir, "src/mod/C.java"), COLL);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/C.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) { System.out.print(mod.C.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/C", "run", "()Ljava/lang/String;", undefined, [])), jvm);
});

// Loosened rules (owner, 2026-12-08): thread groups, Thread.ofVirtual/ofPlatform builders, thread
// pools as the single-threaded executor, and an empty environment (Advancement Plaques' Night Config,
// Particle Core / Fzzy Config, mezz_config's DelayedExecutor, Resourceful Lib, MaLiLib).
const THR = `package mod;
import java.util.concurrent.*;
public class T {
  static String log = "";
  public static String run() throws Exception {
    ThreadGroup g = new ThreadGroup("cfg");
    Thread t = new Thread(g, () -> log += "group;", "w");
    t.start(); t.join();
    Thread.ofVirtual().name("v").start(() -> log += "virtual;").join();
    Thread u = Thread.ofPlatform().name("p-", 0).unstarted(() -> log += "platform;");
    u.start(); u.join();
    ScheduledThreadPoolExecutor ex = new ScheduledThreadPoolExecutor(1);
    Future<?> f = ex.submit(() -> { log += "pool;"; });
    f.get();
    ex.shutdown();
    log += "env=" + System.getenv().size() + "," + (System.getenv("HOME") == null) + ";";
    log += g.getName() + "," + u.getName();
    return log;
  }
}`;

test("threads, thread groups, builders, pools and the environment run here (loosened rules)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkt-"));
  put(join(dir, "src/mod/T.java"), THR);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/T.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/T", "run", "()Ljava/lang/String;", undefined, [])), "group;virtual;platform;pool;env=0,true;cfg,p-0");
});

// java.lang.reflect.Proxy (loosened rules): an event invoker as a proxy, with a plain InvocationHandler
// and with Guava's AbstractInvocationHandler (Puzzles Lib's FabricEventFactory, Architectury's EventFactory).
const PRX = `package mod;
import java.lang.reflect.*;
public class P {
  public interface Hit { int hit(String who, int dmg); }
  static abstract class AbstractInvocationHandlerStandIn {}
  public static String run() {
    InvocationHandler h = (proxy, m, a) -> m.getName().equals("hit") ? ((String) a[0]).length() + (Integer) a[1] : null;
    Hit p = (Hit) Proxy.newProxyInstance(P.class.getClassLoader(), new Class<?>[] { Hit.class }, h);
    return p.hit("ab", 40) + "," + (p instanceof Hit) + "," + Proxy.getInvocationHandler(p).equals(h);
  }
}`;

test("Proxy.newProxyInstance: calls on the proxy go to the handler with the Method and boxed args", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkp-"));
  put(join(dir, "src/mod/P.java"), PRX);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/P.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/P", "run", "()Ljava/lang/String;", undefined, [])), "42,true,true");
});

test("commons-lang3 function helpers (PuzzlesLib's mods call Consumers.nop()): same output as the real library's behavior", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "cl3-"));
  // Compile against stand-ins with the real signatures (the game ships commons-lang3; the test has no jar).
  put(join(dir, "stub/org/apache/commons/lang3/function/Consumers.java"), "package org.apache.commons.lang3.function; public class Consumers { public static <T> java.util.function.Consumer<T> nop() { return null; } public static <T> void accept(java.util.function.Consumer<T> c, T t) {} }");
  put(join(dir, "stub/org/apache/commons/lang3/function/Suppliers.java"), "package org.apache.commons.lang3.function; public class Suppliers { public static <T> T get(java.util.function.Supplier<T> s) { return null; } }");
  put(join(dir, "src/mod/C.java"), `package mod;
import org.apache.commons.lang3.function.*;
public class C {
  public static String run() {
    StringBuilder o = new StringBuilder();
    Consumers.<String>nop().accept("ignored");
    Consumers.accept(s -> o.append(s), "hi");
    Consumers.accept(null, "x");
    o.append(Suppliers.get(() -> "-got")).append(Suppliers.get(null) == null);
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), ...files(join(dir, "stub"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/C.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/C", "run", "()Ljava/lang/String;", undefined, [])), "hi-gottrue");
});

test("Validate, log4j Strings and Level, Guava Queues (member gaps from the last real-client report)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "libgap-"));
  put(join(dir, "stub/org/apache/commons/lang3/Validate.java"), "package org.apache.commons.lang3; public class Validate { public static <T> T notNull(T o, String m, Object... a) { return o; } public static void isTrue(boolean b, String m, Object... a) {} }");
  put(join(dir, "stub/org/apache/logging/log4j/util/Strings.java"), "package org.apache.logging.log4j.util; public class Strings { public static boolean isEmpty(CharSequence s) { return false; } public static boolean isBlank(String s) { return false; } }");
  put(join(dir, "stub/org/apache/logging/log4j/Level.java"), "package org.apache.logging.log4j; public class Level { public static final Level INFO = null; }");
  put(join(dir, "stub/com/google/common/collect/Queues.java"), "package com.google.common.collect; public class Queues { public static <E> java.util.concurrent.ConcurrentLinkedQueue<E> newConcurrentLinkedQueue() { return null; } }");
  put(join(dir, "src/mod/V.java"), `package mod;
import org.apache.commons.lang3.Validate;
import org.apache.logging.log4j.util.Strings;
import org.apache.logging.log4j.Level;
import com.google.common.collect.Queues;
public class V {
  public static String run() {
    StringBuilder o = new StringBuilder();
    o.append(Validate.notNull("a", "x %s", 1));
    try { Validate.notNull(null, "missing %s", "thing"); } catch (NullPointerException e) { o.append(",").append(e.getMessage()); }
    try { Validate.isTrue(false, "bad %s", 2); } catch (IllegalArgumentException e) { o.append(",").append(e.getMessage()); }
    o.append(",").append(Strings.isEmpty("")).append(Strings.isEmpty(null)).append(Strings.isBlank(" x "));
    o.append(",").append(Level.INFO == Level.INFO).append(Level.INFO);
    java.util.concurrent.ConcurrentLinkedQueue<String> q = Queues.newConcurrentLinkedQueue();
    q.add("p"); q.add("q");
    o.append(",").append(q.poll()).append(q.size());
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), ...files(join(dir, "stub"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/V.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/V", "run", "()Ljava/lang/String;", undefined, [])), "a,missing thing,bad 2,truetruefalse,trueINFO,p1");
});

test("Math exact arithmetic, Collections.EMPTY_LIST and thread pool tuning (jdk gaps from the last report)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkgap-"));
  put(join(dir, "src/mod/E.java"), `package mod;
import java.util.*;
import java.util.concurrent.*;
public class E {
  public static String run() {
    StringBuilder o = new StringBuilder();
    o.append(Math.toIntExact(5L)).append(Math.addExact(2, 3)).append(Math.multiplyExact(4L, 5L));
    try { Math.toIntExact(1L << 40); } catch (ArithmeticException e) { o.append(",ovf"); }
    try { Math.addExact(Integer.MAX_VALUE, 1); } catch (ArithmeticException e) { o.append(",ovf2"); }
    o.append(",").append(Collections.EMPTY_LIST.size()).append(Collections.EMPTY_MAP.isEmpty());
    java.util.List<String> names = new ArrayList<>(List.of("b", "a", "C"));
    names.sort(java.text.Collator.getInstance());
    o.append(",").append(names);
    java.util.HexFormat h = java.util.HexFormat.of();
    o.append(",").append(h.formatHex(new byte[] {1, (byte) 0xab})).append(h.withUpperCase().toHexDigits((byte) 10)).append(h.parseHex("ff01").length);
    ThreadPoolExecutor p = new ThreadPoolExecutor(1, 1, 0, TimeUnit.SECONDS, new LinkedBlockingQueue<>());
    p.allowCoreThreadTimeOut(true);
    ScheduledThreadPoolExecutor s = new ScheduledThreadPoolExecutor(1);
    s.setRemoveOnCancelPolicy(true);
    p.execute(() -> o.append(",ran"));
    ExecutorService t = Executors.newThreadPerTaskExecutor(Executors.defaultThreadFactory());
    t.execute(() -> o.append(",ran2"));
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/E.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/E", "run", "()Ljava/lang/String;", undefined, [])), "5520,ovf,ovf2,0true,[a, b, C],01ab0A2,ran,ran2");
});

test("DecimalFormatSymbols: the US symbols (CreativeCore reads them at startup)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dfs-"));
  put(join(dir, "src/mod/D.java"), `package mod;
import java.text.*;
public class D {
  public static String run() {
    DecimalFormatSymbols s = DecimalFormatSymbols.getInstance(java.util.Locale.US);
    s.setDecimalSeparator('.');
    DecimalFormat f = new DecimalFormat("#,##0.0", s);
    return "" + s.getDecimalSeparator() + s.getGroupingSeparator() + (s instanceof Cloneable) + f.format(1234.56);
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/D.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/D", "run", "()Ljava/lang/String;", undefined, [])), ".,true1,234.6");
});

test("StackWalker.getCallerClass: the mod class that called (BetterStats)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "sw-"));
  put(join(dir, "src/mod/W.java"), `package mod;
public class W {
  static Class<?> who() { return StackWalker.getInstance(StackWalker.Option.RETAIN_CLASS_REFERENCE).getCallerClass(); }
  public static String run() { return Caller.call(); }
}
class Caller { static String call() { return W.who().getName(); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/W.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/W", "run", "()Ljava/lang/String;", undefined, [])), "mod.Caller");
});

test("Files.getLastModifiedTime / FileTime (Euphoria Patcher checks its config's age)", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "ft-"));
  put(join(dir, "src/mod/T.java"), `package mod;
import java.nio.file.*;
import java.nio.file.attribute.FileTime;
public class T {
  public static String run() throws Exception {
    Path p = Paths.get("config/x.txt");
    Files.createDirectories(p.getParent());
    Files.writeString(p, "hi");
    FileTime t = Files.getLastModifiedTime(p);
    Files.setLastModifiedTime(p, FileTime.fromMillis(1000L));
    String miss;
    try { Files.getLastModifiedTime(Paths.get("nope")); miss = "no"; } catch (NoSuchFileException e) { miss = "missing"; }
    return (t.toMillis() > 0) + "," + Files.getLastModifiedTime(p).toMillis() + "," + (t.compareTo(FileTime.fromMillis(1000L)) > 0) + "," + miss;
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/T.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/T", "run", "()Ljava/lang/String;", undefined, [])), "true,1000,true,missing");
});

test("DateTimeFormatter made at class init (REI's initializer)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "dtf-"));
  put(join(dir, "src/mod/F.java"), `package mod;
import java.time.format.DateTimeFormatter;
public class F {
  static final DateTimeFormatter A = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm").withLocale(java.util.Locale.ROOT);
  static final DateTimeFormatter B = DateTimeFormatter.ISO_LOCAL_DATE;
  public static String run() { return A + "," + B + "," + (A instanceof DateTimeFormatter); }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/F.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/F", "run", "()Ljava/lang/String;", undefined, [])), "yyyy-MM-dd HH:mm,ISO_LOCAL_DATE,true");
});

test("Scanner over a config file (Smooth Scroll reads its config with one)", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "scan-"));
  put(join(dir, "src/mod/R.java"), `package mod;
import java.io.File;
import java.nio.file.*;
import java.util.Scanner;
public class R {
  public static String run() throws Exception {
    Files.createDirectories(Paths.get("config"));
    Files.writeString(Paths.get("config/s.cfg"), "speed 3\\nlabel hello world\\r\\n2.5 true");
    StringBuilder o = new StringBuilder();
    try (Scanner sc = new Scanner(new File("config/s.cfg"))) {
      o.append(sc.next()).append(sc.nextInt()).append("|").append(sc.nextLine()).append("|").append(sc.nextLine());
      o.append("|").append(sc.nextDouble()).append(sc.nextBoolean()).append(sc.hasNext()).append(sc.hasNextLine());
    }
    try { new Scanner(new File("nope")); } catch (java.io.FileNotFoundException e) { o.append(",missing"); }
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/R.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/R", "run", "()Ljava/lang/String;", undefined, [])), "speed3||label hello world|2.5truefalsefalse,missing");
});

test("URLEncoder/URLDecoder, null streams, File permissions, Class.asSubclass (gaps from run 48547320600)", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "gaps10-"));
  put(join(dir, "src/mod/G.java"), `package mod;
import java.net.*;
import java.nio.charset.StandardCharsets;
public class G {
  public static String run() throws Exception {
    StringBuilder o = new StringBuilder();
    o.append(URLEncoder.encode("a b&c=d/é", StandardCharsets.UTF_8)).append(",").append(URLDecoder.decode("a+b%26c", "UTF-8"));
    java.io.Writer w = java.io.Writer.nullWriter(); w.write("x"); w.close();
    o.append(",").append(java.io.InputStream.nullInputStream().read());
    java.io.File f = new java.io.File("config/p.txt"); f.getParentFile().mkdirs(); java.nio.file.Files.writeString(f.toPath(), "x");
    o.append(",").append(f.setWritable(true, false));
    Class<? extends Number> c = Integer.class.asSubclass(Number.class);
    o.append(",").append(c.getSimpleName());
    try { String.class.asSubclass(Number.class); } catch (ClassCastException e) { o.append(",cce"); }
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-encoding", "UTF-8", "-d", join(dir, "out"), join(dir, "src/mod/G.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/G", "run", "()Ljava/lang/String;", undefined, [])), "a+b%26c%3Dd%2F%C3%A9,a b&c,-1,true,Integer,cce");
});

test("LocalDateTime.now / LocalDate and formatting (REI's initializer)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "ldt-"));
  put(join(dir, "src/mod/L.java"), `package mod;
import java.time.*;
import java.time.format.DateTimeFormatter;
public class L {
  public static String run() {
    LocalDateTime now = LocalDateTime.now();
    boolean sane = now.getYear() >= 2024 && now.getMonthValue() >= 1 && now.getMonthValue() <= 12;
    LocalDate d = LocalDate.of(2026, 4, 1);
    return sane + "," + d + "," + d.getMonthValue() + d.getDayOfMonth() + "," + LocalDateTime.of(2026, 1, 2, 3, 4, 5).format(DateTimeFormatter.ofPattern("dd/MM/yyyy HH:mm:ss")) + "," + DateTimeFormatter.ISO_LOCAL_DATE.format(d);
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/L.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(String(vm.call("mod/L", "run", "()Ljava/lang/String;", undefined, [])), "true,2026-04-01,41,02/01/2026 03:04:05,2026-04-01");
});
