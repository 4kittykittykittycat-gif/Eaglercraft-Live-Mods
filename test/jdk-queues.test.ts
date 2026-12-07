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
