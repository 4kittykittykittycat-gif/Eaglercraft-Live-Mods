import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSelector } from "../src/mixin.ts";

test("parseSelector: Mixin's other target forms (owner.name(desc), dotted owners, whitespace) resolve like Lowner;name(desc)", () => {
  const want = { owner: "net/minecraft/client/gui/screens/multiplayer/ServerSelectionList", name: "refreshEntries", desc: "()V" };
  for (const raw of [
    "Lnet/minecraft/client/gui/screens/multiplayer/ServerSelectionList;refreshEntries()V",
    "net/minecraft/client/gui/screens/multiplayer/ServerSelectionList.refreshEntries()V",
    "net.minecraft.client.gui.screens.multiplayer.ServerSelectionList.refreshEntries()V",
    "Lnet/minecraft/client/gui/screens/multiplayer/ServerSelectionList; refreshEntries ()V",
  ]) {
    const s = parseSelector(raw);
    assert.deepEqual({ owner: s.owner, name: s.name, desc: s.desc }, want, raw);
  }
  const f = parseSelector("net/minecraft/client/player/LocalPlayer.xBob:F");
  assert.deepEqual({ owner: f.owner, name: f.name, desc: f.desc }, { owner: "net/minecraft/client/player/LocalPlayer", name: "xBob", desc: "F" });
  // Plain method selectors keep no owner.
  assert.equal(parseSelector("render(F)V").owner, undefined);
  assert.equal(parseSelector("tick").name, "tick");
  assert.equal(parseSelector("lambda$init$0").name, "lambda$init$0");
});
