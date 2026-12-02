import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { ZipArchive } from "../src/zip.ts";
import { RawClass } from "../src/hookgen/rawclass.ts";
import { instructions, insnLength, readCode, rewriteCode, writeCode, type Edits } from "../src/hookgen/code.ts";
import { fixture, javaAvailable } from "./helpers.ts";


const NOT_EDITABLE = new Set([0xa7, 0xa8, 0xa9, 0xaa, 0xab, 0xbb, 0xc6, 0xc7, 0xc8, 0xc9]); // jumps, switches, new
const isBranch = (op: number) => (op >= 0x99 && op <= 0xa6) || NOT_EDITABLE.has(op);

/** Prefix `count(i)` NOPs to every editable instruction of every method. Stack-neutral, branch-free. */
function padClass(bytes: Uint8Array, count: (i: number) => number): Uint8Array {
  const c = RawClass.read(bytes);
  for (const m of c.methods) {
    const attr = m.attrs.find((a) => a.name === "Code");
    if (!attr) continue;
    const code = readCode(attr.data, (r) => c.readAttrs(r));
    const edits: Edits = new Map();
    instructions(code.code).forEach((pc, i) => {
      const op = code.code[pc];
      const n = count(i);
      if (n === 0 || isBranch(op)) return;
      const orig = code.code.subarray(pc, pc + insnLength(code.code, pc));
      const e = new Uint8Array(n + orig.length);
      e.set(orig, n);
      edits.set(pc, e);
    });
    attr.data = writeCode(rewriteCode(code, edits, c.cp));
  }
  return c.write();
}

const expected = readFileSync(fileURLToPath(new URL("./fixtures/conformance/expected.txt", import.meta.url)), "utf8");

test("rewritten classes pass the JVM verifier and behave identically (NOPs inserted everywhere, 3 layouts)", { skip: !javaAvailable() && "no java on PATH" }, async () => {
  const zip = ZipArchive.open(fixture("conformance"));
  const names = zip.names().filter((n) => n.endsWith(".class"));
  for (const [label, count] of [
    ["1 nop everywhere", () => 1],
    ["0-3 nops, cycling", (i: number) => i % 4],
    ["5 nops every 7th", (i: number) => (i % 7 === 0 ? 5 : 0)],
  ] as const) {
    const dir = mkdtempSync(join(tmpdir(), "rewrite-"));
    for (const n of names) {
      const out = join(dir, n);
      mkdirSync(dirname(out), { recursive: true });
      writeFileSync(out, padClass(await zip.read(n), count));
    }
    const got = execFileSync("java", ["-cp", dir, "ConfMain"], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
    assert.equal(got, expected, label);
  }
});

test("unchanged classes round-trip byte for byte", async () => {
  const zip = ZipArchive.open(fixture("conformance"));
  for (const n of zip.names().filter((x) => x.endsWith(".class"))) {
    const b = await zip.read(n);
    assert.deepEqual(RawClass.read(b).write(), b, n);
  }
});

test("negative control: a stack-breaking edit is rejected by the JVM verifier", { skip: !javaAvailable() && "no java on PATH" }, async () => {
  const zip = ZipArchive.open(fixture("conformance"));
  const dir = mkdtempSync(join(tmpdir(), "rewrite-bad-"));
  for (const n of zip.names().filter((x) => x.endsWith(".class"))) {
    let b = await zip.read(n);
    if (n === "conf/Conformance.class") {
      const c = RawClass.read(b);
      const m = c.findMethod("fib", "(I)I")!;
      const attr = m.attrs.find((a) => a.name === "Code")!;
      const code = readCode(attr.data, (r) => c.readAttrs(r));
      const first = instructions(code.code)[0];
      const orig = code.code.subarray(first, first + insnLength(code.code, first));
      const e = new Uint8Array(orig.length + 1);
      e[0] = 0x03; // iconst_0 left on the stack: breaks the frame contract
      e.set(orig, 1);
      attr.data = writeCode(rewriteCode(code, new Map([[first, e]]), c.cp));
      b = c.write();
    }
    mkdirSync(dirname(join(dir, n)), { recursive: true });
    writeFileSync(join(dir, n), b);
  }
  assert.throws(() => execFileSync("java", ["-cp", dir, "ConfMain"], { stdio: ["ignore", "pipe", "pipe"] }), (err: Error & { stderr?: Buffer; stdout?: Buffer }) =>
    /VerifyError/.test(String(err.stderr) + String(err.stdout)),
  );
});
