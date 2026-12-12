/**
 * Re-checks an old run's census (mod-refs.json "jdkMissing") against today's runtime: prints, one per
 * line, the keys still missing. fix-map.py uses it so library gaps fixed since the run don't count.
 *   node --experimental-transform-types tools/real/jdk-recheck.ts mod-refs.json
 */
import { readFileSync } from "node:fs";
import { jdkCovered } from "../jdk-covered.ts";

const refs = JSON.parse(readFileSync(process.argv[2], "utf8")) as { jdkMissing?: string[] }[];
const keys = new Set(refs.flatMap((r) => r.jdkMissing ?? []));
for (const k of [...keys].sort()) if (!jdkCovered(k)) console.log(k);
