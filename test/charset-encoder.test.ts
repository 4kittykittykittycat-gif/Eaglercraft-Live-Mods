import { test } from "node:test";
import assert from "node:assert/strict";
import { JCharsetCoder, utilInvokeVirtual } from "../src/runtime/jutil.ts";
import type { VM } from "../src/runtime/classlib.ts";

// Mezz Config checks its text with CharsetEncoder.canEncode before writing (its END_CLIENT_TICK listener was off).
test("CharsetEncoder.canEncode: Unicode takes everything; ASCII and Latin-1 by range", () => {
  const vm = {} as VM;
  const enc = (cs: string) => new JCharsetCoder(cs, "encoder");
  const can = (cs: string, x: unknown, d = "(Ljava/lang/CharSequence;)Z") => utilInvokeVirtual(enc(cs), "canEncode", d, [x], vm);
  assert.equal(can("UTF-8", "héllo ✓"), 1);
  assert.equal(can("US-ASCII", "hello"), 1);
  assert.equal(can("US-ASCII", "héllo"), 0);
  assert.equal(can("ISO-8859-1", "héllo"), 1);
  assert.equal(can("ISO-8859-1", "✓"), 0);
  assert.equal(can("US-ASCII", 0xe9, "(C)Z"), 0);
});
