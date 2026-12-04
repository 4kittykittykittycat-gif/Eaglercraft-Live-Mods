import { test } from "node:test";
import assert from "node:assert/strict";
import { CallTrace } from "../src/web/trace.ts";

test("call trace keeps the last calls, oldest first, with what they gave back (dumped once)", () => {
  const t = new CallTrace(3);
  const f = t.wrap("bridge", "a.b()I", (x: number) => x + 1);
  f(1);
  t.leave(t.enter("fireArg", 42), "object");
  const s = t.enter("peerCall", 7); // never returns: the trap happened inside it
  t.wrap("fireVoid", 9, () => 0)();
  const lines = t.lines();
  assert.equal(lines.length, 3);
  assert.match(lines[0], /fireArg 42 -> object$/);
  assert.match(lines[1], /peerCall 7 -> …$/);
  assert.match(lines[2], /fireVoid 9 -> number$/);
  assert.ok(s >= 0);
  assert.throws(() => t.wrap("bridge", "x", () => { throw new Error("boom"); })());
  assert.match(t.lines()[2], /bridge x -> threw$/);
  assert.equal(t.dumpOnce()?.length, 3);
  assert.equal(t.dumpOnce(), null);
});
