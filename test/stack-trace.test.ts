import { test } from "node:test";
import assert from "node:assert/strict";
import { stackTrace, JStackFrame } from "../src/runtime/threads.ts";

test("Thread.getStackTrace lists the running interpreted methods, so Kotlin's null checks find the caller", () => {
  const vm = { callStack: () => [
    { cls: "kotlin.jvm.internal.Intrinsics", method: "createParameterIsNullExceptionMessage" },
    { cls: "kotlin.jvm.internal.Intrinsics", method: "throwParameterIsNullNPE" },
    { cls: "kotlin.jvm.internal.Intrinsics", method: "checkNotNullParameter" },
    { cls: "me.example.Mod", method: "onInitializeClient$lambda$0" },
  ] };
  const frames = stackTrace(vm).data as JStackFrame[];
  // Kotlin: skip to the first Intrinsics frame, past all of them, and the next is the caller.
  let i = 0;
  while (frames[i].cls !== "kotlin.jvm.internal.Intrinsics") i++;
  while (frames[i].cls === "kotlin.jvm.internal.Intrinsics") i++;
  assert.equal(frames[0].method, "getStackTrace");
  assert.equal(`${frames[i].cls}.${frames[i].method}`, "me.example.Mod.onInitializeClient$lambda$0");
  assert.ok(frames.length >= 8);
});
