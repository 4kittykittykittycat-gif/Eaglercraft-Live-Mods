// Preloaded into the toolchain's node processes (NODE_OPTIONS=--require) when LM_LINK_XMX is set:
// raises the client link's Java heap and the memory cap its run-memory-capped.js wrapper enforces
// (run 47633581462: "--limit-mib 13312", and the link's own -Xmx beats JAVA_TOOL_OPTIONS). The swap
// added by the workflow backs the bigger heap.
const path = require("path");
if (process.argv[1] && path.basename(process.argv[1]) === "run-memory-capped.js") {
  const a = process.argv;
  const xmx = process.env.LM_LINK_XMX;
  const cap = process.env.LM_LINK_CAP_MIB;
  const changed = [];
  for (let i = 2; i < a.length; i++) {
    if (cap && a[i] === "--limit-mib" && a[i + 1]) {
      changed.push(`--limit-mib ${a[i + 1]} -> ${cap}`);
      a[i + 1] = cap;
    } else if (cap && a[i].startsWith("--limit-mib=")) {
      changed.push(`${a[i]} -> ${cap}`);
      a[i] = `--limit-mib=${cap}`;
    } else if (xmx && /^-Xmx\d+[kKmMgG]?$/.test(a[i])) {
      changed.push(`${a[i]} -> -Xmx${xmx}`);
      a[i] = `-Xmx${xmx}`;
    }
  }
  console.error(`[livemods] link override: ${changed.join(", ") || "nothing matched"}`);
}
