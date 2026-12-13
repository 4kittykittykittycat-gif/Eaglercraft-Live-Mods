// tools/real/link-override.cjs: LM_LINK_XMX / LM_LINK_CAP_MIB reach the client link's java and memory cap.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const override = new URL("../tools/real/link-override.cjs", import.meta.url).pathname;

function run(name: string, env: Record<string, string>, args: string[]) {
  const dir = mkdtempSync(join(tmpdir(), "lo-"));
  const script = join(dir, name);
  writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
  const out = execFileSync(process.execPath, ["--require", override, script, ...args], { env: { PATH: process.env.PATH ?? "", ...env }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return JSON.parse(out.trim()) as string[];
}

test("link override raises the heap and the cap of run-memory-capped.js", () => {
  const a = run("run-memory-capped.js", { LM_LINK_XMX: "20g", LM_LINK_CAP_MIB: "24576" }, ["--limit-mib", "13312", "--", "java", "-Xmx13312m", "-jar", "teavm.jar"]);
  assert.deepEqual(a, ["--limit-mib", "24576", "--", "java", "-Xmx20g", "-jar", "teavm.jar"]);
  const b = run("run-memory-capped.js", { LM_LINK_XMX: "20g", LM_LINK_CAP_MIB: "24576" }, ["--limit-mib=13312", "java", "-Xmx13g"]);
  assert.deepEqual(b, ["--limit-mib=24576", "java", "-Xmx20g"]);
});

test("link override leaves other node scripts alone", () => {
  const a = run("other.js", { LM_LINK_XMX: "20g", LM_LINK_CAP_MIB: "24576" }, ["--limit-mib", "13312", "-Xmx13312m"]);
  assert.deepEqual(a, ["--limit-mib", "13312", "-Xmx13312m"]);
});
