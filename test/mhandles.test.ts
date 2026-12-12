import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError, JClassRef } from "../src/runtime/values.ts";
import { scanBytes, CAPS_LIVE } from "../src/scan.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

// What config libraries (Puzzles Lib, Cardinal Components, REI's plugin loader) do with java.lang.invoke.
const HIDDEN = `package mod;
public class Hid implements java.util.function.Supplier<String> {
  public String get() { return "hidden says hi"; }
}`;
const src = (bytes: number[]) => `package mod;
import java.lang.invoke.*;
import java.util.*;
import java.util.function.Supplier;
public class M {
  public int n = 3;
  public static String tag = "t";
  private final String name;
  public M() { this("anon"); }
  public M(String name) { this.name = name; }
  public static int twice(int x) { return 2 * x; }
  public String greet(String who, int times) { return name + ":" + who.repeat(times); }
  static final byte[] HID = new byte[] { ${bytes.join(",")} };
  @SuppressWarnings("unchecked")
  public static String run() throws Throwable {
    StringBuilder o = new StringBuilder();
    MethodHandles.Lookup l = MethodHandles.lookup();
    MethodHandle tw = l.findStatic(M.class, "twice", MethodType.methodType(int.class, int.class));
    int a = (int) tw.invokeExact(21);
    Object b = tw.invoke(Integer.valueOf(5));
    o.append(a).append(' ').append(b).append(' ').append(tw.invokeWithArguments(7)).append('|');
    MethodHandle ctor = MethodHandles.publicLookup().findConstructor(M.class, MethodType.methodType(void.class, String.class));
    M m = (M) ctor.invoke("bob");
    MethodHandle gr = l.findVirtual(M.class, "greet", MethodType.methodType(String.class, String.class, int.class));
    o.append((String) gr.invokeExact(m, "x", 3)).append(' ');
    MethodHandle bound = gr.bindTo(new M());
    o.append(bound.invoke("y", 2)).append(' ').append(bound.type().parameterCount()).append('|');
    MethodHandle get = l.findGetter(M.class, "n", int.class), set = l.findSetter(M.class, "n", int.class);
    set.invoke(m, 9);
    o.append((int) get.invokeExact(m)).append(' ').append(l.findStaticGetter(M.class, "tag", String.class).invoke()).append('|');
    MethodType t = MethodType.methodType(String.class, int.class, List.class);
    o.append(t.parameterCount()).append(t.returnType().getSimpleName()).append(t.parameterType(0)).append(' ').append(t.toMethodDescriptorString()).append(' ');
    o.append(t.changeReturnType(void.class).toMethodDescriptorString()).append('|');
    MethodHandle sz = l.findVirtual(List.class, "size", MethodType.methodType(int.class));
    o.append((int) sz.invoke(List.of(1, 2, 3))).append('|');
    MethodHandles.Lookup h = l.defineHiddenClass(HID, true);
    Supplier<String> s = (Supplier<String>) h.findConstructor(h.lookupClass(), MethodType.methodType(void.class)).invoke();
    o.append(s.get());
    return o.toString();
  }
}`;

test("java.lang.invoke: lookups, invoke/invokeExact, bindTo, field handles, MethodType, defineHiddenClass: same as the JVM", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "mh-"));
  put(join(dir, "hs/mod/Hid.java"), HIDDEN);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "hout"), join(dir, "hs/mod/Hid.java")], { stdio: "ignore" });
  const hid = [...readFileSync(join(dir, "hout/mod/Hid.class"))].map((b) => (b > 127 ? b - 256 : b));
  put(join(dir, "src/mod/M.java"), src(hid));
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/M.java")], { stdio: "ignore" });
  put(join(dir, "r/R.java"), `public class R { public static void main(String[] a) throws Throwable { System.out.print(mod.M.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "rout"), join(dir, "r/R.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "rout")}`, "R"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("mod/M", "run", "()Ljava/lang/String;", undefined, []);
  assert.deepEqual(String(got).split("|"), jvm.split("|"));
});

test("java.lang.invoke: a handle to a blocked member still fails when called (same checks as a direct call)", () => {
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  const l = vm.invokeStatic("java/lang/invoke/MethodHandles", "publicLookup", "()Ljava/lang/invoke/MethodHandles$Lookup;", []);
  const mt = vm.invokeStatic("java/lang/invoke/MethodType", "methodType", "(Ljava/lang/Class;Ljava/lang/Class;)Ljava/lang/invoke/MethodType;", [new JClassRef("void"), new JClassRef("int")]);
  const h = vm.callVirtual(l, "findStatic", "(Ljava/lang/Class;Ljava/lang/String;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/MethodHandle;", [new JClassRef("java/lang/System"), "exit", mt]);
  assert.ok(h, "the handle itself is only a name");
  assert.throws(() => vm.callVirtual(h, "invokeExact", "(I)V", [0]), (e: unknown) => e instanceof HostError && e.code === "SECURITY");
});

test("scan: Lookup.defineHiddenClass no longer rejects a mod; ClassLoader.defineClass still does", async () => {
  // Uses the rule table directly: the scan of a jar is covered by the scanner's own tests.
  const { API_RULES } = await import("../src/scan.ts");
  const hit = (o: string, n: string) => API_RULES.filter((r) => r.member?.(o, n)).map((r) => `${r.rule}:${r.severity}`);
  assert.deepEqual(hit("java/lang/invoke/MethodHandles$Lookup", "defineHiddenClass"), ["CLASS_DEFINITION_LIVE:info"]);
  assert.deepEqual(hit("java/lang/ClassLoader", "defineClass"), ["CLASS_DEFINITION:unsupported"]);
  void scanBytes;
  void CAPS_LIVE;
});
