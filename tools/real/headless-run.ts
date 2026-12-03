/**
 * Headless smoke run: loads real mod jars into the page runtime with a permissive stand-in for the
 * game (every game call answers a plausible dummy: 0, "", or a stand-in object of the declared
 * type), runs their entrypoints, opens their settings screens and client-command registration, and
 * prints each mod's state and errors. No game, no rendering: game calls do nothing. What it catches
 * is the runtime side: class library gaps, Kotlin start-up, reflection and config libraries,
 * ServiceLoader, mixin plugins, handler shapes. Minutes instead of a full client build.
 *
 *   npx tsx tools/real/headless-run.ts <jar dir> <hooktable.json> [bridge.json]
 *
 * With bridge.json, mod classes extending game classes the build has peers for (screens, widgets)
 * get stand-in peers, so their constructors run (config screens get built) as in the real client.
 *
 * Mod jars are third-party data: they run only inside the interpreter, as in the browser.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { ModRuntime } from "../../src/runtime/runtime.ts";
import type { Bridge, Interp, PeerBridge } from "../../src/runtime/interp.ts";
import type { BridgeJson } from "../../src/hookgen/hookgen.ts";
import { callShape, type HookTable } from "../../src/runtime/hooktable.ts";
import { HostError, HostRef, type JObject, parseMethodDesc } from "../../src/runtime/values.ts";

const [dir, tablePath, bridgePath] = process.argv.slice(2);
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

// Stand-in peers: only for game classes the build compiled a peer for (as in the real client).
const peerJson = bridgePath ? ((JSON.parse(readFileSync(bridgePath, "utf8")) as BridgeJson).peers ?? {}) : null;
if (peerJson) {
  const supers = new Set(Object.values(peerJson).map((p) => p.super));
  const ifaces = new Set(Object.values(peerJson).flatMap((p) => p.interfaces));
  const ancestors = new Map<string, string[]>();
  for (const p of Object.values(peerJson)) for (const t of [p.super, ...p.interfaces]) if (!ancestors.has(t)) ancestors.set(t, p.ancestors);
  const peer: PeerBridge = {
    construct(_vm: Interp, self: JObject, owner: string, desc: string) {
      if (!supers.has(owner)) throw new HostError("UNSUPPORTED", `mod class ${self.cls.name} extends ${owner}, which this build can't subclass live`, `${owner}.<init>${desc}`);
      return new HostRef(owner, `p${next}`, next++);
    },
    hostOf(vm: Interp, self: JObject) {
      if (self.host) return self.host;
      const { superName, interfaces } = vm.gameSupertypes(self.cls);
      if (superName || !interfaces.some((i) => ifaces.has(i))) return null;
      self.host = new HostRef(interfaces[0], `p${next}`, next++);
      return self.host;
    },
    invokeSuper(_vm: Interp, _self: JObject, name: string, desc: string) {
      count(`super ${name}`);
      return stand(parseMethodDesc(desc).ret);
    },
    getField(_vm: Interp, _self: JObject, _name: string, desc: string) {
      return stand(desc);
    },
    setField() {
      return true;
    },
    supertypes(cls: string) {
      return ancestors.get(cls) ?? null;
    },
  };
  bridge.peer = peer;
}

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
// One batch, as the page imports several files (and as Fabric starts): entrypoints after all are in.
try {
  const infos = await rt.addJars(jars.map((f) => ({ bytes: new Uint8Array(readFileSync(join(dir, f))), fileName: f })));
  infos.forEach((info, k) => console.log(`load ${jars[k]}: ${info.id} ${info.verdict} ${info.status}${info.reason ? ` (${info.reason.slice(0, 200)})` : ""}`));
} catch (e) {
  console.log(`load: threw ${(e as Error).message}`);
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

// Every bound hook, a few times, with stand-in arguments: handlers run (render, tick, tooltips...).
// Errors from here can come from the stand-in values themselves (a real game passes real ones).
const before = new Map(rt.list().map((m) => [m.id, m.errors.length]));
const hookErrors: string[] = [];
for (let round = 0; round < 3; round++) {
  for (const h of table.hooks) {
    if (!rt.isHookActive(h.id)) continue;
    const sig = parseMethodDesc(h.method.slice(h.method.indexOf("(")));
    const self = h.static ? null : (stand(`L${h.owner};`) as HostRef);
    const args = sig.params.map(stand);
    try {
      if (h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL") rt.fire(h.id, self, args, h.at === "HEAD" ? undefined : stand(sig.ret));
      else if (h.at === "INVOKE" || h.at === "FIELD" || h.at === "NEW") {
        const t = callShape(h);
        const ts = parseMethodDesc(t.desc);
        rt.fireCall(h.id, self, t.static ? null : stand(`L${t.owner};`), ts.params.map(stand), args, () => stand(ts.ret), Array.isArray(h.locals) ? h.locals.map((l) => stand(l.desc)) : []);
      } else if (h.at === "CONSTANT" || h.at === "ARG" || h.at === "STORE" || h.at === "LOAD") rt.fireConst(h.id, self, h.at === "ARG" ? stand(sig.params[h.param ?? 0]) : 0, args);
      else if (h.at === "METHOD") rt.fireMethod(h.id, self, args, () => stand(sig.ret));
    } catch (e) {
      hookErrors.push(`hook ${h.id} ${h.owner}.${h.method}: ${(e as Error).message}`);
    }
  }
}
console.log(`\nfired ${table.hooks.filter((h) => rt.isHookActive(h.id)).length} active hooks x3 (stand-in arguments)`);
for (const e of hookErrors.slice(0, 20)) console.log(`  engine: ${e.slice(0, 300)}`);
for (const m of rt.list()) {
  const fresh = m.errors.length - (before.get(m.id) ?? 0);
  if (fresh > 0) console.log(`  ${m.id}: ${fresh} new error(s) in handlers`);
}

console.log("\n== mods");
for (const m of rt.list()) {
  const full = m.reason.startsWith("failed to load") || m.status === "disabled";
  console.log(`${m.id}: ${m.status} ${m.verdict} strikes=${m.strikes} hooks=${m.hooks.length}${m.reason ? ` — ${full ? m.reason : m.reason.slice(0, 160)}` : ""}`);
  for (const e of m.errors.slice(-5)) console.log(`    ${e.code} ${e.where}: ${e.message.slice(0, 400)}`);
  for (const l of m.log.filter((x) => /^engine:|^getEnumConstants/.test(x)).slice(0, 6)) console.log(`    diag: ${l.slice(0, 240)}`);
  const own = m.id.startsWith("livemods_");
  for (const l of own ? m.log : m.log.filter((x) => !/^\[/.test(x)).slice(-4)) console.log(`    log: ${l.slice(0, 200)}`);
}
const active = rt.list().filter((m) => m.status === "active");
console.log(`\nactive ${active.length}/${rt.list().length}; with strikes: ${active.filter((m) => m.strikes > 0).map((m) => m.id).join(", ") || "none"}`);
console.log(`game calls made: ${[...calls.values()].reduce((a, b) => a + b, 0)} (${calls.size} distinct)`);
