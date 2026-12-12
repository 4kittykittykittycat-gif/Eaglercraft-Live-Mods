import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const tool = fileURLToPath(new URL("../tools/real/fix-map.py", import.meta.url));

test("fix-map: every blocker becomes a fix; the plan completes the cheapest mods first; a missing library means its own fixes", () => {
  const dir = mkdtempSync(join(tmpdir(), "fixmap-"));
  mkdirSync(join(dir, "ingame-1"));
  const rec = (id: string, status: string, partsOff: string[] = [], errors: string[] = [], reason = "") => ({ id, status, strikes: errors.length, partsOff, errors, reason });
  writeFileSync(
    join(dir, "ingame-1/in-world.json"),
    JSON.stringify([
      rec("good", "active"),
      rec("onefix", "active", ["Screen.init (@Inject: no hook in this build, and no matching site in the game method (asked INVOKE, target Lnet/minecraft/client/gui/screens/Screen;init()V; method (II)V; 3 site(s) seen))"]),
      rec("lib", "active", [], ["UNSUPPORTED entrypoint a.B: UNSUPPORTED: game method com/google/common/collect/Sets.newIdentityHashSet()Ljava/util/Set; is not exposed by this build (at a.B)"]),
      rec("user", "rejected", [], [], 'requires mod "lib" which this client does not provide (it loads by itself once that mod is added)'),
      rec("stuck", "rejected", [], [], "defines classes at runtime (java/lang/ClassLoader.defineClass)"),
    ]),
  );
  writeFileSync(join(dir, "ingame-1/console.log"), "[9s] log: [modlab] lib: strike UNCAUGHT in entrypoint a.B: UNCAUGHT: uncaught java.lang.NullPointerException: Cannot invoke \"x.Y.z()\" because value is null (at a.B.init < a.B)\n");
  const out = execFileSync("python3", ["-I", tool, dir, "--goal", "10", "--done", "/dev/null", "--json", join(dir, "fm.json")], { encoding: "utf8" });
  assert.match(out, /1\/\d+ fully working/);
  const fm = JSON.parse(readFileSync(join(dir, "fm.json"), "utf8"));
  assert.deepEqual(fm.fully, ["good"]);
  assert.deepEqual(fm.unfixable, ["stuck"], "a ClassLoader of its own can't be fixed live");
  // onefix first (one fix), then lib (two fixes), which completes user too (its need is lib's fixes).
  assert.deepEqual(fm.completed.map((c: { mod: string }) => c.mod), ["onefix", "lib", "user"]);
  assert.equal(fm.plan[0].fix, "site Screen.init @INVOKE Lnet/minecraft/client/gui/screens/Screen;init()V");
  const libFixes = Object.keys(fm.need.lib).sort();
  assert.deepEqual(libFixes, ["crash NullPointerException @ a.B.init: Cannot invoke \"…\" because value is null", "member com.google.common.collect.Sets.newIdentityHashSet()Ljava.util.Set;"]);
  assert.deepEqual(Object.keys(fm.need.user).sort(), libFixes, "the dependent needs exactly the library's fixes");
});
