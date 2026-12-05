import { test } from "node:test";
import assert from "node:assert/strict";
import { playerWords } from "../src/runtime/words.ts";

test("player words: plain badges and one sentence, no class names or verdict codes (reasons from run 47451603696)", () => {
  const cases: [string, string, string, string, RegExp | string][] = [
    ["NEEDS_CATALOG_BUILD", "rejected", "calls 50 game or library class(es) this build doesn't expose (e.g. net.minecraft.client.Options)", "Can't run here yet", /parts of Minecraft that this version of Live Mods doesn't include yet/],
    ["NEEDS_CATALOG_BUILD", "rejected", "target class net/minecraft/client/gui/screens/PauseScreen is not in the base build", "Can't run here yet", /can't be changed live yet/],
    ["NEEDS_CATALOG_BUILD", "rejected", 'requires mod "forgeconfigapiport" which this client does not provide (it loads by itself once that mod is added)', "Can't run here yet", 'Needs the mod "forgeconfigapiport". Add it and this one starts by itself.'],
    ["NEEDS_CATALOG_BUILD", "rejected", 'requires mod "fabric-language-kotlin" which this client does not provide', "Can't run here yet", /Kotlin/],
    ["NOT_SUPPORTED", "rejected", "starts operating-system processes (java/lang/Runtime.exec)", "Blocked", /Blocked for safety/],
    ["WORKS_WITH_LIMITS", "disabled", "turned off: its setup needs reflection into Java or the game (java.lang.Class.getDeclaredField), which live mods block for safety", "Stopped", "Its setup needs reflection into Java or the game, which live mods block for safety."],
    ["WORKS_WITH_LIMITS", "disabled", "turned off: it adds items or blocks, which live mods can't add to a running game yet", "Stopped", /adds items or blocks/],
    ["WORKS", "disabled", "disabled after 3 strikes (last: UNCAUGHT)", "Stopped", /repeated errors/],
    ["WORKS", "rejected", "failed to load: UNSUPPORTED: lm/X.y(...)V: locals capture: handler wants more locals than are visible here", "Can't run here yet", /doesn't fit this version/],
    ["WORKS_WITH_LIMITS", "active", "bound to 9 hook(s)", "Running, with limits", /may not work here/],
    ["WORKS", "active", "bound to 5 hook(s)", "Running", ""],
  ];
  for (const [verdict, status, reason, badge, summary] of cases) {
    const w = playerWords(verdict, status, reason);
    assert.equal(w.badge, badge, reason);
    if (typeof summary === "string") assert.equal(w.summary, summary, reason);
    else assert.match(w.summary, summary, reason);
    assert.doesNotMatch(`${w.badge} ${w.summary}`, /net\/minecraft|java\.lang|_BUILD|NOT_SUPPORTED|WORKS|hook|UNCAUGHT/, reason);
  }
});
