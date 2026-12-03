package conf;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Comparator;
import java.util.Deque;
import java.util.HashMap;
import java.util.HashSet;
import java.util.Iterator;
import java.util.LinkedHashSet;
import java.util.LinkedList;
import java.util.List;
import java.util.ListIterator;
import java.util.Map;
import java.util.Objects;
import java.util.Optional;
import java.util.Set;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.UUID;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import java.util.stream.Collectors;
import java.util.stream.IntStream;
import java.util.stream.Stream;
import java.nio.charset.StandardCharsets;
import java.util.function.Predicate;
import java.util.function.BinaryOperator;
import java.util.function.Function;
import java.util.function.IntUnaryOperator;
import java.util.function.Supplier;

/**
 * Differential test: every static String tNN() is run on the real JVM (expected output) and in the
 * TypeScript interpreter; results must match exactly. Avoids things that are unspecified in Java
 * (HashMap order, identity hash codes).
 */
public class Conformance {
  static int clinitCount;
  static final StringBuilder ORDER = new StringBuilder();
  static { ORDER.append("C"); clinitCount++; }

  // ---- ints
  static String t01() { int a = Integer.MAX_VALUE; return (a + 1) + "," + (a * 2) + "," + (-7 / 2) + "," + (-7 % 2) + "," + (7 % -2) + "," + (Integer.MIN_VALUE / -1); }
  static String t02() { int x = -16; return (x << 3) + "," + (x >> 2) + "," + (x >>> 28) + "," + (1 << 33) + "," + (x >> 33) + "," + (~x) + "," + (x & 0xff) + "," + (x | 3) + "," + (x ^ 5); }
  static String t03() { int x = 300; return (byte) x + "," + (short) 70000 + "," + (int) (char) -1 + "," + (char) 65 + "," + (byte) -129; }
  static String t04() { try { int z = 0; return "" + (5 / z); } catch (ArithmeticException e) { return "AE:" + e.getMessage(); } }
  // ---- longs
  static String t05() { long a = Long.MAX_VALUE; return (a + 1) + "," + (a * 3) + "," + (-7L / 2) + "," + (-7L % 3) + "," + (1L << 63) + "," + (-1L >>> 60) + "," + (-1L >> 70) + "," + (Long.MIN_VALUE / -1); }
  static String t06() { long a = 0x123456789ABCDEFL; return (int) a + "," + (a ^ ~a) + "," + (a & 0xFFFF) + "," + Long.compare(3, 7) + "," + (a > 5 ? "gt" : "le") + "," + Long.hashCode(a); }
  // ---- floats and doubles
  static String t07() { double d = 0.1 + 0.2; float f = 0.1f + 0.2f; return d + "," + f + "," + (1.0 / 0) + "," + (-1.0 / 0) + "," + (0.0 / 0) + "," + (-0.0) + "," + 100.0 + "," + 1e7 + "," + 1.0E-4 + "," + 123456.789 + "," + 1e21 + "," + 0.001; }
  static String t08() { return 3.4028235E38f + "," + 1.4E-45f + "," + 1.1f + "," + 16777217f + "," + (float) 1e10 + "," + 0.33333334f + "," + (1f / 3) + "," + 100f; }
  static String t09() { return (int) 3.99 + "," + (int) -3.99 + "," + (int) Double.NaN + "," + (int) 1e20 + "," + (long) -1e30 + "," + (int) Float.POSITIVE_INFINITY + "," + (long) 3.7f + "," + Math.round(2.5) + "," + Math.round(-2.5) + "," + Math.round(0.49999999999999994) + "," + Math.round(2.5f); }
  static String t10() { double n = Double.NaN; return (n < 1) + "," + (n > 1) + "," + (n == n) + "," + (n != n) + "," + Double.compare(n, 1) + "," + Double.compare(0.0, -0.0) + "," + (0.0 == -0.0) + "," + Float.compare(-0.0f, 0.0f); }
  static String t11() { return Math.sqrt(2) + "," + Math.pow(2, 10) + "," + Math.abs(Integer.MIN_VALUE) + "," + Math.max(3L, 9L) + "," + Math.min(-0.0, 0.0) + "," + Math.floorMod(-7, 3) + "," + Math.floorDiv(-7, 3) + "," + (5.5 % 2) + "," + (-5.5f % 2); }
  // ---- strings
  static String t12() { String s = "Hello, World"; return s.length() + "," + s.charAt(4) + "," + s.indexOf("World") + "," + s.substring(7) + "," + s.substring(0, 5).toUpperCase() + "," + s.toLowerCase() + "," + s.contains("lo,") + "," + s.replace('l', 'L') + "," + s.hashCode() + "," + "".hashCode(); }
  static String t13() { return "  pad \t".trim() + "|" + "abc".compareTo("abd") + "|" + "b".compareTo("abc") + "|" + "ab".compareTo("abcd") + "|" + "x".repeat(3) + "|" + "a,b".concat("!") + "|" + "Hi".equals("Hi") + "|" + "Hi".equalsIgnoreCase("hI") + "|" + String.valueOf((Object) null) + "|" + "".isEmpty(); }
  static String t14() { char c = 'a'; c += 2; int i = c + 1; return "" + c + i + (char) i + 'x' + 1 + 2 + (1 + 2) + true + null + 1.5f + 2L; }
  static String t15() { StringBuilder sb = new StringBuilder("ab"); sb.append(1).append('c').append(2.5).append(true).append(3L).append(1.25f).append((Object) null); sb.insert(0, ">"); sb.reverse(); return sb.toString() + "/" + sb.length() + "/" + sb.charAt(1); }
  static String t16() { try { "abc".charAt(5); return "no"; } catch (StringIndexOutOfBoundsException e) { return "SIOOBE"; } }
  static String t17() { String r = ""; for (String s : new String[] {"apple", "banana", "cherry", "date", "zzz"}) { switch (s) { case "apple": r += 1; break; case "banana": case "cherry": r += 2; break; case "date": r += 3; break; default: r += 0; } } return r; }
  // ---- control flow
  static String t18() { int sum = 0; for (int i = 0; i < 100; i++) { if (i % 3 == 0) continue; if (i > 50) break; sum += i; } int w = 10; do { w -= 3; } while (w > 0); return sum + "," + w; }
  static String t19() { StringBuilder sb = new StringBuilder(); for (int k : new int[] {-5, 0, 1, 2, 3, 100, 1000, 7}) { switch (k) { case 0: sb.append("z"); break; case 1: case 2: sb.append("s"); break; case 3: sb.append("t"); case 100: sb.append("h"); break; case 1000: sb.append("k"); break; default: sb.append("d"); } } return sb.toString(); }
  static int fib(int n) { return n < 2 ? n : fib(n - 1) + fib(n - 2); }
  static String t20() { return fib(20) + "," + fact(15L); }
  static long fact(long n) { return n <= 1 ? 1 : n * fact(n - 1); }
  // ---- arrays
  static String t21() { int[] a = new int[5]; a[2] = 7; long[] l = {1, 2, 3}; double[] d = new double[2]; boolean[] z = new boolean[2]; z[1] = true; char[] cs = {'h', 'i'}; String[] ss = new String[2]; return a[2] + "," + a.length + "," + l[2] + "," + d[1] + "," + z[0] + z[1] + "," + new String(cs) + "," + ss[0] + "," + java.util.Arrays.toString(a); }
  static String t22() { int[][] g = new int[3][4]; g[1][2] = 5; int[][] j = new int[2][]; String[][] t = {{"a", "b"}, {"c"}}; return g[1][2] + "," + g.length + "," + g[0].length + "," + (j[1] == null) + "," + t[1][0] + t[0][1]; }
  static String t23() { int[] a = new int[2]; try { a[2] = 1; return "no"; } catch (ArrayIndexOutOfBoundsException e) { return "AIOOBE"; } finally { a[0] = 9; } }
  static String t24() { int[] src = {1, 2, 3, 4, 5}; int[] dst = new int[5]; System.arraycopy(src, 1, dst, 0, 3); int[] c = src.clone(); c[0] = 99; return java.util.Arrays.toString(dst) + src[0] + c[0]; }
  // ---- exceptions
  static String t25() { StringBuilder sb = new StringBuilder(); try { try { throw new IllegalStateException("inner"); } finally { sb.append("F1;"); } } catch (RuntimeException e) { sb.append("caught ").append(e.getMessage()).append(";"); } try { thrower(3); } catch (MyException e) { sb.append(e.getMessage()).append(e.code).append(";"); } return sb.toString(); }
  static void thrower(int n) throws MyException { if (n > 2) throw new MyException("my", n); }
  static String t26() { try { Object o = "str"; Integer i = (Integer) o; return "no" + i; } catch (ClassCastException e) { return "CCE"; } }
  static String t27() { try { String s = null; return "" + s.length(); } catch (NullPointerException e) { return "NPE"; } }
  static String t28() { try { Integer.parseInt("12x"); return "no"; } catch (NumberFormatException e) { return "NFE:" + Integer.parseInt("-42") + ":" + Integer.parseInt("ff", 16); } }
  static String t29() { int r = 0; for (int i = 0; i < 3; i++) { try { if (i == 1) throw new RuntimeException("x"); r += 10; } catch (RuntimeException e) { r += 100; } finally { r += 1; } } return "" + r; }
  static String t30() { try { throw new Error("boom"); } catch (Throwable t) { return t.toString() + "|" + new RuntimeException().getMessage() + "|" + new MyException("m", 1); } }
  // ---- objects, inheritance, interfaces
  static String t31() { Shape[] s = {new Circle(1), new Square(2), new Square(3)}; double total = 0; StringBuilder n = new StringBuilder(); for (Shape x : s) { total += x.area(); n.append(x.name()).append(x.describe()).append(';'); } return n.toString() + (int) total; }
  static String t32() { Shape c = new Circle(2); return (c instanceof Circle) + "," + (c instanceof Named) + "," + (c instanceof Square) + "," + ((Object) "s" instanceof Comparable) + "," + c + "," + Shape.count; }
  static String t33() { Counter k = new Counter(); k.inc().inc().inc(); Counter k2 = new Counter(5); return k.get() + "," + k2.get() + "," + k.equals(k2) + "," + new Counter(3).equals(new Counter(3)) + "," + new Counter(3).hashCode(); }
  static String t34() { return ORDER.toString() + Lazy.VALUE + ORDER + "," + clinitCount; }
  // ---- boxing, enums
  static String t35() { Integer a = 127, b = 127, c = 128, d = 128; Long e = 5L; Double f = 2.5; Boolean g = true; Character h = 'q'; int sum = a + c; return (a == b) + "," + (c == d) + "," + c.equals(d) + "," + sum + "," + (e + 1) + "," + (f * 2) + "," + !g + "," + h + "," + Integer.valueOf(7).hashCode() + "," + Double.valueOf(1.5).hashCode() + "," + Boolean.hashCode(true) + "," + Long.valueOf(-3).hashCode(); }
  static String t36() { StringBuilder sb = new StringBuilder(); for (Color c : Color.values()) sb.append(c).append(c.ordinal()).append(c.hex).append(';'); Color b = Color.valueOf("BLUE"); return sb + b.name() + b.compareTo(Color.RED) + (b == Color.BLUE) + Color.GREEN.fancy() + switchOn(Color.GREEN); }
  static String switchOn(Color c) { switch (c) { case RED: return "r"; case GREEN: return "g"; default: return "?"; } }
  static String t37() { try { Color.valueOf("PINK"); return "no"; } catch (IllegalArgumentException e) { return e.getMessage(); } }
  // ---- lambdas
  static String t38() { int base = 10; Function<Integer, Integer> add = x -> x + base; Supplier<String> sup = () -> "sup" + base; BinaryOperator<Integer> sum = Integer::sum; IntUnaryOperator sq = x -> x * x; Runnable r = Conformance::bump; r.run(); r.run(); return add.apply(5) + "," + sup.get() + "," + sum.apply(3, 4) + "," + sq.applyAsInt(9) + "," + bumps + "," + make(Counter::new).get(); }
  static int bumps;
  static void bump() { bumps++; }
  static <T> T make(Supplier<T> s) { return s.get(); }
  // ---- collections
  static String t39() { List<String> l = new ArrayList<>(); l.add("a"); l.add("b"); l.add(0, "z"); l.remove("b"); l.add("c"); StringBuilder sb = new StringBuilder(); for (String s : l) sb.append(s); List<Integer> nums = new ArrayList<>(); for (int i = 0; i < 5; i++) nums.add(i * i); int t = 0; for (int n : nums) t += n; return sb + "," + l.size() + "," + l.get(1) + "," + l.contains("c") + "," + l.indexOf("c") + "," + t + "," + l + "," + List.of(1, 2, 3); }
  static String t40() { Map<String, Integer> m = new HashMap<>(); m.put("a", 1); m.put("b", 2); m.put("a", 3); return m.get("a") + "," + m.get("zz") + "," + m.getOrDefault("q", 9) + "," + m.containsKey("b") + "," + m.size() + "," + m.computeIfAbsent("k", k -> k.length() + 40); }
  static String t41() { List<Integer> l = new ArrayList<>(); l.add(3); l.add(1); final int[] acc = {0}; l.forEach(x -> acc[0] += x); try { List.of(1).add(2); return "no"; } catch (UnsupportedOperationException e) { return acc[0] + ",UOE"; } }
  // ---- misc
  static String t43() { Point a = new Point(1, 2.5, "p"); Point b = new Point(1, 2.5, "p"); Point c = new Point(-7, Double.NaN, null); Pair<String> q = new Pair<>("k", 3L, true, 'z', 1.5f); return a + "|" + a.equals(b) + "|" + a.equals(c) + "|" + c.equals(new Point(-7, Double.NaN, null)) + "|" + a.hashCode() + "|" + c + "|" + c.hashCode() + "|" + a.x() + a.name() + "|" + q + "|" + q.hashCode() + "|" + a.equals("x"); }
  static String t42() { Object o = null; String s = "v=" + o; boolean b = (o == null) ? true : false; long big = 1L << 40; float f = big; double avg = (1 + 2 + 4) / 3.0; return s + "," + b + "," + f + "," + avg + "," + (5 & 3 | 8) + "," + ("ab" + 'c' == null) + "," + Integer.toHexString(-1) + "," + Character.isDigit('7') + Character.toUpperCase('q'); }

  // ---- streams and collectors
  static String t44() {
    List<Integer> xs = List.of(5, 3, 8, 1);
    return xs.stream().filter(x -> x > 2).map(x -> x * 10).sorted().collect(Collectors.toList())
        + "," + IntStream.range(0, 5).sum() + "," + IntStream.rangeClosed(1, 4).boxed().map(String::valueOf).collect(Collectors.joining("-", "[", "]"))
        + "," + Stream.of("a", "bb", "ccc").mapToInt(String::length).max().getAsInt() + "," + xs.stream().reduce(0, Integer::sum)
        + "," + Stream.of("x", "y").count() + "," + List.of(3, 1, 2).stream().sorted(Comparator.reverseOrder()).toList()
        + "," + Stream.of("a", "b", "c").anyMatch("b"::equals) + "," + Stream.of(1, 2, 3).allMatch(x -> x > 0) + "," + Stream.empty().findFirst().isPresent()
        + "," + IntStream.of(4, 6).average().getAsDouble() + "," + Stream.of("q", "w").map(String::toUpperCase).toList()
        + "," + Stream.of(List.of(1, 2), List.of(3)).flatMap(List::stream).map(String::valueOf).collect(Collectors.joining())
        + "," + Stream.of(4, 4, 2, 4).distinct().toList() + "," + Stream.of(1, 2, 3, 4, 5).skip(1).limit(3).toList()
        + "," + Arrays.stream(new String[] {"z", "y"}).sorted().findFirst().get() + "," + Stream.of(3, 9, 2).max(Comparator.naturalOrder()).get();
  }
  static String t45() {
    List<String> words = List.of("apple", "avocado", "banana", "blueberry", "cherry");
    Map<Character, List<String>> byFirst = words.stream().collect(Collectors.groupingBy(w -> w.charAt(0)));
    Map<Character, Long> counts = words.stream().collect(Collectors.groupingBy(w -> w.charAt(0), Collectors.counting()));
    Map<String, Integer> lens = words.stream().collect(Collectors.toMap(w -> w, String::length));
    Map<Boolean, List<String>> parts = words.stream().collect(Collectors.partitioningBy(w -> w.length() > 6));
    Set<Integer> set = Stream.of(3, 1, 3).collect(Collectors.toSet());
    return byFirst.get('a') + "|" + byFirst.get('b') + "|" + counts.get('c') + "|" + lens.get("banana") + "|" + parts.get(true) + "|" + parts.get(false)
        + "|" + set.size() + "|" + set.contains(1) + "|" + words.stream().collect(Collectors.toCollection(ArrayList::new)).size()
        + "|" + Stream.of("a", "b").collect(Collectors.toMap(k -> 1, v -> v, (x, y) -> x + y)).get(1);
  }
  // ---- sets
  static String t46() {
    Set<String> s = new LinkedHashSet<>();
    s.add("b"); s.add("a"); s.add("b"); s.add("c"); s.remove("a");
    TreeSet<Integer> t = new TreeSet<>(List.of(5, 1, 3));
    TreeSet<String> r = new TreeSet<>(Comparator.reverseOrder());
    r.addAll(List.of("x", "z", "y"));
    Set<Integer> h = new HashSet<>(List.of(1, 2, 3));
    h.retainAll(Set.of(2, 3, 4));
    return s + "," + s.contains("c") + "," + s.size() + "," + t + "," + t.first() + "," + t.last() + "," + r + "," + new TreeSet<>(h)
        + "," + Set.of(1, 2).contains(2) + "," + h.equals(Set.of(3, 2)) + "," + new HashSet<>(List.of("q")).equals(Set.of("q")) + "," + t.pollFirst() + t;
  }
  // ---- deques
  static String t47() {
    Deque<Integer> d = new ArrayDeque<>();
    d.push(1); d.push(2); d.offer(3); d.addFirst(0);
    String a = d.peek() + "," + d.pop() + "," + d.poll() + "," + d.peekLast() + "," + d.size();
    LinkedList<String> l = new LinkedList<>();
    l.add("m"); l.addFirst("f"); l.addLast("z");
    StringBuilder rev = new StringBuilder();
    for (Iterator<String> it = l.descendingIterator(); it.hasNext();) rev.append(it.next());
    return a + "|" + l.getFirst() + l.getLast() + "|" + l.removeLast() + l + "|" + rev + "|" + new ArrayDeque<>().poll();
  }
  // ---- Collections, Arrays, Objects
  static String t48() {
    List<Integer> xs = new ArrayList<>(List.of(4, 1, 3));
    Collections.sort(xs);
    String a = xs + "," + Collections.max(xs) + "," + Collections.min(xs, Comparator.reverseOrder()) + "," + Collections.frequency(List.of(1, 2, 1), 1)
        + "," + Collections.nCopies(3, "x") + "," + Collections.emptyList().size();
    Collections.reverse(xs);
    String uoe;
    try { Collections.unmodifiableList(xs).add(9); uoe = "no"; } catch (UnsupportedOperationException e) { uoe = "UOE"; }
    Integer[] arr = {3, 1, 2};
    Arrays.sort(arr, Comparator.reverseOrder());
    int[] ints = {9, 2, 7};
    Arrays.sort(ints);
    int[] filled = new int[3];
    Arrays.fill(filled, 5);
    return a + "," + xs + "," + uoe + "," + Arrays.toString(arr) + "," + Arrays.toString(ints) + "," + Arrays.toString(Arrays.copyOf(ints, 5))
        + "," + Arrays.toString(filled) + "," + Objects.hash(1, "a", null) + "," + Objects.toString(null, "d") + "," + Arrays.hashCode(ints)
        + "," + Arrays.equals(ints, new int[] {2, 7, 9}) + "," + Objects.isNull(null) + "," + Arrays.asList(arr).indexOf(1);
  }
  // ---- Character, numbers
  static String t49() {
    return Character.isDigit('5') + "," + Character.isLetter('5') + "," + Character.toUpperCase('q') + "," + Character.digit('f', 16) + "," + Character.forDigit(11, 16)
        + "," + Character.toChars(0x1F600).length + "," + Character.isWhitespace(' ') + "," + Character.isWhitespace('\u00a0') + "," + Character.isUpperCase('Q')
        + "," + Long.parseLong("ff", 16) + "," + Long.toHexString(-1L) + "," + Integer.toString(255, 2) + "," + Double.valueOf("1.5e3") + "," + Float.parseFloat("2.5")
        + "," + Boolean.parseBoolean("TRUE") + "," + Integer.numberOfLeadingZeros(1) + "," + Integer.reverse(1) + "," + Integer.highestOneBit(100)
        + "," + Character.isLetterOrDigit('_') + "," + Character.getNumericValue('7') + "," + Integer.parseUnsignedInt("ffffffff", 16);
  }
  // ---- String.format and friends
  static String t50() {
    return String.format("%5d|%-5s|%05.2f|%x|%X|%,d|%.3s|%c|%b|%%|%08.3f|%+d|%e|%s|%2$s", 42, "ab", 3.14159, 255, 255, 1234567, "abcdef", 'z', true, -3.5, 7, 12345.678, null)
        + "/" + "%d items".formatted(3) + "/" + String.format("%10.1f|%-6b|%o", 2.25, false, 8) + "/" + "h\u00e9llo".getBytes(StandardCharsets.UTF_8).length
        + "/" + new String("h\u00e9llo".getBytes(StandardCharsets.UTF_8), StandardCharsets.UTF_8).equals("h\u00e9llo") + "/" + "abc".chars().sum() + "/" + "a\nb\n".lines().count();
  }
  // ---- regex
  static String t51() {
    Matcher m = Pattern.compile("(\\w+)=(\\d+)").matcher("a=1, bb=22, c=x");
    StringBuilder sb = new StringBuilder();
    while (m.find()) sb.append(m.group(1)).append(':').append(m.group(2)).append('@').append(m.start()).append(';');
    Matcher named = Pattern.compile("(?<key>[a-z]+)-(?<num>\\d+)").matcher("ab-12");
    return sb + "|" + Pattern.matches("\\d+", "123") + "|" + Pattern.compile("x").matcher("axb").matches() + "|" + Arrays.toString(Pattern.compile("[,;]").split("a,b;c"))
        + "|" + Pattern.compile("(\\d)").matcher("a1b2").replaceAll("<$1>") + "|" + (named.matches() ? named.group("key") + named.group("num") : "none")
        + "|" + Pattern.compile("HI", Pattern.CASE_INSENSITIVE).matcher("say hi").find() + "|" + m.reset().find() + m.group();
  }
  // ---- UUID, Optional, comparators, functional defaults
  static String t52() {
    UUID u = UUID.fromString("123e4567-e89b-12d3-a456-426614174000");
    List<String> ws = new ArrayList<>(List.of("ccc", "a", "bb", "aa"));
    ws.sort(Comparator.comparing(String::length).thenComparing(Comparator.naturalOrder()));
    List<String> ws2 = new ArrayList<>(ws);
    ws2.sort(new ByLengthDesc());
    Predicate<String> empty = String::isEmpty;
    Comparator<Integer> cmp = (a, b) -> a - b;
    List<Integer> ns = new ArrayList<>(List.of(1, 3, 2));
    ns.sort(cmp.reversed());
    return u + "," + u.getMostSignificantBits() + "," + u.equals(UUID.fromString(u.toString())) + "," + ws + "," + ws2 + "," + empty.negate().test("x") + "," + ns
        + "," + Optional.of(5).map(x -> x * 2).filter(x -> x > 5).orElse(0) + "," + Optional.empty().or(() -> Optional.of("alt")).get()
        + "," + Collections.max(List.of("aa", "b"), Comparator.comparingInt(String::length)) + "," + Function.<Integer>identity().apply(7);
  }
  // ---- iterators and maps
  static String t54() { return Maps.run(); }
  static String t57() throws Exception {
    java.util.concurrent.ExecutorService ex = java.util.concurrent.Executors.newSingleThreadExecutor();
    java.util.concurrent.Future<Integer> f = ex.submit(() -> 6 * 7);
    java.util.concurrent.atomic.AtomicInteger n = new java.util.concurrent.atomic.AtomicInteger();
    ex.execute(n::incrementAndGet);
    ex.shutdown();
    String cf = java.util.concurrent.CompletableFuture.supplyAsync(() -> "a").thenApply(s -> s + "b").thenApply(String::toUpperCase).join();
    java.util.concurrent.ConcurrentHashMap<String, Integer> m = new java.util.concurrent.ConcurrentHashMap<>();
    m.merge("k", 2, Integer::sum);
    java.util.concurrent.atomic.AtomicReference<String> ref = new java.util.concurrent.atomic.AtomicReference<>("x");
    java.util.concurrent.atomic.AtomicLong l = new java.util.concurrent.atomic.AtomicLong(5);
    return f.get() + "," + n.get() + "," + ex.isShutdown() + "," + cf + "," + m.get("k") + "," + ref.compareAndSet("x", "y") + ref.get() + "," + l.addAndGet(10) + "," + n.getAndIncrement() + n.get()
        + "," + java.util.concurrent.CompletableFuture.supplyAsync(() -> { if (true) throw new IllegalStateException("bad"); return 1; }).exceptionally(e -> -1).join();
  }
  static String t58() { return Void.TYPE.getName() + "," + Integer.TYPE.getName() + "," + Integer.TYPE.isPrimitive() + "," + (Void.TYPE == void.class) + "," + Boolean.TYPE; }
  static String t56() {
    java.math.BigInteger a = new java.math.BigInteger("123456789012345678901234567890"), b = java.math.BigInteger.valueOf(-97);
    StringBuilder sb = new StringBuilder("x").appendCodePoint(0x1F600).appendCodePoint(65);
    return a.add(b) + "," + a.multiply(b) + "," + a.divide(b) + "," + a.mod(java.math.BigInteger.valueOf(97)) + "," + a.remainder(b) + "," + b.pow(3) + "," + a.compareTo(b) + "," + new java.math.BigInteger("ff", 16).intValue()
        + "," + a.negate().abs().equals(a) + "," + a.bitLength() + "," + b.signum() + "," + a.longValue() + "," + sb.length() + "," + Float.valueOf(1.5f).compareTo(2.5f) + "," + Integer.valueOf("-7f", 16) + "," + Long.valueOf("777", 8)
        + "," + new String(new int[] {104, 0x1F600, 105}, 0, 3).length() + "," + "abc".contentEquals(new StringBuilder("abc")) + "," + "a-b-c".indexOf('-', 2) + "," + Float.isFinite(1f / 0) + "," + Integer.compareUnsigned(-1, 1);
  }
  static String t55() {
    return Arrays.toString(Color.class.getEnumConstants()) + "," + Color.class.isEnum() + "," + List.class.isInterface() + "," + CharSequence.class.isInstance("x")
        + "," + Object.class.isAssignableFrom(String.class) + "," + Number.class.isAssignableFrom(Integer.class) + "," + String[].class.isArray()
        + "," + String[].class.getComponentType().getName() + "," + Map.Entry.class.getCanonicalName() + "," + Color.class.getSuperclass().getName()
        + "," + Point.class.isRecord() + "," + Color.class.cast(Color.RED) + "," + Color.class.isInstance(Color.GREEN) + "," + Runnable.class.isAssignableFrom(Color.class);
  }
  static String t53() {
    List<Integer> xs = new ArrayList<>(List.of(1, 2, 3, 4, 5, 6));
    for (Iterator<Integer> it = xs.iterator(); it.hasNext();) if (it.next() % 2 == 0) it.remove();
    xs.removeIf(x -> x == 5);
    ListIterator<Integer> li = xs.listIterator();
    while (li.hasNext()) { int v = li.next(); if (v == 3) { li.set(30); li.add(31); } }
    String back = "";
    while (li.hasPrevious()) back += li.previous() + ".";
    Map<String, Integer> m = new HashMap<>();
    m.merge("a", 1, Integer::sum); m.merge("a", 5, Integer::sum);
    m.compute("b", (k, v) -> v == null ? 10 : v + 1); m.compute("b", (k, v) -> v == null ? 10 : v + 1);
    m.computeIfPresent("a", (k, v) -> v * 100);
    m.putIfAbsent("c", 7);
    return xs + "|" + back + "|" + m.get("a") + "," + m.get("b") + "," + m.getOrDefault("z", -1) + "," + m.containsValue(7) + "," + new ArrayList<>(xs.subList(1, 3)) + "," + List.copyOf(xs).size();
  }
}

/** TreeMap order and write-through entries. */
class Maps {
  static String run() {
    Map<String, Integer> t = new TreeMap<>();
    t.put("pear", 3); t.put("apple", 1); t.put("fig", 2);
    for (Map.Entry<String, Integer> e : t.entrySet()) e.setValue(e.getValue() * 10);
    Map<Integer, String> r = new TreeMap<>(Comparator.reverseOrder());
    r.put(1, "a"); r.put(3, "c"); r.put(2, "b");
    StringBuilder ks = new StringBuilder();
    for (String k : t.keySet()) ks.append(k).append(' ');
    Map<String, Integer> h = new HashMap<>(Map.of("k", 1));
    for (Map.Entry<String, Integer> e : h.entrySet()) e.setValue(9);
    return t + "|" + r + "|" + ks + "|" + r.values() + "|" + h.get("k");
  }
}

/** A mod-style Comparator class (not a lambda): the class library must call its compare(). */
class ByLengthDesc implements Comparator<String> {
  @Override public int compare(String a, String b) { return b.length() - a.length(); }
}

interface Named { String name(); default String describe() { return "<" + name() + ">"; } }

abstract class Shape implements Named {
  static int count;
  Shape() { count++; }
  abstract double area();
  @Override public String toString() { return "Shape(" + name() + ")"; }
}

class Circle extends Shape {
  final double r;
  Circle(double r) { this.r = r; }
  double area() { return 3 * r * r; }
  public String name() { return "circle"; }
}

class Square extends Shape {
  final double s;
  Square(double s) { super(); this.s = s; }
  double area() { return s * s; }
  public String name() { return "sq"; }
  @Override public String describe() { return "[" + s + "]"; }
}

class Counter {
  private int n;
  Counter() { this(0); }
  Counter(int n) { this.n = n; }
  Counter inc() { n++; return this; }
  int get() { return n; }
  @Override public boolean equals(Object o) { return o instanceof Counter c && c.n == n; }
  @Override public int hashCode() { return 31 * n + 7; }
}

class MyException extends Exception {
  final int code;
  MyException(String msg, int code) { super(msg); this.code = code; }
}

class Lazy {
  static final String VALUE;
  static { Conformance.ORDER.append("L"); VALUE = "lazy"; }
}

record Point(int x, double y, String name) {}

record Pair<T>(T key, long n, boolean flag, char c, float f) {}

enum Color {
  RED("f00"), GREEN("0f0") { @Override String fancy() { return "!green!"; } }, BLUE("00f");
  final String hex;
  Color(String hex) { this.hex = hex; }
  String fancy() { return "plain"; }
}
