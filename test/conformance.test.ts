import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "../src/zip.ts";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { HostError } from "../src/runtime/values.ts";
import { fixture } from "./helpers.ts";

const noBridge = {
  invoke: () => {
    throw new HostError("UNSUPPORTED", "no game in conformance test");
  },
  getField: () => {
    throw new HostError("UNSUPPORTED", "no game");
  },
  setField: () => {
    throw new HostError("UNSUPPORTED", "no game");
  },
};

async function loadInterp(): Promise<Interp> {
  const zip = ZipArchive.open(fixture("conformance"));
  const vm = new Interp(noBridge);
  for (const n of zip.names().filter((x) => x.endsWith(".class"))) vm.addClass(parseClass(await zip.read(n)));
  return vm;
}

const expected = readFileSync(fileURLToPath(new URL("./fixtures/conformance/expected.txt", import.meta.url)), "utf8")
  .trim()
  .split("\n")
  .map((l) => [l.slice(0, l.indexOf("=")), l.slice(l.indexOf("=") + 1)] as const);

test("interpreter matches the real JVM on every conformance method (same order, shared statics)", async () => {
  assert.ok(expected.length >= 40, "reference output present");
  const vm = await loadInterp();
  const failures: string[] = [];
  for (const [name, want] of expected) {
    let got: string;
    try {
      got = String(vm.call("conf/Conformance", name, "()Ljava/lang/String;", undefined, [])).replace(/\\/g, "\\\\").replace(/\n/g, "\\n");
    } catch (err) {
      got = `!${(err as Error).message}`;
    }
    if (got !== want) failures.push(`${name}\n    jvm:    ${want}\n    interp: ${got}`);
  }
  assert.equal(failures.length, 0, `\n${failures.join("\n")}`);
});
