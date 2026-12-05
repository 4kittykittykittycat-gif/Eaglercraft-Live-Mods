import { test } from "node:test";
import assert from "node:assert/strict";
import { readMixin, parseSelector, censusRecords, inferAccessorName } from "../src/mixin.ts";
import { classFrom } from "./helpers.ts";

test("@Inject head (cancellable) and tail, plus added @Unique field", async () => {
  const mx = readMixin(await classFrom("good", "com/example/good/mixin/GuiMixin.class"))!;
  assert.deepEqual(mx.targets, ["net/minecraft/client/gui/Gui"]);
  assert.equal(mx.injectors.length, 2);
  const [head, tail] = mx.injectors;
  assert.equal(head.kind, "inject");
  assert.equal(head.cancellable, true);
  assert.equal(head.at[0].value, "HEAD");
  assert.equal(head.methods[0].name, "render");
  assert.equal(head.methods[0].desc, undefined);
  assert.equal(tail.at[0].value, "TAIL");
  assert.equal(tail.methods[0].desc, "(Lnet/minecraft/client/gui/GuiGraphics;F)V");
  assert.deepEqual(mx.addedFields, [{ name: "goodmod$frames", desc: "I", isStatic: false }]);
  assert.deepEqual(mx.addedMethods, []);
});

test("MixinExtras @ModifyReturnValue and @Mixin priority", async () => {
  const mx = readMixin(await classFrom("good", "com/example/good/mixin/MinecraftMixin.class"))!;
  assert.equal(mx.priority, 900);
  assert.equal(mx.injectors[0].kind, "modifyReturnValue");
  assert.equal(mx.injectors[0].at[0].value, "RETURN");
});

test("accessor mixin: explicit and inferred names", async () => {
  const mx = readMixin(await classFrom("good", "com/example/good/mixin/MinecraftAccessor.class"))!;
  assert.equal(mx.isInterface, true);
  const byKind = Object.fromEntries(mx.injectors.map((i) => [i.kind, i.methods[0].name]));
  assert.deepEqual(byKind, { accessor: "fps", invoker: "tick" });
  assert.deepEqual(mx.addedMethods, []);
});

test("string targets, @Redirect, @ModifyConstant, @Overwrite, @Shadow, added interface", async () => {
  const mx = readMixin(await classFrom("advanced", "com/example/adv/mixin/AdvGuiMixin.class"))!;
  assert.deepEqual(mx.targets, ["net/minecraft/client/gui/Gui"]);
  assert.deepEqual(mx.addedInterfaces, ["com/example/adv/Marker"]);
  assert.deepEqual(mx.shadows, [{ kind: "method", name: "render", desc: "(Lnet/minecraft/client/gui/GuiGraphics;F)V" }]);

  const redirect = mx.injectors.find((i) => i.kind === "redirect")!;
  assert.equal(redirect.at[0].value, "INVOKE");
  assert.equal(redirect.at[0].ordinal, 0);
  assert.equal(redirect.at[0].target?.owner, "net/minecraft/client/gui/GuiGraphics");
  assert.equal(redirect.at[0].target?.name, "drawString");

  const constant = mx.injectors.find((i) => i.kind === "modifyConstant")!;
  assert.deepEqual(constant.extra.constant, [{ intValue: 0xffffff }]);

  const ow = mx.injectors.find((i) => i.kind === "overwrite")!;
  assert.equal(ow.methods[0].name, "getSomething");
  assert.equal(ow.methods[0].desc, "()I");
});

test("non-mixin class returns null", async () => {
  assert.equal(readMixin(await classFrom("good", "com/example/good/GoodMod.class")), null);
});

test("selector parsing", () => {
  assert.deepEqual(parseSelector("render"), { raw: "render", owner: undefined, name: "render", desc: undefined, wildcard: false });
  assert.deepEqual(parseSelector("Lnet/a/B;foo(I)V"), { raw: "Lnet/a/B;foo(I)V", owner: "net/a/B", name: "foo", desc: "(I)V", wildcard: false });
  assert.equal(parseSelector("Lnet/a/B;field:I").desc, "I");
  assert.equal(parseSelector("tick*").wildcard, false, "a quantifier, not a pattern");
  assert.equal(parseSelector("tick*").multi, true);
  assert.equal(parseSelector("ti*ck").wildcard, true);
  assert.equal(parseSelector("<init>").name, "<init>");
});

test("census rows: one per target x method x position", async () => {
  const mx = readMixin(await classFrom("good", "com/example/good/mixin/GuiMixin.class"))!;
  const rows = censusRecords("goodmod", mx);
  assert.deepEqual(
    rows.map((r) => `${r.targetClass} ${r.targetMethod} ${r.kind} ${r.position}`),
    [
      "net/minecraft/client/gui/Gui render inject HEAD",
      "net/minecraft/client/gui/Gui render(Lnet/minecraft/client/gui/GuiGraphics;F)V inject TAIL",
    ],
  );
});

test("accessor name inference: upper-case names keep their case (Mixin's AccessorInfo rule)", () => {
  assert.equal(inferAccessorName("getGUI_TEXTURED_SNIPPET", true), "GUI_TEXTURED_SNIPPET");
  assert.equal(inferAccessorName("getURL", true), "URL");
  assert.equal(inferAccessorName("getFoo", true), "foo");
  assert.equal(inferAccessorName("setMaxValue", true), "maxValue");
  assert.equal(inferAccessorName("isOnGround", true), "onGround");
  assert.equal(inferAccessorName("getX", true), "x");
  assert.equal(inferAccessorName("invokeTick", false), "tick");
  assert.equal(inferAccessorName("callFoo_$md$abc$0", false), "foo");
});
