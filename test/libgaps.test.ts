import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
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
// The game's libraries, to compile the mod code against (any local copy; the test skips without them).
const lib = (cands: string[]) => cands.find((p) => existsSync(p)) ?? null;
const GUAVA = lib(["/opt/gradle-8.14.3/lib/guava-33.4.6-jre.jar", "/opt/apache-maven-3.9.11/lib/guava-33.4.8-jre.jar"]);
const FAILURE = lib(["/opt/gradle-8.14.3/lib/failureaccess-1.0.3.jar", "/opt/apache-maven-3.9.11/lib/failureaccess-1.0.3.jar"]);
const LANG3 = lib(["/usr/share/java/commons-lang3.jar", "/opt/gradle-8.14.3/lib/commons-lang3-3.14.0.jar"]);

// Library calls real mods made that the runtime lacked (run 48689518846 blockers).
const SRC = `package mod;
import java.util.*;
import java.util.function.*;
import java.util.stream.*;
import com.google.common.base.Predicates;
import com.google.common.collect.*;
import org.apache.commons.lang3.*;
import org.apache.commons.lang3.stream.IntStreams;
import com.google.common.cache.*;
public class G {
  static class Anon {}
  public static String run() {
    StringBuilder o = new StringBuilder();
    Set<Object> ids = Sets.newIdentityHashSet();
    Object a = new Object();
    ids.add(a); ids.add(a); ids.add(new Object());
    o.append(ids.size()).append(' ');
    o.append(Stream.of(3, 1, 2).collect(ImmutableList.toImmutableList())).append(' ');
    o.append(Stream.of(1, 1, 2).collect(ImmutableSet.toImmutableSet()).size()).append('|');
    o.append(Predicates.alwaysTrue().apply("x")).append(Predicates.alwaysFalse().apply("x")).append(Predicates.notNull().apply(null)).append('|');
    o.append(BooleanUtils.isFalse(Boolean.FALSE)).append(BooleanUtils.isFalse(null)).append(BooleanUtils.isTrue(Boolean.TRUE)).append(BooleanUtils.isNotTrue(null)).append(BooleanUtils.toBoolean((Boolean) null)).append('|');
    o.append(IntStreams.rangeClosed(3).sum()).append(' ').append(IntStreams.range(3).count()).append('|');
    o.append(Validate.notEmpty(List.of(1), "need %s", "x").size()).append(' ');
    try { Validate.notEmpty(new ArrayList<>(), "empty %s", "list"); } catch (IllegalArgumentException e) { o.append(e.getMessage()); }
    o.append(' ');
    try { Validate.notEmpty((Map<?, ?>) null, "null %s", "map"); } catch (NullPointerException e) { o.append(e.getMessage()); }
    o.append('|');
    Map<String, Integer> m = Map.ofEntries(Map.entry("a", 1), Map.entry("b", 2));
    o.append(m.get("a")).append(m.get("b")).append(m.size()).append('|');
    StringBuilder seen = new StringBuilder();
    BiConsumer<String, Integer> first = (k, v) -> seen.append(k).append(v);
    BiConsumer<String, Integer> both = first.andThen((k, v) -> seen.append('+').append(k));
    both.accept("q", 7);
    Consumer<String> c1 = s -> seen.append('[').append(s);
    c1.andThen(s -> seen.append(s).append(']')).accept("z");
    o.append(seen).append('|');
    Runnable r = new Runnable() { public void run() {} };
    Cache<String, Integer> cache = CacheBuilder.newBuilder().maximumSize(10).expireAfterAccess(java.time.Duration.ofMinutes(1)).build();
    cache.put("a", 1);
    try { o.append(cache.getIfPresent("a")).append(cache.getIfPresent("b")).append(cache.get("c", () -> 5)).append(cache.size()).append(' '); } catch (Exception e) { o.append("ex"); }
    LoadingCache<String, Integer> lc = CacheBuilder.newBuilder().build(new CacheLoader<String, Integer>() { public Integer load(String k) { return k.length(); } });
    o.append(lc.getUnchecked("abcd")).append(lc.asMap().containsKey("abcd"));
    cache.invalidateAll();
    o.append(cache.size()).append('|');
    java.nio.file.FileSystem fs = java.nio.file.FileSystems.getDefault();
    o.append(fs.getPath("config", "jei", "x.json")).append(fs.getSeparator()).append('|');
    o.append(r.getClass().isAnonymousClass()).append(Anon.class.isAnonymousClass()).append(Anon.class.isMemberClass()).append(String.class.isAnonymousClass());
    return o.toString();
  }
}`;

test("library gaps (Guava, commons-lang3, Map.ofEntries, Consumer.andThen, Class nesting): same as the JVM", { skip: (!java && "no java on PATH") || ((!GUAVA || !LANG3 || !FAILURE) && "no local Guava / commons-lang3") }, () => {
  const dir = mkdtempSync(join(tmpdir(), "libgaps-"));
  const cp = `${GUAVA}:${FAILURE}:${LANG3}`;
  put(join(dir, "src/mod/G.java"), SRC);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", cp, "-d", join(dir, "out"), join(dir, "src/mod/G.java")], { stdio: "ignore" });
  put(join(dir, "r/R.java"), `public class R { public static void main(String[] a) { System.out.print(mod.G.run()); } }`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "out"), "-d", join(dir, "rout"), join(dir, "r/R.java")], { stdio: "ignore" });
  const jvm = execFileSync("java", ["-cp", `${join(dir, "out")}:${join(dir, "rout")}:${cp}`, "R"], { encoding: "utf8" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  const got = vm.call("mod/G", "run", "()Ljava/lang/String;", undefined, []);
  assert.deepEqual(String(got).split("|"), jvm.split("|"));
});

test("StringRepresentable.fromEnum for a mod enum: a codec made from game parts (by serialized name), not the game's cast", { skip: !java && "no java on PATH" }, async () => {
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const dir = mkdtempSync(join(tmpdir(), "enumcodec-"));
  put(
    join(dir, "src/mod/Color.java"),
    `package mod;
import net.minecraft.util.StringRepresentable;
public enum Color implements StringRepresentable {
  RED("red"), BLUE("blue");
  public static final StringRepresentable.EnumCodec<Color> CODEC = StringRepresentable.fromEnum(Color::values);
  private final String n;
  Color(String n) { this.n = n; }
  public String getSerializedName() { return n; }
  public static Object codec() { return CODEC; }
}`,
  );
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubs"), ...files(join(root, "test/fixtures/java/stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubs"), "-d", join(dir, "out"), join(dir, "src/mod/Color.java")], { stdio: "ignore" });
  type Fn = { f(a: unknown[]): unknown };
  const made: { enc?: Fn; dec?: Fn } = {};
  const codec = { codec: true };
  const vm = new Interp({
    invoke(owner: string, name: string, _desc: string, _self: unknown, args: unknown[]) {
      if (owner === "com/mojang/serialization/Codec" && name === "stringResolver") {
        made.enc = args[0] as Fn;
        made.dec = args[1] as Fn;
        return codec;
      }
      throw new HostError("UNSUPPORTED", `no ${owner}.${name}`);
    },
    getField: no,
    setField: no,
  });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/Color", "codec", "()Ljava/lang/Object;", undefined, []), codec, "the game's Codec, made by stringResolver");
  assert.ok(made.enc && made.dec, "built from the mod's values");
  const blue = made.dec!.f(["blue"]);
  assert.equal(made.enc!.f([blue]), "blue");
  assert.equal(made.dec!.f(["green"]), null);
});
