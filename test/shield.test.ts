import { test } from "node:test";
import assert from "node:assert/strict";
import { shieldModErrors } from "../src/web/shield.ts";
import { HostError, JavaThrow } from "../src/runtime/values.ts";

test("a mod's error that reaches the page stops there; the game's handler never sees it (shard 8, run 49134420851)", () => {
  const page = new EventTarget();
  const warned: string[] = [];
  shieldModErrors(page, (m) => void warned.push(m));
  const seen: string[] = [];
  page.addEventListener("error", (ev) => void seen.push(String(((ev as Event & { error: Error }).error).message)));
  const fire = (error: unknown) => {
    const ev = Object.assign(new Event("error", { cancelable: true }), { error });
    page.dispatchEvent(ev);
    return ev.defaultPrevented;
  };
  assert.equal(fire(new HostError("BUDGET", "instruction budget (2000000) exceeded in EuphoriaLogger$1.run")), true);
  assert.equal(fire(new Error("RuntimeError: unreachable")), false, "the game's own errors go on");
  assert.deepEqual(seen, ["RuntimeError: unreachable"]);
  assert.equal(warned.length, 1);
  assert.ok(JavaThrow);
});
