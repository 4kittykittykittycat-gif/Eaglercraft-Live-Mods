import { test } from "node:test";
import assert from "node:assert/strict";
import { isClientOnly } from "../src/hookgen/javagen.ts";

test("client-only classes: the integrated server (net/minecraft/client/server/) is shared, it runs in the server worker", () => {
  assert.equal(isClientOnly("net/minecraft/client/Minecraft"), true);
  assert.equal(isClientOnly("net/minecraft/client/gui/screens/TitleScreen"), true);
  assert.equal(isClientOnly("com/mojang/blaze3d/systems/RenderSystem"), true);
  assert.equal(isClientOnly("net/minecraft/client/server/IntegratedServer"), false);
  assert.equal(isClientOnly("net/minecraft/server/packs/repository/PackRepository"), false);
  assert.equal(isClientOnly("net/minecraft/world/level/Level"), false);
  // The chunk-meshing worker links these too.
  assert.equal(isClientOnly("net/minecraft/client/renderer/block/ModelBlockRenderer"), false);
  assert.equal(isClientOnly("net/minecraft/client/renderer/chunk/SectionCompiler"), false);
  assert.equal(isClientOnly("net/minecraft/client/renderer/LevelRenderer"), true);
});
