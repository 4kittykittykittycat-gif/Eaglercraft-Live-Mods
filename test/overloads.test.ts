import { test } from "node:test";
import assert from "node:assert/strict";
import { parseSelector, type Injector } from "../src/mixin.ts";
import { matchHooks, type HookDecl } from "../src/runtime/hooktable.ts";

const M = "net/minecraft/client/Minecraft";
const hooks: HookDecl[] = [
  { id: 1, owner: M, method: "fillReport(Lnet/minecraft/CrashReport;)Lnet/minecraft/CrashReport;", at: "HEAD", cancellable: true },
  { id: 2, owner: M, method: "fillReport(Lnet/minecraft/client/Minecraft;Lnet/minecraft/client/resources/language/LanguageManager;Ljava/lang/String;Lnet/minecraft/client/Options;Lnet/minecraft/CrashReport;)V", at: "HEAD", static: true, cancellable: true },
];
const inj = (desc: string, kind: Injector["kind"] = "inject"): Injector => ({ kind, annotation: "Inject", handler: { name: "h", desc }, methods: [], at: [], cancellable: false, extra: {}, notes: [] });
const CIR = "Lorg/spongepowered/asm/mixin/injection/callback/CallbackInfoReturnable;";
const CI = "Lorg/spongepowered/asm/mixin/injection/callback/CallbackInfo;";

test("a name-only selector with overloads binds to the overload the handler's parameters fit", () => {
  const sel = parseSelector("fillReport");
  assert.deepEqual(matchHooks(hooks, M, sel, inj(`(Lnet/minecraft/CrashReport;${CIR})V`), { value: "HEAD", args: [] }).map((h) => h.id), [1]);
  assert.deepEqual(
    matchHooks(hooks, M, sel, inj(`(Lnet/minecraft/client/Minecraft;Lnet/minecraft/client/resources/language/LanguageManager;Ljava/lang/String;Lnet/minecraft/client/Options;Lnet/minecraft/CrashReport;${CI})V`), { value: "HEAD", args: [] }).map((h) => h.id),
    [2],
  );
  // A handler that takes no arguments can't tell them apart: ambiguous, nothing bound.
  assert.deepEqual(matchHooks(hooks, M, sel, inj(`(${CIR})V`), { value: "HEAD", args: [] }), []);
  // With a descriptor, as before.
  assert.deepEqual(matchHooks(hooks, M, parseSelector("fillReport(Lnet/minecraft/CrashReport;)Lnet/minecraft/CrashReport;"), inj(`(${CIR})V`), { value: "HEAD", args: [] }).map((h) => h.id), [1]);
});

test("Mixin's name* quantifier: every method of that name (any position), matched at run time without ambiguity", async () => {
  const sel = parseSelector("fillReport*");
  assert.equal(sel.name, "fillReport");
  assert.equal(sel.multi, true);
  assert.equal(sel.wildcard, false);
  // A handler that takes no arguments binds to every overload (Mixin applies it to all of them).
  assert.deepEqual(matchHooks(hooks, M, sel, inj(`(${CIR})V`), { value: "HEAD", args: [] }).map((h) => h.id).sort(), [1, 2]);
  assert.equal(parseSelector("<init>*").name, "<init>");
  assert.equal(parseSelector("*").wildcard, true);

  const { javaAvailable } = await import("./helpers.ts");
  if (!javaAvailable()) return;
  const { execFileSync } = await import("node:child_process");
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { generateHooks } = await import("../src/hookgen/hookgen.ts");
  const dir = mkdtempSync(join(tmpdir(), "multi-"));
  mkdirSync(join(dir, "src/net/minecraft/client/gui"), { recursive: true });
  writeFileSync(join(dir, "src/net/minecraft/client/gui/Panel.java"), `package net.minecraft.client.gui;
public class Panel {
  public void drawBg(int a) { line(); }
  public void drawBg(String s, int b) { line(); }
  public void line() {}
  public Panel() {} public Panel(int x) {}
}`);
  execFileSync("javac", ["--release", "21", "-d", join(dir, "out"), join(dir, "src/net/minecraft/client/gui/Panel.java")], { stdio: "ignore" });
  const P = "net/minecraft/client/gui/Panel";
  const classes = new Map([[P, new Uint8Array(readFileSync(join(dir, "out", `${P}.class`)))]]);
  const r = generateHooks(
    classes,
    {
      schema: 1, kind: "hooktable", baseBuildId: "multi", minecraftVersion: "26.2",
      hooks: [
        { id: 0, owner: P, method: "drawBg*", at: "INVOKE", target: `L${P};line()V`, ordinal: 0 },
        { id: 1, owner: P, method: "drawBg*", at: "HEAD" },
        { id: 2, owner: P, method: "<init>*", at: "RETURN" },
      ],
      classes: {},
    },
    { backend: "jvm" },
  );
  const got = r.table.hooks.map((h) => `${h.at} ${h.method}`).sort();
  assert.deepEqual(got, ["HEAD drawBg(I)V", "HEAD drawBg(Ljava/lang/String;I)V", "INVOKE drawBg(I)V", "INVOKE drawBg(Ljava/lang/String;I)V", "RETURN <init>()V", "RETURN <init>(I)V"]);
  assert.equal(new Set(r.table.hooks.map((h) => h.id)).size, 6, "one id each");
});

test("@At(NEW) given as a constructor descriptor with the class as return type binds to that constructor's site", () => {
  const G = "net/minecraft/client/renderer/extract/LevelExtractor";
  const T = "net/minecraft/client/renderer/state/level/BlockOutlineRenderState";
  const newHooks: HookDecl[] = [
    { id: 7, owner: G, method: "extractBlockOutline()V", at: "NEW", target: `L${T};<init>(Lnet/minecraft/core/BlockPos;ZZ)V`, ordinal: 0, targetStatic: true },
  ];
  const wrap: Injector = { kind: "wrapOperation", annotation: "WrapOperation", handler: { name: "h", desc: "()V" }, methods: [], at: [], cancellable: false, extra: {}, notes: [] };
  const at = (raw: string) => ({ value: "NEW", args: [], target: parseSelector(raw) });
  assert.deepEqual(matchHooks(newHooks, G, parseSelector("extractBlockOutline"), wrap, at(`(Lnet/minecraft/core/BlockPos;ZZ)L${T};`)).map((h) => h.id), [7]);
  assert.deepEqual(matchHooks(newHooks, G, parseSelector("extractBlockOutline"), wrap, at(`(Lnet/minecraft/core/BlockPos;Z)L${T};`)), []);
  assert.deepEqual(matchHooks(newHooks, G, parseSelector("extractBlockOutline"), wrap, at(`L${T};`)).map((h) => h.id), [7]);
});
