/**
 * Page side of peers (hookgen/peers.ts): the game objects behind mod objects whose classes extend
 * game classes (a mod's own screen) or implement game/Java interfaces (a button callback, a lambda
 * handed to Minecraft.execute).
 *
 *   mod code `super(title)` into Screen  ->  construct(): the peer subclass is made, tied to an id
 *   the game calls an overridden method  ->  call(id, k, args): the mod's code runs (strikes, budget)
 *   mod code calls an inherited method   ->  invokeSuper(): the game's own implementation
 *
 * Mod code never gets more than before: peers only run the mod's own methods and the game's own
 * implementations of the class the mod extends; everything else still goes through the bridge.
 */
import type { Interp, PeerBridge } from "./interp.ts";
import { HandleRefs, checkedRaw, defaultRaw, gameCall, unwrapValue, wrapValue } from "./handles.ts";
import { HostError, HostRef, JLambda, JObject, PEER_NONE, parseMethodDesc } from "./values.ts";

type RawFn = (handle: number, args: unknown[]) => unknown;

export interface PeerSpec {
  key: string;
  super: string;
  interfaces: string[];
  ancestors: string[];
  /** Constructor descriptor -> (object id, raw args) -> handle. */
  ctors: Record<string, (o: number, args: unknown[]) => unknown>;
  methods: { name: string; desc: string; abstract?: boolean; js?: false; sup?: RawFn; orig?: string }[];
  fields: Record<string, { get: (self: number) => unknown; set?: (self: number, v: unknown) => void }>;
}

interface Entry {
  target: unknown;
  vm: Interp;
  spec: PeerSpec;
  /** Type the game sees it as (the game superclass, or the interface). */
  iface: string;
  handle: number;
  mask: string;
}

const dotted = (s: string) => s.replace(/\//g, ".");

/** Raw game value -> interpreter value for a primitive descriptor (objects go through wrapValue). */
function prim(desc: string, v: unknown): unknown {
  switch (desc[0]) {
    case "V":
      return undefined;
    case "Z":
      return v ? 1 : 0;
    case "I":
    case "S":
    case "B":
    case "C":
      return Number(v) | 0;
    case "F":
      return Math.fround(Number(v));
    case "D":
      return Number(v);
    default:
      return v;
  }
}

export class PeerHost implements PeerBridge {
  private readonly bySuper = new Map<string, PeerSpec[]>();
  private readonly types = new Map<string, readonly string[]>();
  private readonly index = new Map<PeerSpec, Map<string, number>>();
  private readonly entries = new Map<number, Entry>();
  private readonly byHandle = new Map<number, Entry>();
  /** Lambdas and class-library objects already handed to the game (same value, same game object). */
  private readonly made = new WeakMap<object, number>();
  private nextId = 1;
  /** Game objects to call when a mod object's method fails (setFallback): mod object -> game object, method. */
  private readonly alts = new WeakMap<object, { game: HostRef; name: string }>();

  setFallback(target: object, game: HostRef, name: string): void {
    this.alts.set(target, { game, name });
  }
  /** Runs mod code for the game (ModRuntime.runFor: strikes, budgets); the fallback is the game's own behaviour. */
  guard: (vm: Interp, where: string, run: () => unknown, fallback: () => unknown) => unknown = (_vm, _w, run) => run();

  constructor(
    readonly specs: PeerSpec[],
    readonly refs: HandleRefs,
  ) {
    refs.peers = this;
    for (const s of specs) {
      (this.bySuper.get(s.super) ?? this.bySuper.set(s.super, []).get(s.super)!).push(s);
      const idx = new Map<string, number>();
      s.methods.forEach((m, i) => {
        idx.set(m.name + m.desc, i);
        if (m.orig && !idx.has(m.name + m.orig)) idx.set(m.name + m.orig, i);
      });
      this.index.set(s, idx);
      if (s.super !== "java/lang/Object" && s.interfaces.length === 0) this.types.set(s.super, s.ancestors);
      if (s.super === "java/lang/Object" && s.interfaces.length === 1) this.types.set(s.interfaces[0], s.ancestors);
    }
  }

  /** Game classes and interfaces mod classes can extend/implement in this build. */
  keys(): string[] {
    return this.specs.map((s) => s.key);
  }

  supertypes(cls: string): readonly string[] | null {
    return this.types.get(cls) ?? null;
  }

  /** Best peer for a superclass + the game interfaces the mod class implements: all of them, fewest extra. */
  private choose(superName: string, interfaces: string[]): PeerSpec | null {
    const list = this.bySuper.get(superName);
    if (!list?.length) return null;
    let best: PeerSpec | null = null;
    let bestScore = -Infinity;
    for (const s of list) {
      const covered = interfaces.filter((i) => s.ancestors.includes(i)).length;
      const extra = s.interfaces.filter((i) => !interfaces.includes(i)).length;
      const score = covered * 100 - extra;
      if (score > bestScore) [best, bestScore] = [s, score];
    }
    return best;
  }

  private maskFor(target: unknown, spec: PeerSpec, vm: Interp): string {
    return spec.methods
      .map((m) => {
        if (m.js === false) return "0";
        if (target instanceof JObject) return vm.modImplements(target, m.name, m.desc) ? "1" : "0";
        if (target instanceof JLambda) return m.name === target.sam && parseMethodDesc(m.desc).params.length === parseMethodDesc(target.samDesc).params.length ? "1" : "0";
        return m.abstract ? "1" : "0";
      })
      .join("");
  }

  private make(target: unknown, spec: PeerSpec, vm: Interp, iface: string, desc: string, args: unknown[]): number {
    const ctor = spec.ctors[desc];
    if (!ctor) throw new HostError("UNSUPPORTED", `new ${dotted(spec.super)}${desc} from a mod subclass isn't available in this build`, `${spec.super}.<init>${desc}`);
    const o = this.nextId++;
    const e: Entry = { target, vm, spec, iface, handle: 0, mask: this.maskFor(target, spec, vm) };
    this.entries.set(o, e);
    const params = parseMethodDesc(desc).params;
    let h: number;
    try {
      const raw = args.map((a, i) => unwrapValue(this.refs, a, params[i], vm));
      h = Number(gameCall(this.refs, () => ctor(o, raw), `new ${dotted(spec.super)}${target instanceof JObject ? ` (for ${dotted(target.cls.name)})` : ""}`));
    } catch (err) {
      this.entries.delete(o);
      throw err;
    }
    if (!h) {
      this.entries.delete(o);
      throw new HostError("INTERNAL", `peer ${spec.key} wasn't created`);
    }
    e.handle = h;
    this.byHandle.set(h, e);
    this.refs.peerTargets.set(h, target);
    return h;
  }

  construct(vm: Interp, self: JObject, owner: string, desc: string, args: unknown[]): HostRef {
    const { interfaces } = vm.gameSupertypes(self.cls);
    const spec = this.choose(owner, interfaces);
    if (!spec) throw new HostError("UNSUPPORTED", `mod class ${dotted(self.cls.name)} extends ${dotted(owner)}, which this build can't subclass live`, `${owner}.<init>${desc}`);
    const h = this.make(self, spec, vm, owner, desc, args);
    return this.refs.ref(owner, h)!;
  }

  hostOf(vm: Interp, self: JObject): HostRef | null {
    if (self.host) return self.host;
    const { superName, interfaces } = vm.gameSupertypes(self.cls);
    if (superName || !interfaces.length) return null;
    const spec = this.choose("java/lang/Object", interfaces);
    if (!spec || !interfaces.some((i) => spec.ancestors.includes(i))) return null;
    const own = (self.cls.vm as Interp | undefined) ?? vm;
    const h = this.make(self, spec, own, interfaces[0], "()V", []);
    self.host = this.refs.ref(interfaces[0], h);
    return self.host;
  }

  /** Handle for a mod value the game receives as `type` (a lambda for Button.OnPress, a mod widget...), or 0. */
  handleFor(v: unknown, type: string, vm: Interp | undefined): number {
    if (v instanceof JObject) {
      const own = (v.cls.vm as Interp | undefined) ?? vm;
      if (!own) return 0;
      const h = v.host ?? this.hostOf(own, v);
      if (h) return h.handle as number;
      let spec = this.choose("java/lang/Object", [type]);
      if (!spec || !spec.interfaces.includes(type)) spec = vm && !vm.gameSupertypes(v.cls).superName ? this.plain() : null;
      if (!spec) return 0;
      const n = this.make(v, spec, own, spec.interfaces[0] ?? "java/lang/Object", "()V", []);
      v.host = this.refs.ref(spec.interfaces[0] ?? "java/lang/Object", n);
      return n;
    }
    if (typeof v !== "object" || v === null) return 0;
    const cached = this.made.get(v);
    if (cached) return cached;
    const own = (v instanceof JLambda ? (v.vm as Interp | undefined) : undefined) ?? vm;
    if (!own) return 0;
    let spec = this.choose("java/lang/Object", [type]);
    if ((!spec || !spec.ancestors.includes(type)) && v instanceof JLambda) spec = this.choose("java/lang/Object", [v.iface]);
    if (!spec || !(spec.ancestors.includes(type) || type === "java/lang/Object")) spec = this.plain();
    if (!spec) return 0;
    const n = this.make(v, spec, own, spec.interfaces[0] ?? type, "()V", []);
    this.made.set(v, n);
    return n;
  }

  /** The plain peer (java/lang/Object, no interfaces): the game can store a mod value and hand it back. */
  private plain(): PeerSpec | null {
    return this.bySuper.get("java/lang/Object")?.find((s) => s.interfaces.length === 0) ?? null;
  }

  mask(o: number): string {
    return this.entries.get(o)?.mask ?? "";
  }

  /** The game called method k of the peer with object id o. Raw values in and out. */
  call(o: number, k: number, raw: unknown[]): unknown {
    const e = this.entries.get(o);
    const m = e?.spec.methods[k];
    if (!e || !m) return 0;
    const sig = parseMethodDesc(m.desc);
    // Fallback: the game's own method, else null/0/false (as raw values the generated code reads).
    const alt = e.target && typeof e.target === "object" ? this.alts.get(e.target) : undefined;
    const fallback = () => {
      if (m.sup) return m.sup(e.handle, raw);
      if (alt && alt.name === m.name) {
        // The game's own provider this mod object replaced: a working value instead of null.
        try {
          const args = raw.map((v, i) => wrapValue(this.refs, sig.params[i], v));
          const r = e.vm.invokeGame(e.iface, m.name, m.desc, alt.game, args);
          return sig.ret === "V" ? 0 : checkedRaw(sig.ret, unwrapValue(this.refs, r, sig.ret, e.vm), r);
        } catch {
          // The game's own provider isn't reachable in this build: as before, the default value.
        }
      }
      return sig.ret === "V" ? 0 : defaultRaw(sig.ret);
    };
    return this.guard(
      e.vm,
      `${dotted(e.iface)}.${m.name}`,
      () => {
        const args = raw.map((v, i) => wrapValue(this.refs, sig.params[i], v));
        const r = e.vm.peerInvoke(e.target, e.iface, m.name, m.desc, args);
        // Checked: anything but a handle/number/string here would read as garbage or trap in the game.
        return sig.ret === "V" ? 0 : checkedRaw(sig.ret, unwrapValue(this.refs, r, sig.ret, e.vm), r);
      },
      fallback,
    );
  }

  private entryOf(self: JObject): Entry | null {
    const h = self.host?.handle;
    return typeof h === "number" ? (this.byHandle.get(h) ?? null) : null;
  }

  invokeSuper(vm: Interp, self: JObject, name: string, desc: string, args: unknown[]): unknown {
    const e = this.entryOf(self);
    if (!e) return PEER_NONE;
    const i = this.index.get(e.spec)!.get(name + desc);
    const m = i === undefined ? undefined : e.spec.methods[i];
    if (!m?.sup) return PEER_NONE;
    const sig = parseMethodDesc(m.desc);
    const raw = args.map((a, j) => unwrapValue(this.refs, a, sig.params[j], vm));
    const sup = m.sup;
    const r = gameCall(this.refs, () => sup(e.handle, raw), `${dotted(e.spec.super)}.${name} (super)`);
    return sig.ret.length === 1 ? prim(sig.ret, r) : wrapValue(this.refs, sig.ret, r);
  }

  getField(_vm: Interp, self: JObject, name: string, desc: string): unknown {
    const e = this.entryOf(self);
    const f = e?.spec.fields[`${name}:${desc}`];
    if (!e || !f) return PEER_NONE;
    const r = gameCall(this.refs, () => f.get(e.handle));
    return desc.length === 1 ? prim(desc, r) : wrapValue(this.refs, desc, r);
  }

  setField(vm: Interp, self: JObject, name: string, desc: string, value: unknown): boolean {
    const e = this.entryOf(self);
    const f = e?.spec.fields[`${name}:${desc}`];
    if (!e || !f?.set) return false;
    const raw = unwrapValue(this.refs, value, desc, vm);
    const set = f.set;
    gameCall(this.refs, () => set(e.handle, raw));
    return true;
  }

  /** Live peers (for stats). */
  count(): number {
    return this.entries.size;
  }
}
