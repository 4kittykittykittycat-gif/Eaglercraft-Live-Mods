/**
 * Headless smoke run: loads real mod jars into the page runtime with a permissive stand-in for the
 * game (every game call answers a plausible dummy: 0, "", or a stand-in object of the declared
 * type), runs their entrypoints, opens their settings screens and client-command registration, and
 * prints each mod's state and errors. No game, no rendering: game calls do nothing. What it catches
 * is the runtime side: class library gaps, Kotlin start-up, reflection and config libraries,
 * ServiceLoader, mixin plugins, handler shapes. Minutes instead of a full client build.
 *
 *   npx tsx tools/real/headless-run.ts <jar dir> <hooktable.json>
 *
 * Mod jars are third-party data: they run only inside the interpreter, as in the browser.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ModRuntime } from "../../src/runtime/runtime.ts";
import type { Bridge } from "../../src/runtime/interp.ts";
import type { HookTable } from "../../src/runtime/hooktable.ts";
import { HostRef, parseMethodDesc } from "../../src/runtime/values.ts";

const [dir, tablePath] = process.argv.slice(2);
if (!dir || !tablePath) {
  console.error("usage: headless-run.ts <jar dir> <hooktable.json>");
  process.exit(2);
}
const table = JSON.parse(readFileSync(tablePath, "utf8")) as HookTable;

let next = 1;
const stand = (desc: string): unknown => {
  if (desc === "V") return undefined;
  if (desc === "J") return 0n;
  if (desc === "Z" || desc === "B" || desc === "C" || desc === "S" || desc === "I") return 0;
  if (desc === "F" || desc === "D") return 0;
  if (desc === "Ljava/lang/String;") return "";
  if (desc.startsWith("[")) return null;
  const cls = desc.slice(1, -1);
  return new HostRef(cls, `s${next}`, next++);
};
const calls = new Map<string, number>();
const count = (k: string) => calls.set(k, (calls.get(k) ?? 0) + 1);
const bridge: Bridge = {
  invoke(owner, name, desc) {
    count(`${owner}.${name}`);
    return stand(parseMethodDesc(desc).ret);
  },
  getField(_owner, _name, desc) {
    return stand(desc);
  },
  setField() {},
  construct(owner) {
    return new HostRef(owner, `s${next}`, next++);
  },
  isInstance(ref, cls) {
    return ref.cls === cls;
  },
};

const mc = new HostRef("net/minecraft/client/Minecraft", "mc", 0);
const rt = new ModRuntime({
  table,
  bridge,
  minecraftVersion: table.minecraftVersion ?? "26.2",
  providedMods: new Map(Object.entries({ fabricloader: "0.19.3", java: "25", minecraft: "26.2", "fabric-api": "0.140.0" })),
  minecraft: () => mc,
  onEvent: (e) => {
    if (e.type === "strike") console.log(`  strike ${e.mod}: ${e.detail.slice(0, 300)}`);
  },
});

const jars = readdirSync(dir).filter((f) => f.endsWith(".jar")).sort();
// Libraries first (fewer dependency waits); the runtime also loads waiting mods once their library is in.
jars.sort((a, b) => Number(/lib|api|config|kotlin|core/i.test(b)) - Number(/lib|api|config|kotlin|core/i.test(a)));
const t0 = Date.now();
for (const f of jars) {
  try {
    const info = await rt.addJar(new Uint8Array(readFileSync(join(dir, f))), f);
    console.log(`load ${f}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason.slice(0, 200)})` : ""}`);
  } catch (e) {
    console.log(`load ${f}: threw ${(e as Error).message}`);
  }
}
console.log(`loaded ${jars.length} jars in ${Date.now() - t0} ms`);

// A few frames of hooks with built-in events (client tick, HUD) so listeners run.
for (const m of rt.list()) void m;
const screen = new HostRef("net/minecraft/client/gui/screens/Screen", "parent", 9999);
for (const m of rt.list().filter((x) => x.status === "active")) {
  if (!rt.hasConfigScreen(m.id)) continue;
  const s = rt.configScreen(m.id, screen);
  console.log(`config screen ${m.id}: ${s === null || s === undefined ? "none" : (s as { constructor: { name: string } }).constructor.name}`);
}
if (rt.hasClientCommands()) {
  rt.registerClientCommands(new HostRef("com/mojang/brigadier/CommandDispatcher", "dispatcher", 9998));
  console.log("client commands: registration callbacks ran");
}

console.log("\n== mods");
for (const m of rt.list()) {
  const full = m.reason.startsWith("failed to load") || m.status === "disabled";
  console.log(`${m.id}: ${m.status} ${m.verdict} strikes=${m.strikes} hooks=${m.hooks.length}${m.reason ? ` — ${full ? m.reason : m.reason.slice(0, 160)}` : ""}`);
  for (const e of m.errors.slice(-5)) console.log(`    ${e.code} ${e.where}: ${e.message.slice(0, 400)}`);
  for (const l of m.log.filter((x) => !/^\[/.test(x)).slice(-4)) console.log(`    log: ${l.slice(0, 200)}`);
}
const active = rt.list().filter((m) => m.status === "active");
console.log(`\nactive ${active.length}/${rt.list().length}; with strikes: ${active.filter((m) => m.strikes > 0).map((m) => m.id).join(", ") || "none"}`);
console.log(`game calls made: ${[...calls.values()].reduce((a, b) => a + b, 0)} (${calls.size} distinct)`);
