import { test } from "node:test";
import assert from "node:assert/strict";
import { MAX_JARS, launcherMessage, stateMessage } from "../src/web/messages.ts";

const L = "https://play.example";
const jar = (n = 4) => new Uint8Array(n).fill(1).buffer;

test("launcher -> game messages: only the configured origin, known types, plain data, size caps", () => {
  const ok = launcherMessage({ type: "lm-jars", jars: [{ name: "appleskin.jar", bytes: jar() }] }, L, L);
  assert.equal(ok?.type, "lm-jars");
  // Wrong or wildcard origin, unknown types, non-plain objects: dropped.
  assert.equal(launcherMessage({ type: "lm-jars", jars: [] }, "https://evil.example", L), null);
  assert.equal(launcherMessage({ type: "lm-jars", jars: [] }, L, "*"), null);
  assert.equal(launcherMessage({ type: "lm-eval", code: "x" }, L, L), null);
  assert.equal(launcherMessage(Object.assign(Object.create({ type: "lm-jars" }), { jars: [] }), L, L), null);
  assert.equal(launcherMessage("lm-jars", L, L), null);
  // Bad jars: names with paths or control characters, empty or non-buffer bytes, too many.
  for (const j of [{ name: "../x.jar", bytes: jar() }, { name: "a\u0000.jar", bytes: jar() }, { name: "a.jar", bytes: new ArrayBuffer(0) }, { name: "a.jar", bytes: "AAAA" }]) {
    assert.equal(launcherMessage({ type: "lm-jars", jars: [j] }, L, L), null, JSON.stringify(j.name));
  }
  assert.equal(launcherMessage({ type: "lm-jars", jars: Array.from({ length: MAX_JARS + 1 }, (_, i) => ({ name: `m${i}.jar`, bytes: jar() })) }, L, L), null);
  // Enable: a mod id and a boolean, nothing else.
  assert.deepEqual(launcherMessage({ type: "lm-enable", id: "appleskin", on: false, extra: 1 }, L, L), { type: "lm-enable", id: "appleskin", on: false });
  assert.equal(launcherMessage({ type: "lm-enable", id: "Apple Skin", on: true }, L, L), null);
  assert.equal(launcherMessage({ type: "lm-enable", id: "appleskin", on: "yes" }, L, L), null);
});

test("game -> launcher state: only id, status, verdict, strikes", () => {
  const m = stateMessage([{ id: "a", status: "active", verdict: "WORKS", strikes: 1, secret: "token" } as never]);
  assert.deepEqual(m, { type: "lm-state", mods: [{ id: "a", status: "active", verdict: "WORKS", strikes: 1 }] });
});
