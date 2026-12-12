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

// Java library calls the fix map lists for the most mods (run 48946330725), one line each.
const LINES: [string, string][] = [
  ["bigdecimal", `o.append(java.math.BigDecimal.valueOf(2.5)).append(' ').append(java.math.BigDecimal.valueOf(42L)).append(' ').append(java.math.BigDecimal.valueOf(7L).longValueExact())`],
  ["spliterator", `java.util.Spliterator<Integer> sp = new java.util.ArrayList<>(java.util.List.of(1, 2, 3)).spliterator(); o.append(sp.estimateSize()).append(sp.getExactSizeIfKnown()).append(sp.hasCharacteristics(java.util.Spliterator.SIZED)); sp.tryAdvance(x -> o.append('<').append(x)); sp.forEachRemaining(x -> o.append(x)); java.util.Spliterator<Integer> s2 = ((Iterable<Integer>) java.util.List.of(4, 5)).spliterator(); s2.forEachRemaining(o::append)`],
  ["stream-support", `o.append(java.util.stream.StreamSupport.stream(java.util.List.of(1, 2, 3).spliterator(), false).mapToInt(i -> i).sum())`],
  ["stringjoiner", `java.util.StringJoiner j = new java.util.StringJoiner(", ", "[", "]"); j.add("a").add("b"); java.util.StringJoiner k = new java.util.StringJoiner("-"); k.setEmptyValue("none"); o.append(j).append(j.length()).append(k); k.add("x"); o.append(k)`],
  ["math", `o.append(Math.floorMod(-7L, 3)).append(Math.floorMod(7, -3)).append(Math.copySign(2.0, -1.0)).append(Long.numberOfTrailingZeros(8L)).append(Long.numberOfLeadingZeros(1L)).append(Float.floatToRawIntBits(1.0f))`],
  ["arrays-fill", `boolean[] b = new boolean[3]; java.util.Arrays.fill(b, true); int[] a = new int[5]; java.util.Arrays.fill(a, 1, 3, 9); o.append(b[2]).append(java.util.Arrays.toString(a))`],
  ["class", `o.append(java.util.Map.Entry.class.getEnclosingClass().getSimpleName()).append(String.class.getEnclosingClass()).append(java.util.ArrayList.class.getTypeParameters() != null)`],
  ["props", `java.util.Properties p = System.getProperties(); o.append(p != null).append(java.util.Locale.ROOT.getCountry().isEmpty()).append(java.util.Locale.US.getCountry())`],
  ["atomic", `java.util.concurrent.atomic.AtomicInteger ai = new java.util.concurrent.atomic.AtomicInteger(5); o.append(ai.accumulateAndGet(3, Math::max)).append(ai.getAndAccumulate(10, Integer::sum)).append(ai.get())`],
  ["locks", `java.util.concurrent.locks.StampedLock sl = new java.util.concurrent.locks.StampedLock(); long w = sl.writeLock(); sl.unlockWrite(w); long r = sl.readLock(); sl.unlockRead(r); long t = sl.tryOptimisticRead(); o.append(sl.validate(t)); java.util.concurrent.locks.LockSupport.parkNanos(1L); o.append("ok")`],
  ["refs", `java.lang.ref.ReferenceQueue<Object> q = new java.lang.ref.ReferenceQueue<>(); o.append(q.poll()); o.append(java.security.AccessController.doPrivileged((java.security.PrivilegedAction<String>) () -> "priv"))`],
  ["parsepos", `java.text.ParsePosition pp = new java.text.ParsePosition(2); pp.setIndex(5); o.append(pp.getIndex()).append(pp.getErrorIndex())`],
  ["monitor", `Object m = new Object(); synchronized (m) { m.notify(); m.notifyAll(); } o.append("mon")`],
  ["securerandom", `java.security.SecureRandom sr = new java.security.SecureRandom(); int v = sr.nextInt(10); o.append(v >= 0 && v < 10)`],
  ["datastreams", `java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream(); try (java.io.DataOutputStream d = new java.io.DataOutputStream(bo)) { d.writeInt(258); d.writeUTF("hi"); } catch (java.io.IOException e) {} try (java.io.DataInputStream di = new java.io.DataInputStream(new java.io.ByteArrayInputStream(bo.toByteArray()))) { o.append(di.readInt()).append(di.readUTF()); } catch (java.io.IOException e) { o.append("io"); }`],
  ["bi-andthen", `class P implements java.util.function.BiConsumer<String, Integer> { public void accept(String k, Integer v) { o.append(k).append(v); } } new P().andThen((k, v) -> o.append('+').append(k)).accept("q", 7)`],
  ["combine", `o.append(java.util.concurrent.CompletableFuture.completedFuture(2).thenCombine(java.util.concurrent.CompletableFuture.completedFuture(3), (x, y) -> x * y).join())`],
  ["future-state", `o.append(java.util.concurrent.CompletableFuture.completedFuture(1).state())`],
  ["matcher-region", `java.util.regex.Matcher m = java.util.regex.Pattern.compile("b+").matcher("abbbcbb"); m.region(2, 6); o.append(m.find()).append(m.start()).append(m.end()).append(m.regionStart()).append(m.regionEnd())`],
  ["deque-remove", `java.util.ArrayDeque<String> d = new java.util.ArrayDeque<>(java.util.List.of("a", "b", "a", "c")); o.append(d.removeLastOccurrence("a")).append(d).append(d.removeFirstOccurrence("c")).append(d)`],
  ["navigable", `java.util.TreeMap<Integer, String> t = new java.util.TreeMap<>(java.util.Map.of(1, "a", 5, "b", 9, "c")); o.append(t.floorEntry(6).getValue()).append(t.ceilingEntry(6).getKey()).append(t.lowerEntry(1)).append(t.higherEntry(5).getValue()).append(t.floorKey(4)).append(t.headMap(5, true).size()).append(t.tailMap(5, false).size()).append(t.descendingMap().firstKey())`],
  ["watch-service", `try (java.nio.file.WatchService ws = java.nio.file.FileSystems.getDefault().newWatchService()) { o.append(ws.poll() == null); } catch (java.io.IOException e) { o.append("io"); }`],
  ["lambda-default-overload", `Inv<String> v = (p, c) -> o.append(p).append(':').append(c); v.register("x"); v.register("P", "y")`],
  ["bigdecimal-valueof", `o.append(java.math.BigDecimal.valueOf(2.5)).append(' ').append(java.math.BigDecimal.valueOf(42L)).append(' ').append(java.math.BigDecimal.valueOf(12345L, 2)).append(' ').append(java.math.BigDecimal.valueOf(0.1).add(java.math.BigDecimal.valueOf(0.2)))`],
  ["codepoints", `o.append("ab\\uD83D\\uDE00cd".offsetByCodePoints(0, 3)).append(Character.offsetByCodePoints("ab\\uD83D\\uDE00cd", 1, 2))`],
  ["entry-compare", `java.util.List<java.util.Map.Entry<String, Integer>> l = new java.util.ArrayList<>(java.util.Map.of("a", 3, "b", 1, "c", 2).entrySet()); l.sort(java.util.Map.Entry.comparingByValue()); o.append(l.get(0).getKey()); l.sort(java.util.Map.Entry.comparingByValue(java.util.Comparator.reverseOrder())); o.append(l.get(0).getKey()); l.sort(java.util.Map.Entry.comparingByKey()); o.append(l.get(0).getKey())`],
  ["predicate-not", `o.append(java.util.stream.Stream.of("a", "", "b").filter(java.util.function.Predicate.not(String::isEmpty)).count())`],
  ["spliterators", `java.util.Iterator<String> it = java.util.List.of("x", "y").iterator(); o.append(java.util.stream.StreamSupport.stream(java.util.Spliterators.spliteratorUnknownSize(it, java.util.Spliterator.ORDERED), false).count()).append(java.util.stream.StreamSupport.stream(java.util.Spliterators.spliterator(new Object[] {1, 2, 3}, 0), false).count())`],
  ["package-spec", `Package p = J.class.getPackage(); o.append(p == null ? "nopkg" : String.valueOf(p.getSpecificationVersion()))`],
  ["manifest", `java.util.jar.Manifest m = new java.util.jar.Manifest(new java.io.ByteArrayInputStream("Manifest-Version: 1.0\\r\\nImplementation-Version: 3.2\\r\\nMain-Class: a.B\\r\\n\\r\\n".getBytes())); o.append(m.getMainAttributes().getValue("Implementation-Version")).append(m.getMainAttributes().getValue(java.util.jar.Attributes.Name.MAIN_CLASS)).append(m.getMainAttributes().getValue("Nope"))`],
  ["read-nbytes", `java.io.DataInputStream d = new java.io.DataInputStream(new java.io.ByteArrayInputStream(new byte[] {1, 2, 3, 4})); o.append(d.readNBytes(2).length).append(d.read())`],
  ["unary-identity", `o.append(java.util.function.IntUnaryOperator.identity().applyAsInt(7)).append(java.util.function.IntUnaryOperator.identity().andThen(x -> x * 2).applyAsInt(4)).append(java.util.function.LongUnaryOperator.identity().applyAsLong(9L)).append(java.util.function.DoubleUnaryOperator.identity().applyAsDouble(1.5))`],
  ["math-more", `o.append(Math.rint(2.5)).append(Math.rint(3.5)).append(Math.rint(-2.5)).append(Math.tanh(0.5)).append(Math.round(Math.cosh(1) * 1e12)).append(Math.sinh(1)).append(Math.fma(2f, 3f, 1f)).append(Math.nextUp(1.0)).append(Math.ulp(1.0)).append(Math.getExponent(1024.0)).append(Math.nextDown(1.0))`],
  ["int-more", `o.append(Byte.toUnsignedInt((byte) -1)).append(Short.toUnsignedInt((short) -2)).append(Integer.reverseBytes(0x12345678)).append(Integer.toUnsignedString(-1)).append(Integer.toUnsignedString(-1, 16)).append(Long.toUnsignedString(-1L)).append(Long.toUnsignedString(-1L, 36)).append(Long.decode("0x1F")).append(Long.decode("-010")).append(Long.decode("#ff")).append(Integer.decode("42"))`],
  ["char-more", `o.append((int) Character.highSurrogate(0x1F600)).append((int) Character.lowSurrogate(0x1F600)).append(Character.getType('A')).append(Character.getType('a')).append(Character.getType('5')).append(Character.getType(' ')).append(Character.getType('-')).append(Character.getType('$')).append(Character.getType('(')).append(String.copyValueOf(new char[] {'a', 'b', 'c', 'd'}, 1, 2))`],
  ["util-more", `o.append(java.util.Objects.deepEquals(new int[][] {{1}}, new int[][] {{1}})).append(java.util.Arrays.deepToString(new Object[] {1, new int[] {2, 3}, new String[] {"x"}})).append(java.util.Arrays.binarySearch(new long[] {1, 5, 9}, 5L)).append(java.util.Arrays.binarySearch(new long[] {1, 5, 9}, 6L)).append(java.util.Arrays.copyOf(new Object[] {"a", "b"}, 3, String[].class).length).append(java.util.Arrays.compare(new String[] {"a", "b"}, new String[] {"a", "c"}, java.util.Comparator.naturalOrder()))`],
  ["collections-more", `java.util.List<Integer> l = new java.util.ArrayList<>(java.util.List.of(1, 2, 3, 4, 5, 6, 7, 8)); java.util.Collections.shuffle(l, new java.util.Random(42)); o.append(l).append(java.util.Collections.binarySearch(java.util.List.of(1, 3, 5, 7), 5)).append(java.util.Collections.binarySearch(java.util.List.of(1, 3, 5, 7), 4))`],
  ["stringbuffer", `StringBuffer b = new StringBuffer(); b.append("x").append(1).append('c').append(2.5).insert(0, "<").reverse(); o.append(b).append(b.length()).append(b instanceof CharSequence).append(new StringBuffer("ab").appendCodePoint(0x41))`],
  ["runtime-version", `o.append(Runtime.version().feature() >= 17).append(System.mapLibraryName("foo").contains("foo"))`],
  ["cleaner", `java.lang.ref.Cleaner c = java.lang.ref.Cleaner.create(); java.lang.ref.Cleaner.Cleanable cl = c.register(new Object(), () -> o.append("cleaned")); cl.clean(); cl.clean()`],
  ["string-more", `o.append("abc".startsWith("bc", 1)).append("  x ".stripLeading()).append("a\\uD83D\\uDE00".codePointBefore(3))`],
  ["regex-more", `java.util.regex.Pattern p = java.util.regex.Pattern.compile(","); o.append(p.splitAsStream("a,b,c").count()).append(java.util.regex.Pattern.compile("a+").asMatchPredicate().test("aaa")).append(java.util.regex.Pattern.compile("a+").asMatchPredicate().test("aab")); java.util.regex.Matcher m = java.util.regex.Pattern.compile("o").matcher("foo boo"); StringBuffer sb = new StringBuffer(); while (m.find()) m.appendReplacement(sb, "0"); m.appendTail(sb); o.append(sb)`],
  ["bitset-more", `java.util.BitSet b = new java.util.BitSet(); b.set(3); b.set(4); o.append(b.previousClearBit(4)).append(b.previousSetBit(10))`],
  ["stats", `java.util.IntSummaryStatistics st = new java.util.IntSummaryStatistics(); st.accept(3); st.accept(7); o.append(st.getMin()).append(st.getMax()).append(st.getAverage()).append(st.getSum()).append(st.getCount())`],
  ["chm-more", `java.util.concurrent.ConcurrentHashMap<String, Integer> c = new java.util.concurrent.ConcurrentHashMap<>(java.util.Map.of("a", 1)); o.append(c.keys().nextElement()); c.forEachValue(1L, v -> o.append(v))`],
  ["flatmap-int", `o.append(java.util.stream.Stream.of("ab", "c").flatMapToInt(String::chars).sum())`],
  ["future-more", `o.append(java.util.concurrent.CompletableFuture.failedFuture(new RuntimeException("x")).isCompletedExceptionally()); java.util.concurrent.CompletableFuture<Integer> f = new java.util.concurrent.CompletableFuture<>(); f.obtrudeValue(5); o.append(f.join()).append(f.getNumberOfDependents())`],
  ["path-more", `java.nio.file.Path p = java.nio.file.Path.of("a", "b", "c", "d"); o.append(p.subpath(1, 3)).append(p.resolveSibling("x")).append(p.resolveSibling(java.nio.file.Path.of("y")))`],
  ["weakref-more", `Object x = new Object(); java.lang.ref.WeakReference<Object> w = new java.lang.ref.WeakReference<>(x); o.append(w.refersTo(x)).append(w.refersTo(null))`],
  ["locale-more", `o.append(java.util.Locale.forLanguageTag("en-US").getCountry()).append(java.util.Locale.forLanguageTag("de-DE").getLanguage()).append(java.util.Locale.ENGLISH.getDisplayLanguage(java.util.Locale.ENGLISH))`],
  ["buffers-more", `java.nio.ByteBuffer bb = java.nio.ByteBuffer.allocate(8); bb.putInt(0, 7); o.append(bb.duplicate().getInt(0)).append(bb.asIntBuffer().get(0)).append(bb.asReadOnlyBuffer().isReadOnly()).append(java.nio.IntBuffer.allocate(3).capacity()).append(java.nio.CharBuffer.allocate(2).capacity()).append(java.nio.IntBuffer.allocate(3).duplicate().capacity()).append(bb.asShortBuffer().get(1))`],
  ["class-more", `o.append(J.class.getDeclaredClasses().length >= 0).append(J.class.getModule() != null)`],
  ["batch4", `o.append(java.util.UUID.nameUUIDFromBytes("hello".getBytes())).append(java.util.stream.Stream.of("a", "bb").collect(java.util.stream.Collectors.summarizingLong(String::length)).getSum()).append(java.util.stream.Stream.of("a", "bbb").collect(java.util.stream.Collectors.summarizingInt(String::length)).getMax()); java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream(); try { o.append(new java.io.ByteArrayInputStream(new byte[] {1, 2, 3}).transferTo(bo)).append(bo.size()); } catch (java.io.IOException e) { o.append("io"); } Object lock = new Object(); synchronized (lock) { try { lock.wait(1); o.append("woke"); } catch (InterruptedException e) { o.append("int"); } }`],
  ["time-more", `o.append(java.time.LocalDate.ofEpochDay(19000)).append(java.time.LocalDate.of(2024, 1, 1).toEpochDay()).append(java.time.LocalTime.ofSecondOfDay(3661)).append(java.time.LocalTime.of(1, 2, 3).toSecondOfDay()).append(java.time.Period.ofMonths(2)).append(java.time.Period.ofWeeks(1)).append(java.time.Period.ofYears(3)).append(java.time.ZoneOffset.ofTotalSeconds(3600)).append(java.time.Instant.ofEpochSecond(100).minusSeconds(40).getEpochSecond()).append(java.time.LocalDate.of(2024, 2, 28).plusDays(2)).append(java.time.LocalDate.of(2024, 1, 31).lengthOfMonth()).append(java.time.LocalTime.of(10, 30)).append(java.time.ZoneOffset.UTC).append(java.time.LocalDateTime.ofInstant(java.time.Instant.ofEpochSecond(86400 * 365), java.time.ZoneOffset.UTC).getYear())`],
  ["zip", `try { byte[] g = java.util.Base64.getDecoder().decode("H4sIAAAAAAAAA8tIzcnJV8hAIsvzi3JSUERGxUfFR8UHp3hqXgoAqZ9OScMDAAA="); String t = new String(new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(g)).readAllBytes()); o.append(t.length()).append(t.substring(0, 11)); java.util.zip.ZipInputStream zi = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(java.util.Base64.getDecoder().decode("UEsDBBQAAAAIAAAAAADB9ltHEQAAABwCAAAHAAAAYS9iLnR4dKvKLFBISSxJVKgaZYwyUBkAUEsBAhQAFAAAAAgAAAAAAMH2W0cRAAAAHAIAAAcAAAAAAAAAAAAAAAAAAAAAAGEvYi50eHRQSwUGAAAAAAEAAQA1AAAANgAAAAAA"))); java.util.zip.ZipEntry e = zi.getNextEntry(); o.append(e.getName()).append(new String(zi.readAllBytes()).length()).append(zi.getNextEntry()); java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream(); java.util.zip.ZipOutputStream zo = new java.util.zip.ZipOutputStream(bo); zo.putNextEntry(new java.util.zip.ZipEntry("x.txt")); zo.write("abc".getBytes()); zo.closeEntry(); zo.putNextEntry(new java.util.zip.ZipEntry("y/")); zo.closeEntry(); zo.close(); java.util.zip.ZipInputStream z2 = new java.util.zip.ZipInputStream(new java.io.ByteArrayInputStream(bo.toByteArray())); java.util.zip.ZipEntry e2 = z2.getNextEntry(); o.append(e2.getName()).append(new String(z2.readAllBytes())); java.util.zip.ZipEntry e3 = z2.getNextEntry(); o.append(e3.getName()).append(e3.isDirectory()); java.io.ByteArrayOutputStream go = new java.io.ByteArrayOutputStream(); java.util.zip.GZIPOutputStream gzo = new java.util.zip.GZIPOutputStream(go); gzo.write("round trip".getBytes()); gzo.close(); o.append(new String(new java.util.zip.GZIPInputStream(new java.io.ByteArrayInputStream(go.toByteArray())).readAllBytes())); java.util.zip.CRC32 c = new java.util.zip.CRC32(); c.update("hello".getBytes()); o.append(c.getValue()); java.util.zip.Adler32 ad = new java.util.zip.Adler32(); ad.update("hello".getBytes()); o.append(ad.getValue()); } catch (java.io.IOException x) { o.append("io " + x); }`],
];
const SRC = `package mod;
public class J {
  interface Inv<T> { default void register(T c) { register("DEFAULT", c); } void register(String phase, T c); }
${LINES.map(([, code], i) => `  public static String m${i}() { StringBuilder o = new StringBuilder(); try { ${code}; } catch (Throwable e) { o.append("EX ").append(e.getClass().getSimpleName()); } return o.toString(); }`).join("\n")}
}`;

test("Java library gaps the fix map lists for many mods: same as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jdkgaps2-"));
  put(join(dir, "src/mod/J.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/J.java")], { stdio: "ignore" });
  put(join(dir, "r/R.java"), `public class R { public static void main(String[] a) { StringBuilder s = new StringBuilder(); ${LINES.map((_, i) => `s.append(mod.J.m${i}()).append('|');`).join(" ")} System.out.print(s); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "rout"), join(dir, "r/R.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "rout")}`, "R"], { encoding: "utf8" }).split("|").slice(0, LINES.length);
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = LINES.map((_, i) => {
    try {
      return String(vm.call("mod/J", `m${i}`, "()Ljava/lang/String;", undefined, []));
    } catch (e) {
      return `HOST ${(e as Error).message}`;
    }
  });
  const named = (xs: string[]) => xs.map((x, i) => `${LINES[i][0]}=${x}`);
  assert.deepEqual(named(got), named(jvm));
});
