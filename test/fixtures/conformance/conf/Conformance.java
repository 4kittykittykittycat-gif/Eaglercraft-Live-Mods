package conf;

import java.util.ArrayList;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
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
