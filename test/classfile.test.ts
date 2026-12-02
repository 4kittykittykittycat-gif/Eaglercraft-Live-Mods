import { test } from "node:test";
import assert from "node:assert/strict";
import { decodeModifiedUtf8 } from "../src/bytes.ts";
import { parseClass, findAnnotation, type CodeRef } from "../src/classfile.ts";
import { FormatError } from "../src/errors.ts";
import { ZipArchive } from "../src/zip.ts";
import { classFrom, fixture } from "./helpers.ts";

test("parses header, super, interfaces of a real javac class", async () => {
  const cf = await classFrom("good", "com/example/good/GoodMod.class");
  assert.equal(cf.name, "com/example/good/GoodMod");
  assert.equal(cf.superName, "java/lang/Object");
  assert.deepEqual(cf.interfaces, ["net/fabricmc/api/ClientModInitializer"]);
  assert.equal(cf.major, 65); // javac --release 21
});

test("reads annotations from BOTH visible and invisible tables", async () => {
  const cf = await classFrom("good", "com/example/good/mixin/GuiMixin.class");
  const mixin = findAnnotation(cf.annotations, "Lorg/spongepowered/asm/mixin/Mixin;");
  assert.ok(mixin, "@Mixin present");
  assert.equal(mixin.visible, false, "@Mixin has CLASS retention in the stubs");
  const head = cf.methods.find((m) => m.name === "goodmod$onRenderHead")!;
  const inject = findAnnotation(head.annotations, "Lorg/spongepowered/asm/mixin/injection/Inject;");
  assert.ok(inject, "@Inject present");
  assert.equal(inject.visible, true, "@Inject has RUNTIME retention in the stubs");
  const at = inject.values.at;
  assert.equal(at.kind, "array");
});

test("walks bytecode: invokes, fields, indy bootstraps", async () => {
  const gui = await classFrom("good", "com/example/good/mixin/GuiMixin.class");
  const tail = gui.methods.find((m) => m.name === "goodmod$onRenderTail")!;
  const invokes = tail.code!.refs.filter((r): r is Extract<CodeRef, { op: "invoke" }> => r.op === "invoke");
  assert.ok(invokes.some((r) => r.owner === "net/minecraft/client/gui/GuiGraphics" && r.name === "drawString"));
  assert.ok(tail.code!.refs.some((r) => r.op === "field" && r.name === "goodmod$frames"));

  const mod = await classFrom("good", "com/example/good/GoodMod.class");
  const owners = mod.bootstrapMethods.map((b) => b.method?.owner).sort();
  assert.deepEqual(owners, ["java/lang/invoke/LambdaMetafactory", "java/lang/invoke/StringConcatFactory"]);
  const init = mod.methods.find((m) => m.name === "onInitializeClient")!;
  assert.equal(init.code!.refs.filter((r) => r.op === "indy").length, 2);
});

test("constant-pool index of classes and members", async () => {
  const cf = await classFrom("evil", "com/example/evil/Evil.class");
  assert.ok(cf.cpClasses.has("java/net/Socket"));
  assert.ok(cf.cpMembers.some((m) => m.owner === "java/lang/System" && m.name === "loadLibrary"));
  assert.ok(cf.methods.some((m) => m.name === "nativeSteal" && (m.access & 0x0100) !== 0));
});

test("modified UTF-8: encoded NUL and surrogate pairs", () => {
  assert.equal(decodeModifiedUtf8(new Uint8Array([0x61, 0xc0, 0x80, 0x62])), "a\0b");
  // U+1F600 as two 3-byte surrogates (D83D, DE00)
  assert.equal(decodeModifiedUtf8(new Uint8Array([0xed, 0xa0, 0xbd, 0xed, 0xb8, 0x80])), "\u{1F600}");
  assert.throws(() => decodeModifiedUtf8(new Uint8Array([0x00])), FormatError);
  assert.throws(() => decodeModifiedUtf8(new Uint8Array([0xe0, 0x80])), FormatError);
});

test("rejects bad magic and unsupported versions", async () => {
  assert.throws(() => parseClass(new Uint8Array([1, 2, 3, 4, 0, 0, 0, 65])), { code: "BAD_MAGIC" });
  const bytes = new Uint8Array(await ZipArchive.open(fixture("good")).read("com/example/good/GoodMod.class"));
  bytes[7] = 99; // major version 99
  assert.throws(() => parseClass(bytes), { code: "BAD_VERSION" });
});

test("every truncation of a real class throws FormatError (never a crash)", async () => {
  const bytes = await ZipArchive.open(fixture("good")).read("com/example/good/mixin/GuiMixin.class");
  for (let n = 0; n < bytes.length; n++) {
    assert.throws(() => parseClass(bytes.subarray(0, n)), FormatError, `prefix ${n}`);
  }
});

test("random byte corruption never escapes as a non-FormatError", async () => {
  const original = await ZipArchive.open(fixture("good")).read("com/example/good/GoodMod.class");
  let seed = 12345;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (let i = 0; i < 2000; i++) {
    const b = new Uint8Array(original);
    for (let k = 0; k < 3; k++) b[Math.floor(rand() * b.length)] = Math.floor(rand() * 256);
    try {
      parseClass(b);
    } catch (err) {
      assert.ok(err instanceof FormatError, `iteration ${i}: ${(err as Error).stack}`);
    }
  }
});

test("rejects oversized class files", () => {
  assert.throws(() => parseClass(new Uint8Array(10), { maxClassBytes: 5 }), { code: "TOO_LARGE" });
});
