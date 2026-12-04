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
