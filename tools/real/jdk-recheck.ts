/**
 * Re-checks an old run's census (mod-refs.json "jdkMissing") against today's runtime: prints, one per
 * line, the keys still missing. fix-map.py uses it so library gaps fixed since the run don't count.
 *   node --experimental-transform-types tools/real/jdk-recheck.ts mod-refs.json
 */
import { readFileSync } from "node:fs";
import { jdkCovered } from "../jdk-covered.ts";

// --covered keys.txt: of these keys ("owner/Class.name(desc)"), print the ones the runtime answers now.
if (process.argv[2] === "--covered") {
  const raw = readFileSync(process.argv[3], "utf8").split("\n").filter(Boolean);
  for (const k of raw) {
    // the fix map hands dotted owners: "java/util/Foo/bar(...)" -> "java/util/Foo.bar(...)"
    const i = k.lastIndexOf("/", k.indexOf("(") < 0 ? k.length : k.indexOf("("));
    const key = k.includes(".") && !k.slice(0, k.indexOf("(")).includes(".") ? k : `${k.slice(0, i)}.${k.slice(i + 1)}`;
    if (jdkCovered(key)) console.log(key);
  }
  process.exit(0);
}
const refs = JSON.parse(readFileSync(process.argv[2], "utf8")) as { jdkMissing?: string[] }[];
const keys = new Set(refs.flatMap((r) => r.jdkMissing ?? []));
for (const k of [...keys].sort()) if (!jdkCovered(k)) console.log(k);
