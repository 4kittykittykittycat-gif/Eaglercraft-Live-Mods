/** Game members reached through a subclass (javac names the class it was reached through): the bridge finds the declaring class. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { HandleRefs, handleBridge } from "../src/runtime/handles.ts";
import { HostRef } from "../src/runtime/values.ts";

test("bridge: inherited fields and methods resolve to the declaring class the receiver is an instance of", () => {
  const refs = new HandleRefs();
  let hp = 7;
  refs.values = { isA: (h: number, cls: string) => (h === 5 && (cls === "g/Base" || cls === "g/Child") ? 1 : 0) } as unknown as typeof refs.values;
  const bridge = handleBridge(
    {
      methods: { "g/Base.size()I": (self) => (self === 5 ? 3 : -1), "g/Other.size()I": () => -2 },
      fields: { "g/Base.hp:I": { get: () => hp, set: (_s, v) => void (hp = Number(v)) }, "g/Other.hp:I": { get: () => -2 } },
    },
    refs,
  );
  const self = new HostRef("g/Child", 5, 5);
  assert.equal(bridge.invoke("g/Child", "size", "()I", self, []), 3);
  assert.equal(bridge.getField("g/Child", "hp", "I", self), 7);
  bridge.setField("g/Child", "hp", "I", self, 9);
  assert.equal(hp, 9);
  assert.throws(() => bridge.getField("g/Child", "hp", "I", new HostRef("g/Child", 6, 6)), /not readable/);
  assert.equal(bridge.has?.("g/Child", "hp:I"), false, "has() is exact: the weaver walks the superclasses itself");
});

test("bridge: a virtual call the build has no function for dispatches from the receiver's class to the nearest declaring class's own body", () => {
  const refs = new HandleRefs();
  const classes: Record<number, string> = { 1: "g.Child", 2: "g.Mid", 3: "g.Leaf" };
  refs.values = { classOf: (h: number) => classes[h] ?? null, isA: () => 0 } as unknown as typeof refs.values;
  const bridge = handleBridge(
    {
      methods: { "g/Base.size()I#direct": () => 1, "g/Mid.size()I#direct": () => 2 },
      fields: {},
      // Base declares size(); Mid overrides it; Child (below Mid) doesn't; Leaf overrides with no body in the build.
      declarers: { "size()I": ["g/Base", "g/Mid", "g/Leaf"] },
      supers: { "g/Child": "g/Mid", "g/Mid": "g/Base", "g/Leaf": "g/Base" },
    },
    refs,
  );
  assert.equal(bridge.invoke("g/Base", "size", "()I", new HostRef("g/Base", 1, 1), []), 2, "Child inherits Mid's override");
  assert.equal(bridge.invoke("g/Base", "size", "()I", new HostRef("g/Base", 2, 2), []), 2);
  assert.throws(() => bridge.invoke("g/Base", "size", "()I", new HostRef("g/Base", 3, 3), []), /not exposed/, "Leaf's own body isn't there: no wrong (Base) body");
  assert.equal(bridge.has?.("g/Base", "size()I"), true, "dispatchable: woven code may call it");
  assert.equal(bridge.has?.("g/Leaf", "size()I"), false, "Leaf's own body isn't there");
  assert.equal(bridge.has?.("g/Base", "other()I"), false);
});
