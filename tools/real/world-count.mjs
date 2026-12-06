// Adds up the in-game test's shards: real mods running in a world (any shard), fully or with parts off.
//   node tools/real/world-count.mjs ingame.log ingame-1.log ...
import { readFileSync } from "node:fs";

const best = new Map(); // id -> "full" | "partial" | other status
const rank = { full: 3, partial: 2 };
for (const f of process.argv.slice(2)) {
  for (const line of readFileSync(f, "utf8").split("\n")) {
    const m = /^\s+in world: (\S+) (\S+) strikes=(\d+) calls=\d+(?: partsOff=(\d+))?/.exec(line);
    if (!m || m[1].startsWith("livemods")) continue;
    const st = m[2] === "active" ? (Number(m[3]) === 0 && !Number(m[4] ?? 0) ? "full" : "partial") : m[2];
    const prev = best.get(m[1]);
    if (!prev || (rank[st] ?? 0) > (rank[prev] ?? 0)) best.set(m[1], st);
  }
}
const by = (s) => [...best].filter(([, v]) => v === s).map(([k]) => k).sort();
const full = by("full"), partial = by("partial");
const other = [...best].filter(([, v]) => !rank[v]);
console.log(`TOTAL WORLD COUNT: ${full.length + partial.length} real mods running in a world (${full.length} fully, ${partial.length} with parts off or strikes); ${other.length} loaded but stopped; ${best.size} seen`);
console.log(`fully: ${full.join(", ")}`);
console.log(`parts off: ${partial.join(", ")}`);
console.log(`stopped: ${other.map(([k, v]) => `${k}(${v})`).join(", ")}`);
