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
];
const SRC = `package mod;
public class J {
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
