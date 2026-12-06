import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

// What mods call (api-check's missing list): run here and on the JVM, the outputs must match.
const SRC = `package mod;
import java.math.*;
import java.util.*;
import java.util.concurrent.*;
import java.text.SimpleDateFormat;
import java.security.MessageDigest;
import java.nio.*;
public class Jdk {
  static String hex(byte[] b) { StringBuilder s = new StringBuilder(); for (byte x : b) s.append(String.format("%02x", x)); return s.toString(); }
  public static String run() throws Exception {
    StringBuilder o = new StringBuilder();
    o.append("abcdef", 1, 4).append(new char[] {'x', 'y', 'z'}, 1, 2).append((CharSequence) new StringBuilder("pq"), 0, 1);
    Appendable ap = new StringBuilder(); ap.append("AB", 1, 2).append('c').append("d"); o.append(ap).append('|');
    BigDecimal a = new BigDecimal("12.345");
    o.append(a.setScale(2, RoundingMode.HALF_UP)).append(' ').append(a.setScale(1, RoundingMode.DOWN)).append(' ');
    o.append(BigDecimal.valueOf(0.1).add(BigDecimal.valueOf(0.2))).append(' ').append(BigDecimal.valueOf(2.5).setScale(0, RoundingMode.HALF_EVEN)).append(' ');
    o.append(new BigDecimal("1").divide(new BigDecimal("3"), 4, RoundingMode.HALF_UP)).append(' ').append(new BigDecimal("1.50").stripTrailingZeros().toPlainString()).append(' ');
    o.append(new BigDecimal("0.0000001")).append(' ').append(BigDecimal.valueOf(100.0)).append(' ').append(new BigDecimal(0.5)).append(' ').append(BigDecimal.TEN.multiply(a).doubleValue()).append('|');
    java.lang.ref.WeakReference<String> w = new java.lang.ref.WeakReference<>("kept");
    o.append(w.get()).append(' ').append(TimeUnit.SECONDS.toMillis(3)).append(' ').append(TimeUnit.MILLISECONDS.convert(2, TimeUnit.MINUTES)).append(' ').append(TimeUnit.valueOf("HOURS").ordinal()).append('|');
    SimpleDateFormat f = new SimpleDateFormat("yyyy-MM-dd HH:mm:ss.SSS EEE MMM a h Z");
    f.setTimeZone(TimeZone.getTimeZone("UTC"));
    o.append(f.format(new Date(1700000000123L))).append(' ');
    Calendar c = Calendar.getInstance(TimeZone.getTimeZone("GMT+2"));
    c.setTime(new Date(1700000000123L));
    o.append(c.get(Calendar.YEAR)).append('/').append(c.get(Calendar.MONTH)).append('/').append(c.get(Calendar.DAY_OF_MONTH)).append(' ').append(c.get(Calendar.HOUR_OF_DAY)).append(' ').append(c.get(Calendar.DAY_OF_WEEK)).append(' ');
    c.add(Calendar.DAY_OF_MONTH, 20);
    o.append(c.get(Calendar.MONTH)).append('/').append(c.get(Calendar.DAY_OF_MONTH)).append(' ').append(TimeZone.getTimeZone("GMT+2").getOffset(0L)).append('|');
    byte[] abc = "abc".getBytes("UTF-8");
    o.append(hex(MessageDigest.getInstance("MD5").digest(abc))).append(' ').append(hex(MessageDigest.getInstance("SHA-1").digest(abc))).append(' ').append(hex(MessageDigest.getInstance("SHA-256").digest(abc))).append('|');
    ByteBuffer bb = ByteBuffer.allocate(16).order(ByteOrder.LITTLE_ENDIAN);
    bb.putInt(0x01020304).putFloat(1.5f).putLong(7L);
    bb.flip();
    o.append(bb.remaining()).append(' ').append(bb.get()).append(' ').append(bb.getInt(4)).append(' ').append(bb.array().length).append('|');
    o.append(Byte.parseByte("-12")).append(' ').append(Short.parseShort("7f", 16)).append(' ').append(Arrays.toString(java.util.regex.Pattern.compile(",").split("a,b,,c,,", 3))).append(' ').append(Arrays.toString(java.util.regex.Pattern.compile(",").split("a,b,,", -1))).append(' ');
    Iterator<String> it = Collections.emptyIterator();
    Queue<String> q = new ConcurrentLinkedQueue<>();
    q.offer("x"); q.offer("y");
    o.append(it.hasNext()).append(' ').append(q.poll()).append(q.size()).append(q instanceof Queue).append('|');
    java.awt.Color col = new java.awt.Color(10, 20, 30);
    o.append(new BigDecimal("1.25").movePointRight(1)).append(' ').append(new BigDecimal("7.5").remainder(new BigDecimal("2"))).append(' ').append(new BigDecimal("1.1").pow(2)).append(' ').append("Apple".compareToIgnoreCase("apricot")).append(' ').append(Double.valueOf(Double.NaN).isNaN()).append(' ');
    Map<String, Integer> mp = new HashMap<>(); mp.put("k", 1);
    o.append(mp.replace("k", 2, 3)).append(mp.replace("k", 1, 5)).append(mp.get("k")).append(' ');
    Set<String> cs = new java.util.concurrent.CopyOnWriteArraySet<>(List.of("b", "a", "b"));
    o.append(cs).append(' ');
    CountDownLatch latch = new CountDownLatch(2); latch.countDown();
    boolean early = latch.await(1, TimeUnit.MILLISECONDS); latch.countDown(); latch.await();
    Semaphore sem = new Semaphore(1); boolean t1 = sem.tryAcquire(); boolean t2 = sem.tryAcquire(); sem.release();
    o.append(early).append(latch.getCount()).append(t1).append(t2).append(sem.availablePermits()).append('|');
    BitSet bs = new BitSet(); bs.set(3); bs.set(40, 44); bs.flip(41); BitSet b2 = new BitSet(); b2.set(3); b2.set(100); BitSet b3 = (BitSet) bs.clone(); b3.and(b2);
    o.append(bs).append(bs.cardinality()).append(' ').append(bs.length()).append(' ').append(bs.nextSetBit(4)).append(' ').append(bs.nextClearBit(40)).append(' ').append(b3).append(bs.intersects(b2)).append(' ').append(Arrays.toString(bs.toLongArray())).append(' ').append(bs.hashCode()).append(' ').append(BitSet.valueOf(new long[]{5L, 1L})).append('|');
    byte[] raw = {(byte) 0xfb, (byte) 0xff, 0x00, 0x61, 0x62};
    String e1 = Base64.getEncoder().encodeToString(raw), e2 = Base64.getUrlEncoder().withoutPadding().encodeToString(raw);
    o.append(e1).append(' ').append(e2).append(' ').append(Arrays.toString(Base64.getDecoder().decode(e1))).append(Arrays.toString(Base64.getUrlDecoder().decode(e2))).append(' ').append(new String(Base64.getDecoder().decode("aGVsbG8gd29ybGQ="), "UTF-8")).append(' ');
    try { Base64.getDecoder().decode("a$b="); } catch (IllegalArgumentException ex) { o.append("bad"); }
    java.util.concurrent.atomic.AtomicReferenceArray<String> ara = new java.util.concurrent.atomic.AtomicReferenceArray<>(3);
    boolean cas = ara.compareAndSet(1, null, "q"); java.util.concurrent.atomic.AtomicLongArray ala = new java.util.concurrent.atomic.AtomicLongArray(new long[] {5L});
    o.append(cas).append(ara).append(ara.length()).append(ala.incrementAndGet(0)).append(ala.getAndAdd(0, 4L)).append(ala.get(0)).append(' ');
    ClassValue<String> cv = new ClassValue<>() { int n; protected String computeValue(Class<?> c) { return c.getSimpleName() + (n++); } };
    o.append(cv.get(String.class)).append(cv.get(Integer.class)).append(cv.get(String.class)).append(' ');
    try { javax.swing.UIManager.getSystemLookAndFeelClassName(); o.append("ui"); } catch (Exception ex) { o.append(ex instanceof UnsupportedOperationException); }
    o.append(java.awt.GraphicsEnvironment.isHeadless()).append(' ');
    EnumMap<TimeUnit, String> em = new EnumMap<>(TimeUnit.class); em.put(TimeUnit.SECONDS, "s");
    o.append(' ').append(em.get(TimeUnit.SECONDS)).append(em.containsKey(TimeUnit.DAYS)).append(' ').append(System.setProperty("lm.test", "x")).append(System.getProperty("lm.test")).append(Boolean.getBoolean("lm.test")).append('|');
    o.append(col.getRGB()).append(' ').append(col.getGreen()).append(' ').append(java.awt.Color.RED.getRed()).append(' ').append(new java.awt.Color(0x11223344, true).getAlpha()).append(' ').append(java.awt.Color.HSBtoRGB(0.5f, 1f, 1f));
    StringBuilder sc = new StringBuilder("abc"); sc.setCharAt(1, 'X');
    o.append('|').append(sc).append(java.util.List.of(1, 2, 3, 4, 5, 6, 7, 8)).append(java.util.Map.of("a", 1, "b", 2, "c", 3, "d", 4, "e", 5, "f", 6, "g", 7).size());
    return o.toString();
  }
}`;

test("more of the Java class library (BigDecimal, references, TimeUnit, dates, digests, ByteBuffer, Color...): same output as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkextra-"));
  put(join(dir, "src/mod/Jdk.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Jdk.java")], { stdio: "ignore" });
  const harness = `public class H { public static void main(String[] a) throws Exception { System.out.print(mod.Jdk.run()); } }`;
  put(join(dir, "h/H.java"), harness);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-Djava.awt.headless=true", "-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("mod/Jdk", "run", "()Ljava/lang/String;", undefined, []);
  const parts = (s: string) => s.split("|");
  assert.deepEqual(parts(String(got)), parts(jvm));
});

test("java.io.File in mod storage: renameTo, lastModified/setLastModified, listFiles with filters", { skip: !java && "no java on PATH" }, async () => {
  const { Vfs } = await import("../src/runtime/vfs.ts");
  const dir = mkdtempSync(join(tmpdir(), "jdkfile-"));
  put(
    join(dir, "src/mod/Files2.java"),
    `package mod;
import java.io.*;
import java.nio.file.*;
public class Files2 {
  public static String run() throws Exception {
    Files.writeString(Path.of("config/a.txt"), "hi");
    Files.writeString(Path.of("config/b.json"), "{}");
    File a = new File("config/a.txt");
    boolean moved = a.renameTo(new File("config/c.txt"));
    File c = new File("config/c.txt");
    long t = c.lastModified();
    c.setLastModified(5000L);
    File[] txt = new File("config").listFiles((d, n) -> n.endsWith(".txt"));
    File[] files = new File("config").listFiles(f -> f.getName().startsWith("b"));
    java.util.List<String> lines = com.google.common.io.Files.readLines(c, java.nio.charset.StandardCharsets.UTF_8);
    com.google.common.io.Files.write("x\\ny\\n", new File("config/g.txt"), java.nio.charset.StandardCharsets.UTF_8);
    if (!lines.equals(java.util.List.of("hi")) || !com.google.common.io.Files.readLines(new File("config/g.txt"), java.nio.charset.StandardCharsets.UTF_8).equals(java.util.List.of("x", "y"))) return "guava";
    return moved + " " + a.exists() + " " + Files.readString(c.toPath()) + " " + (t > 0) + " " + c.lastModified() + " " + txt.length + ":" + txt[0].getName() + " " + files[0].getName() + " " + new File("config/none").lastModified();
  }
}`,
  );
  // A compile-only stand-in for Guava's Files (the runtime serves the real calls over mod storage).
  put(
    join(dir, "stub/com/google/common/io/Files.java"),
    `package com.google.common.io;
public final class Files {
  public static java.util.List<String> readLines(java.io.File f, java.nio.charset.Charset c) { throw new Error(); }
  public static void write(CharSequence s, java.io.File f, java.nio.charset.Charset c) { throw new Error(); }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), join(dir, "stub/com/google/common/io/Files.java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/Files2.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: InstanceType<typeof Vfs> }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Files2", "run", "()Ljava/lang/String;", undefined, []), "true false hi true 5000 1:c.txt b.json 0");
});

test("Runtime.getRuntime() answers (processors, memory, shutdown hooks) but exec, exit, halt, load, ProcessBuilder and ProcessHandle stay blocked", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkrt-"));
  put(
    join(dir, "src/mod/Rt.java"),
    `package mod;
public class Rt {
  public static String ok() { Runtime r = Runtime.getRuntime(); r.addShutdownHook(new Thread(() -> {})); return r.availableProcessors() + " " + (r.maxMemory() > r.freeMemory()); }
  public static void exec() throws Exception { Runtime.getRuntime().exec(new String[] {"sh"}); }
  public static void exit() { Runtime.getRuntime().exit(0); }
  public static void halt() { Runtime.getRuntime().halt(0); }
  public static void load() { Runtime.getRuntime().loadLibrary("x"); }
  public static void pb() throws Exception { new ProcessBuilder("sh", "-c", "true").start(); }
  public static void pbInherit() throws Exception { new ProcessBuilder(java.util.List.of("sh")).inheritIO().start().waitFor(); }
  public static void pid() { ProcessHandle.current().pid(); }
  public static void execOne() throws Exception { Runtime.getRuntime().exec("sh"); }
  public static String nativeFallback() { try { System.loadLibrary("velocity-compress"); return "native"; } catch (UnsatisfiedLinkError e) { return "fallback: " + e.getClass().getName(); } }
  private static native int fast(int x);
  public static String nativeMethod() { try { return "native " + fast(1); } catch (Throwable t) { return "fallback"; } }
  public static String caught() { try { Runtime.getRuntime().exec(new String[] {"open", "x"}); return "ran"; } catch (Throwable t) { return "caught " + t; } }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Rt.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Rt", "ok", "()Ljava/lang/String;", undefined, []), "1 true");
  for (const m of ["exec", "exit", "halt", "pb", "pbInherit", "pid", "execOne"]) assert.throws(() => vm.call("mod/Rt", m, "()V", undefined, []), /SECURITY/, m);
  // Native code never loads: the mod sees UnsatisfiedLinkError, as on a JVM without the library.
  assert.throws(() => vm.call("mod/Rt", "load", "()V", undefined, []), /UnsatisfiedLinkError/);
  assert.equal(vm.call("mod/Rt", "nativeFallback", "()Ljava/lang/String;", undefined, []), "fallback: java.lang.UnsatisfiedLinkError");
  assert.equal(vm.call("mod/Rt", "nativeMethod", "()Ljava/lang/String;", undefined, []), "fallback");
  // A blocked call is not a Java exception the mod can catch and carry on from (no process either way).
  assert.throws(() => vm.call("mod/Rt", "caught", "()Ljava/lang/String;", undefined, []), /SECURITY/);
});

test("mod classes on AbstractList/AbstractCollection/AbstractMap: removal and putAll go through the mod's own methods, as the JDK", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkabs-"));
  put(
    join(dir, "src/mod/Abs.java"),
    `package mod;
import java.util.*;
public class Abs {
  static class L extends AbstractList<String> {
    final ArrayList<String> xs = new ArrayList<>(List.of("a", "b", "a", "c"));
    public String get(int i) { return xs.get(i); }
    public int size() { return xs.size(); }
    public String remove(int i) { return xs.remove(i); }
    public void add(int i, String s) { xs.add(i, s); }
  }
  static class RO extends AbstractList<String> { public String get(int i) { return "x"; } public int size() { return 1; } }
  static class C extends AbstractCollection<Integer> {
    final ArrayList<Integer> xs = new ArrayList<>(List.of(1, 2, 3, 4));
    public Iterator<Integer> iterator() { return xs.iterator(); }
    public int size() { return xs.size(); }
  }
  static class M extends AbstractMap<String, Integer> {
    final HashMap<String, Integer> m = new HashMap<>();
    public Set<Map.Entry<String, Integer>> entrySet() { return m.entrySet(); }
    public Integer put(String k, Integer v) { return m.put(k, v); }
  }
  public static String run() {
    StringBuilder o = new StringBuilder();
    L l = new L(); l.remove("a"); o.append(l).append(' '); l.removeIf(s -> s.equals("c")); o.append(l).append(' '); l.add("z"); l.retainAll(List.of("z", "b")); o.append(l).append(' '); l.clear(); o.append(l.size()).append(' ');
    try { new RO().remove("x"); } catch (UnsupportedOperationException e) { o.append("uoe "); }
    C c = new C(); c.removeIf(x -> x % 2 == 0); o.append(c.xs).append(' '); c.remove(3); o.append(c.xs).append(' ');
    M m = new M(); m.putAll(Map.of("k", 1)); o.append(m.get("k")).append(m.remove("k")).append(m.size());
    return o.toString();
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Abs.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) { System.out.print(mod.Abs.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Abs", "run", "()Ljava/lang/String;", undefined, []), jvm);
});

test("map views and set iterators remove from what they show (entrySet().removeIf, keySet().remove, iterator().remove...), as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkviews-"));
  put(
    join(dir, "src/mod/Views.java"),
    `package mod;
import java.util.*;
public class Views {
  public static String run() {
    StringBuilder o = new StringBuilder();
    Map<String, Integer> m = new LinkedHashMap<>();
    for (String k : List.of("a", "b", "c", "d", "e")) m.put(k, k.charAt(0) - 'a');
    m.entrySet().removeIf(e -> e.getValue() == 1);
    m.keySet().remove("c");
    m.values().removeIf(v -> v == 4);
    o.append(m).append(' ').append(m.keySet() instanceof Set).append(' ');
    Iterator<Map.Entry<String, Integer>> it = m.entrySet().iterator();
    while (it.hasNext()) if (it.next().getKey().equals("a")) it.remove();
    o.append(m).append(' ');
    for (Iterator<String> ki = m.keySet().iterator(); ki.hasNext();) { ki.next(); ki.remove(); }
    o.append(m.isEmpty()).append(' ');
    TreeMap<Integer, String> t = new TreeMap<>(Map.of(3, "c", 1, "a", 2, "b"));
    t.keySet().removeAll(List.of(2)); t.values().retainAll(List.of("c"));
    o.append(t).append(' ');
    Set<Integer> s = new HashSet<>(List.of(1, 2, 3, 4));
    for (Iterator<Integer> si = s.iterator(); si.hasNext();) if (si.next() % 2 == 0) si.remove();
    o.append(new TreeSet<>(s)).append(' ');
    Map<String, Integer> h = new HashMap<>(Map.of("x", 1, "y", 2)); h.entrySet().clear(); o.append(h.size()).append(' ');
    try { Map.of("k", 1).keySet().remove("k"); } catch (UnsupportedOperationException e) { o.append("uoe"); }
    return o.toString();
  }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/Views.java")], { stdio: "ignore" });
  put(join(dir, "h/H.java"), `public class H { public static void main(String[] a) { System.out.print(mod.Views.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "hout"), join(dir, "h/H.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "hout")}`, "H"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Views", "run", "()Ljava/lang/String;", undefined, []), jvm);
});
