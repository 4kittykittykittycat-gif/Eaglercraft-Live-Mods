/**
 * Live weaving B8 (docs/TASKS-90.md): a mixin whose target has no hook compiled into this build is woven
 * into the game method's own bytecode at load time, and the game's method is routed to the woven copy.
 *
 *   1. sites(): the target class's bytes (shipped with the client, game-classes.bin), the methods the
 *      selector names, and a hook declaration per site (HEAD / RETURN / TAIL, each matching call for
 *      INVOKE) with an id of its own. The runtime binds the mod's handlers to them as to compiled hooks.
 *   2. weave(): HEAD/RETURN/TAIL and call sites go into a copy of the method's code as WEAVE actions
 *      that call the runtime's fire / fireCall (src/weave/sites.ts), so every injector behaves as with a
 *      compiled hook. The copy runs in the interpreter against a detached class record: the method's own
 *      class and every other game class resolve through the game bridge (export-all), as mod code does.
 *   3. The build's redirect slot for that method (LM_REDIRECT=1) is switched on: from then on the game
 *      hands every call of the method to run(), which runs the woven copy.
 *
 * What can't work live is refused at weave time with a reason (the part stays off, as before): no
 * redirect slot (the method was inlined), a method that can pause the game, a super call, a lambda, a
 * game member the bridge doesn't have. A woven copy that fails while running lets the game's own method
 * run that call; after a few failures the slot goes off for good.
 */
import { ACC, parseClass, type ClassFile, type Member } from "../classfile.ts";
import { hookPositionFor, matchHooks, reallyPauses, type HookDecl, type HookTable } from "../runtime/hooktable.ts";
import type { AtSpec, Injector, Selector } from "../mixin.ts";
import { parseMethodDesc, type RClass } from "../runtime/values.ts";
import { decode, type WeaveAction, type WovenCode } from "./code.ts";
import { HOOKS_CLASS, compiledHookOf, varAnchors, weaveVars, type VarAt, constantsOf, fieldAccesses, localAccesses, newSites, weaveArgs, weaveCalls, weaveCompiled, weaveConstants, weaveFields, weaveHeadReturn, weaveLocals, weaveNews, type CallApi, type CallSite, type CompiledCalls, type CompiledHook, type FieldSite, type FireApi, type HeadReturnSite } from "./sites.ts";

export interface LiveGame {
  /** A game class's bytes as shipped with the client (game-classes.bin), or null. */
  classBytes(owner: string): Promise<Uint8Array | null>;
  /** Switches the build's redirect slot for owner.method on or off; false when there is none. */
  redirect(owner: string, method: string, on: boolean): boolean;
}

/** What the weaver needs from the runtime. */
export interface LiveHost extends FireApi {
  game: LiveGame;
  table: HookTable;
  addHooks(decls: HookDecl[]): void;
  fireCall: CallApi["fireCall"];
  /** A whole method (@Overwrite, @WrapMethod): the handlers around original. */
  fireMethod(id: number, self: unknown, args: unknown[], original: (args: unknown[]) => unknown): unknown;
  /** A parameter at entry (@ModifyVariable at HEAD): its new value. */
  fireArg(id: number, self: unknown, value: unknown, enclosing: unknown[]): unknown;
  /** A constant (@ModifyConstant, @ModifyExpressionValue on a constant): its new value. */
  fireConst(id: number, self: unknown, value: unknown, enclosing: unknown[], locals: unknown[]): unknown;
  /** Whether a class is the game's (its members go through the bridge). */
  isGame(owner: string): boolean;
  /** Whether the build's bridge has this game member ("name(desc)" or "name:desc"). */
  knows(owner: string, member: string): boolean;
  /** The interpreter that runs woven game code. */
  vm(): LiveVm;
  log(text: string): void;
  /** A woven method kept failing: its slot is off; the hooks on it no longer fire. */
  broken(hookIds: number[], why: string): void;
}

export interface LiveVm {
  runDetached(rc: RClass, m: Member, self: unknown, args: unknown[]): unknown;
  invokeStatic(owner: string, name: string, desc: string, args: unknown[]): unknown;
  invokeVirtual(owner: string, name: string, desc: string, self: unknown, args: unknown[]): unknown;
  getGameField(owner: string, name: string, desc: string, self: unknown): unknown;
  setGameField(owner: string, name: string, desc: string, self: unknown, value: unknown): void;
  newObjectLive(owner: string, desc: string, args: unknown[]): unknown;
  /** A game class's lambda body ("owner.lambda$x(desc)") run here from its bytecode, not through the bridge. */
  setLiveBody?(key: string, rc: RClass, m: Member): void;
}

interface LiveMethod {
  owner: string;
  member: Member;
  cf: ClassFile;
  isStatic: boolean;
  /** Hooks woven into the running copy. */
  decls: HookDecl[];
  /** Hooks asked for since, woven at the next weave(). */
  pending: HookDecl[];
  slot?: HookDecl;
  rc?: RClass;
  woven?: Member;
  failures: number;
  refused?: string | null;
  /** The game class's lambda bodies the method uses that run from bytecode (not in the bridge). */
  bodies?: Member[];
  /** A hooked body's compiled method hooks (ARG, HEAD, RETURN/TAIL): run around the woven copy. */
  around?: HookDecl[];
}

/** Positions woven live (more come with the other sites: ARG, CONSTANT, FIELD...). */
const LIVE_AT = new Set(["HEAD", "RETURN", "TAIL", "INVOKE", "METHOD", "FIELD", "ARG", "CONSTANT", "STORE", "LOAD", "NEW", "VAR"]);
const FAILURES_TO_STOP = 3;
/**
 * Woven copies running inside woven copies (a recursive game method, or one calling another woven one):
 * each level is the interpreter on top of the game on top of the interpreter, several JS frames a Java
 * call. Past this depth the game's own method takes the call (before the copy starts: nothing half-done),
 * so a deep recursion (world creation's codecs, worldgen) can't overflow the browser's stack
 * (run 48331714590: "Maximum call stack size exceeded" creating a world, every shard).
 */
export const MAX_WOVEN_DEPTH = 6;
export const LIVE_ID_BASE = 5_000_000;
const INVOKES: Record<number, boolean> = { 0xb6: false, 0xb7: false, 0xb8: true, 0xb9: false };

export function detachedClass(cf: ClassFile): RClass {
  return {
    name: cf.name,
    superName: cf.superName,
    interfaces: cf.interfaces,
    cf,
    isInterface: (cf.access & ACC.INTERFACE) !== 0,
    methods: new Map(),
    fieldDescs: new Map(),
    statics: new Map(),
    init: 2,
    cpCache: new Map(),
  };
}

const key = (owner: string, method: string) => `${owner}.${method}`;

/** Thrown to hand a call back to the game's own method (MAX_WOVEN_DEPTH). */
export class LiveTooDeep extends Error {
  constructor() {
    super(`live weaving: woven copies nested deeper than ${MAX_WOVEN_DEPTH}; the game's own method takes this call`);
  }
}

export class LiveWeaver {
  private readonly classes = new Map<string, Promise<ClassFile | null>>();
  private readonly decls = new Map<string, HookDecl>();
  private readonly methods = new Map<string, LiveMethod>();
  private readonly bySlot = new Map<number, LiveMethod>();
  /** A game class and the classes and interfaces above it (resolved: see lineage()). */
  private readonly lineages = new Map<string, string[]>();
  private nextId = LIVE_ID_BASE;
  private depth = 0;
  /** Calls handed back to the game's own method because woven copies were nested too deep. */
  tooDeep = 0;
  /** Refuse every method the build marks as suspending (the old rule), not only those that really pause. */
  strictPause = false;

  constructor(private readonly host: LiveHost) {}

  /**
   * The body to weave for a game method. A method the build hooked is a stub calling Hooks.m<k>, its
   * body renamed name$vanilla<index> (src/hookgen/hookgen.ts): the sites are in that body, and its own redirect
   * slot routes the stub's call of it to the woven copy (the compiled HEAD/TAIL hooks still run around it).
   */
  private bodyOf(cf: ClassFile, m: Member): Member {
    // hookgen names it name$vanilla<index> (one per hooked override: Player.tick$vanilla3, LivingEntity.tick$vanilla7).
    const pre = `${m.name}$vanilla`;
    const v = cf.methods.find((x) => x.name.startsWith(pre) && /^\d*$/.test(x.name.slice(pre.length)) && x.desc === m.desc && x.code);
    return v ?? m;
  }

  private compiledById: Map<number, HookDecl> | null = null;
  /** compiledHook by name only (the helper's descriptor from the class's own references to it). */
  private readonly compiledByName = new Map<string, CompiledHook | null>();
  private compiledHookByName(cf: ClassFile, name: string): CompiledHook | null {
    const k = `${cf.name}.${name}`;
    if (this.compiledByName.has(k)) return this.compiledByName.get(k)!;
    let found: CompiledHook | null = null;
    for (const m of cf.methods) for (const r of m.code?.refs ?? []) if (!found && r.op === "invoke" && r.owner === HOOKS_CLASS && r.name === name) found = this.compiledHook(r.owner, r.name, r.desc);
    this.compiledByName.set(k, found);
    return found;
  }
  /** A call to Hooks.c<id> / Hooks.k<id> in a hooked body, as the hook table declares it. */
  private compiledHook(owner: string, name: string, desc: string): CompiledHook | null {
    if (owner !== HOOKS_CLASS) return null;
    const mm = /^([ck])(\d+)$/.exec(name);
    if (!mm) return null;
    this.compiledById ??= new Map(this.host.table.hooks.map((h) => [h.id, h]));
    const d = this.compiledById.get(Number(mm[2]));
    return d ? compiledHookOf(mm[1] as "c" | "k", d as Parameters<typeof compiledHookOf>[1], desc) : null;
  }

  private classFile(owner: string): Promise<ClassFile | null> {
    let p = this.classes.get(owner);
    if (!p) {
      p = this.host.game.classBytes(owner).then((b) => {
        if (!b) return null;
        try {
          return parseClass(b);
        } catch (e) {
          this.host.log(`live weaving: ${owner} doesn't parse (${(e as Error).message})`);
          return null;
        }
      });
      this.classes.set(owner, p);
    }
    return p;
  }

  /**
   * Hook declarations for one injector on a game class with no compiled hook: new ones (or the ones
   * another mod's injector made for the same sites), already in the runtime's table. A reason instead
   * when this can't be woven live.
   */
  async sites(target: string, sel: Selector, inj: Injector, at: AtSpec | null): Promise<{ hooks: HookDecl[]; keys: string[] } | { reason: string }> {
    const pos = hookPositionFor(inj.kind, at);
    if (!pos) return { reason: "no hook in this build" };
    if (!LIVE_AT.has(pos)) return { reason: `no hook in this build (${pos} sites aren't woven live yet)` };
    if (pos === "INVOKE" && at?.value === "INVOKE_STRING") return { reason: "no hook in this build (INVOKE_STRING isn't woven live yet)" };
    const cf = await this.classFile(target);
    if (!cf) return { reason: "no hook in this build, and the game class isn't shipped for live weaving" };
    // Constructors too (B9): their body is woven like a method's; super(...) runs through "#direct".
    const cands = cf.methods.filter((m) => m.name === sel.name && (!sel.desc || m.desc === sel.desc) && m.code && m.name !== "<clinit>");
    if (!cands.length) return { reason: sel.name === "<clinit>" ? "no hook in this build (static initializers aren't woven live yet)" : "no hook in this build, and no such method in the game class" };
    const made: HookDecl[] = [];
    const mine: HookDecl[] = [];
    const want = (d: Omit<HookDecl, "id">) => {
      const k = `${d.owner}.${d.method}@${d.at}${d.varAt ? `:${d.varAt}` : ""}|${d.target ?? ""}|${d.fieldOp ?? ""}|${d.ordinal ?? ""}|${d.param ?? ""}|${d.constant ? JSON.stringify(d.constant) : ""}|${d.local ? `${d.local.slot}:${d.local.desc}:${d.local.name}` : ""}|${d.localOrdinal ?? ""}`;
      let h = this.decls.get(k);
      if (!h) {
        h = { id: this.nextId++, ...d, live: true };
        this.decls.set(k, h);
        made.push(h);
      }
      mine.push(h);
    };
    // The method's local variables in scope at a bytecode position (the official class's own table, so
    // @Local and locals capture see what Mixin would): slot order. None without a table.
    const localsAt = (m: Member, pc: number) => {
      const vars = (m.code!.locals ?? []).filter((v) => v.start <= pc && pc < v.start + v.length).sort((a, b) => a.slot - b.slot);
      return vars.length ? { locals: vars.map((v) => ({ slot: v.slot, desc: v.desc, name: v.name })) } : {};
    };
    for (const official of cands) {
      // Sites come from the method's real body (name$vanilla when the build hooked it); the declaration
      // keeps the official name, which mods' selectors match.
      const m = this.bodyOf(cf, official);
      const isStatic = (m.access & ACC.STATIC) !== 0;
      const ret = parseMethodDesc(m.desc).ret;
      const base = { owner: target, method: official.name + official.desc, ...(isStatic ? { static: true } : {}) };
      if (pos === "INVOKE") {
        const seen = new Map<string, number>();
        const code = m.code!.bytes;
        for (const x of decode(code)) {
          if (!(x.op in INVOKES)) continue;
          const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
          const ch = this.compiledHook(ref.owner, ref.name, ref.desc);
          if (ref.owner === HOOKS_CLASS && !ch?.callTarget) continue;
          const t = ch?.callTarget ?? `L${ref.owner};${ref.name}${ref.desc}`;
          if (ch) {
            const ordinal = seen.get(t) ?? 0;
            seen.set(t, ordinal + 1);
            want({ ...base, at: "INVOKE", target: t, ordinal, ...(ch.targetStatic ? { targetStatic: true } : {}), ...localsAt(m, x.pc) });
            continue;
          }
          const ordinal = seen.get(t) ?? 0;
          seen.set(t, ordinal + 1);
          if (ref.name === "<init>") continue;
          want({ ...base, at: "INVOKE", target: t, ordinal, ...(INVOKES[x.op] ? { targetStatic: true } : {}), ...localsAt(m, x.pc) });
        }
      } else if (pos === "FIELD") {
        for (const a of fieldAccesses(cf, m.code!.bytes)) want({ ...base, at: "FIELD", target: a.target, fieldOp: a.op, ordinal: a.ordinal, ...(a.static ? { targetStatic: true } : {}), ...localsAt(m, a.pc) });
      } else if (pos === "METHOD") want({ ...base, at: "METHOD" });
      else if (pos === "ARG") parseMethodDesc(m.desc).params.forEach((_, i) => want({ ...base, at: "ARG", param: i }));
      else if (pos === "CONSTANT") for (const c of constantsOf(cf.cp, m.code!.bytes)) want({ ...base, at: "CONSTANT", constant: c.constant, ordinal: c.ordinal });
      else if (pos === "NEW") for (const n of newSites(cf, m.code!.bytes)) want({ ...base, at: "NEW", target: n.target, ordinal: n.ordinal, ...localsAt(m, n.pc) });
      else if (pos === "VAR") {
        // @ModifyVariable at a call / the store after it / a field access / a return: each local in scope
        // there, by slot, name and ordinal among its type (the implicit pick needs the only one of its type).
        const v = at!.value as VarAt;
        for (const a of varAnchors(cf, m.code!.bytes, v, (o, n) => (o === HOOKS_CLASS ? (this.compiledHookByName(cf, n)?.callTarget ?? null) : null))) {
          const inScope = (m.code!.locals ?? []).filter((l) => l.start <= a.scopeAt && a.scopeAt < l.start + l.length && (isStatic || l.slot !== 0)).sort((x, y) => x.slot - y.slot);
          for (const l of inScope) {
            const same = inScope.filter((o) => o.desc === l.desc);
            const site = { ...base, at: "VAR" as const, varAt: v, ...(a.target ? { target: a.target } : {}), ...(a.fieldOp ? { fieldOp: a.fieldOp } : {}), ...(a.targetStatic ? { targetStatic: true } : {}), ordinal: a.ordinal, local: { slot: l.slot, desc: l.desc, name: l.name } };
            want({ ...site, localOrdinal: same.indexOf(l) });
            if (same.length === 1) want(site);
          }
        }
      } else if (pos === "STORE" || pos === "LOAD") {
        // The variable as Mixin picks it: by slot, name, or ordinal among the locals of its type (the
        // implicit pick, no index/name/ordinal, needs the only one of its type: localOrdinal unset).
        for (const a of localAccesses(m.code!)) {
          if (a.op !== pos) continue;
          const local = { slot: a.slot, desc: a.desc, name: a.name };
          want({ ...base, at: pos, local, localOrdinal: a.typeIndex, ordinal: a.ordinal });
          if (a.typeCount === 1) want({ ...base, at: pos, local, ordinal: a.ordinal });
        }
      }
      else want({ ...base, at: pos, cancellable: true, ...(pos !== "HEAD" && ret !== "V" ? { modifyReturn: true } : {}) });
    }
    const hooks = matchHooks(mine, target, sel, inj, at);
    // Only the sites this injector binds to get woven: the others made for the scan stay unused.
    const used = new Set(hooks.map((h) => h.id));
    for (const h of made) if (!used.has(h.id)) for (const [k, v] of this.decls) if (v === h) this.decls.delete(k);
    if (!hooks.length) {
      // What was asked and what the method has, so a run's log says why (docs/BLOCKERS-PLAN.md #1).
      const asked = [pos, at?.target ? `target ${at.target.raw}` : "", at?.ordinal !== undefined ? `ordinal ${at.ordinal}` : "", sel.desc ? `desc ${sel.desc}` : ""].filter(Boolean).join(", ");
      const has = cands.length > 1 ? `${cands.length} overloads` : `${cands[0].desc}`;
      const near = pos === "INVOKE" || pos === "FIELD" ? `; calls/fields of that name: ${mine.filter((h) => at?.target && h.target && h.target.split(/[;(:]/)[1] === at.target.name).map((h) => h.target).filter((t, i, a) => a.indexOf(t) === i).slice(0, 3).join(" ") || "none"}` : "";
      return { reason: `no hook in this build, and no matching site in the game method (asked ${asked}; method ${has}; ${mine.length} site(s) seen${near})`.slice(0, 400) };
    }
    this.host.addHooks(made.filter((h) => used.has(h.id)));
    const keys = new Set<string>();
    for (const h of hooks) {
      const k = key(h.owner, h.method);
      let rec = this.methods.get(k);
      if (!rec) {
        const member = this.bodyOf(cf, cf.methods.find((m) => m.name + m.desc === h.method)!);
        rec = { owner: target, member, cf, isStatic: (member.access & ACC.STATIC) !== 0, decls: [], pending: [], failures: 0 };
        this.methods.set(k, rec);
      }
      if (!rec.decls.includes(h) && !rec.pending.includes(h)) rec.pending.push(h);
      keys.add(k);
    }
    return { hooks, keys: [...keys] };
  }

  /** owner and every game class or interface above it, from the shipped class bytes. */
  private async lineage(owner: string): Promise<string[]> {
    const done = this.lineages.get(owner);
    if (done) return done;
    const out: string[] = [];
    const queue = [owner];
    while (queue.length) {
      const n = queue.shift()!;
      if (out.includes(n) || !this.host.isGame(n)) continue;
      out.push(n);
      const cf = await this.classFile(n);
      if (cf) queue.push(...(cf.superName ? [cf.superName] : []), ...cf.interfaces);
    }
    this.lineages.set(owner, out);
    return out;
  }

  /** Whether the bridge has a member through the class or one above it (javac names the class it was reached through). */
  private reachable(owner: string, member: string): boolean {
    if (this.host.knows(owner, member)) return true;
    if (member.startsWith("<init>")) return false;
    return (this.lineages.get(owner) ?? []).some((o) => o !== owner && this.host.knows(o, member));
  }

  /** Hook ids asked for on a method and not woven yet (dropped by a failed weave()). */
  pendingIds(k: string): number[] {
    return this.methods.get(k)?.pending.map((h) => h.id) ?? [];
  }

  /**
   * Weaves a method's hooks (those woven before and those asked for since) into a fresh copy of its code
   * and routes the game's method to it. On failure the running copy stays as it was; the reason.
   */
  async weave(k: string): Promise<string | null> {
    const rec = this.methods.get(k);
    if (!rec) return "nothing to weave";
    if (!rec.pending.length) return null;
    // The classes above every game class the method reaches: members are checked through them.
    await this.lineage(rec.owner);
    for (const r of rec.member.code!.refs) if ((r.op === "invoke" || r.op === "field") && this.host.isGame(r.owner)) await this.lineage(r.owner);
    const fail = (why: string) => {
      rec.pending = [];
      return why;
    };
    // A hooked body (name$vanilla): the build's slot carries the method's official name, and sits on the
    // hook stub (which runs the compiled HEAD/RETURN hooks around the body): run() does that part itself.
    const official = rec.member.name.replace(/\$vanilla\d*$/, "");
    rec.slot ??= this.host.table.hooks.find((h) => h.at === "REDIRECT" && h.owner === rec.owner && (h.method === rec.member.name + rec.member.desc || h.method === official + rec.member.desc));
    if (rec.slot && official !== rec.member.name && rec.around === undefined) {
      rec.around = this.host.table.hooks.filter((h) => h.owner === rec.owner && h.method === official + rec.member.desc && !(h as { woven?: boolean }).woven && (h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL" || h.at === "ARG"));
    }
    if (!rec.slot) return fail("the game method has no redirect slot in this build (inlined into its callers, or the build has none)");
    if ((rec.slot as { suspends?: boolean }).suspends && (this.strictPause || reallyPauses(rec.owner, rec.slot.method))) return fail("the game method can pause the game (it waits for the browser), so it can't run from the page");
    if (rec.refused === undefined) rec.refused = this.check(rec);
    if (rec.refused) return fail(rec.refused);
    const all = [...rec.decls, ...rec.pending];
    let woven: Member & WovenCode;
    try {
      woven = this.build(rec, all);
    } catch (e) {
      return fail(`the game method's code can't be woven (${(e as Error).message})`);
    }
    if (!rec.woven && !this.host.game.redirect(rec.owner, rec.slot.method, true)) return fail("the build's redirect slot can't be switched on");
    rec.rc ??= detachedClass(rec.cf);
    for (const b of rec.bodies ?? []) this.host.vm().setLiveBody?.(`${rec.owner}.${b.name}${b.desc}`, rec.rc, b);
    rec.woven = woven;
    rec.decls = all;
    rec.pending = [];
    this.bySlot.set(rec.slot.id, rec);
    this.host.log(`live weaving: ${rec.owner.replace(/\//g, ".")}.${rec.member.name} runs woven (${all.length} site(s))`);
    return null;
  }

  /** What in the method's code can't run from the page; null if all of it can. */
  private check(rec: LiveMethod, depth = 0): string | null {
    // invokedynamic: string concatenation, and lambdas / method references whose target the bridge
    // reaches (a lambda body is a private method of the game class, bridged by export-all). The
    // interpreter makes the lambda; handed to the game, it becomes a game object as mods' lambdas do.
    const code = rec.member.code!.bytes;
    for (const x of decode(code)) {
      if (x.op !== 0xba) continue;
      const e = rec.cf.cp.entry((code[x.pc + 1] << 8) | code[x.pc + 2]);
      const bsm = e.tag === 18 ? rec.cf.bootstrapMethods[e.bsm] : undefined;
      const owner = bsm?.method?.owner;
      if (owner === "java/lang/invoke/StringConcatFactory") continue;
      // Pattern-matching / enum switches: the interpreter matches game objects too (isA, Enum.name).
      if (owner === "java/lang/runtime/SwitchBootstraps" && (bsm?.method?.name === "typeSwitch" || bsm?.method?.name === "enumSwitch")) continue;
      if (owner !== "java/lang/invoke/LambdaMetafactory" || !bsm) return `it uses invokedynamic (${owner ?? "unknown bootstrap"}), not run live yet`;
      const impl = rec.cf.cp.methodHandle(bsm.args[1]);
      if (this.host.isGame(impl.owner) && !this.reachable(impl.owner, impl.name + impl.desc)) {
        // The method's own lambda body (a synthetic method of the same class): run from its bytecode in
        // the interpreter, when that code can run from the page too (checked as the method is).
        // A lambda$ body, or a private/static method a method reference names (no override to dispatch to).
        const found = impl.owner === rec.owner && this.host.vm().setLiveBody ? rec.cf.methods.find((x) => x.name === impl.name && x.desc === impl.desc && x.code) : undefined;
        const body = found && (impl.name.startsWith("lambda$") || (found.access & (ACC.PRIVATE | ACC.STATIC)) !== 0) ? found : undefined;
        if (body) rec.bodies ??= [];
        const why = body && depth < 4 ? (rec.bodies!.includes(body) ? null : this.check({ ...rec, member: body }, depth + 1)) : "no body";
        if (body && why === null) {
          if (!rec.bodies!.includes(body)) rec.bodies!.push(body);
          continue;
        }
        return `its lambda or method reference ${impl.owner.replace(/\//g, ".")}.${impl.name} isn't in the build's bridge${body ? ` (its body: ${why})` : ""}`;
      }
    }
    for (const r of rec.member.code!.refs) {
      if (r.op !== "invoke" && r.op !== "field") continue;
      // A hook the build compiled into this body: run through the runtime (weaveCompiled); its own
      // call/field/new must be reachable as the original.
      if (r.op === "invoke" && r.owner === HOOKS_CLASS) {
        const h = this.compiledHook(r.owner, r.name, r.desc);
        if (!h) return `it has a compiled hook (${r.name}) that can't run from the page`;
        if (h.kind === "c" && h.owner && this.host.isGame(h.owner)) {
          const mem = h.at === "FIELD" ? `${h.name}:${h.desc}${h.fieldOp === "put" ? "=" : ""}` : h.at === "NEW" ? `<init>${h.desc}` : `${h.name}${h.desc}`;
          if (!this.reachable(h.owner, mem)) return `it uses ${h.owner.replace(/\//g, ".")}.${h.name}, which the build's bridge doesn't have`;
        }
        continue;
      }
      // super(...) / this(...) in a constructor: the other constructor's own body ("#direct"). Any other
      // new object made in a constructor goes through the bridge's constructors as usual.
      if (r.op === "invoke" && r.opcode === 0xb7 && r.name === "<init>" && rec.member.name === "<init>" && (r.owner === rec.owner || r.owner === rec.cf.superName)) {
        // Stateless JDK bases (records, the abstract collections): their constructors set nothing.
        if (["java/lang/Object", "java/lang/Record", "java/util/AbstractCollection", "java/util/AbstractList", "java/util/AbstractSet", "java/util/AbstractMap", "java/util/AbstractQueue"].includes(r.owner) && r.desc === "()V") continue;
        if (!this.host.isGame(r.owner)) return `its super(...) is a Java library constructor (${r.owner.replace(/\//g, ".")}), not run live`;
        if (this.host.knows(r.owner, `<init>${r.desc}#direct`)) continue;
        return `its ${r.owner === rec.owner ? "this" : "super"}(...) call's own body isn't in the build's bridge`;
      }
      // super.m(): the superclass's own body (export-all's "#direct"), never a virtual call back here.
      if (r.op === "invoke" && r.opcode === 0xb7 && r.name !== "<init>" && r.owner !== rec.owner) {
        if (this.host.isGame(r.owner) && this.host.knows(r.owner, `${r.name}${r.desc}#direct`)) continue;
        return `it calls super.${r.name}, whose own body (${r.owner.replace(/\//g, ".")}.${r.name}${r.desc}#direct) the build's bridge doesn't have`;
      }
      if (!this.host.isGame(r.owner)) continue;
      // A field write needs a setter (a final field may have none: the copy would fail halfway).
      const member = r.op === "invoke" ? r.name + r.desc : `${r.name}:${r.desc}${r.opcode === 0xb3 || r.opcode === 0xb5 ? "=" : ""}`;
      // With its descriptor (tools/real/build-must.py puts exactly that member in the next build).
      if (!this.reachable(r.owner, member)) return `it uses ${r.owner.replace(/\//g, ".")}.${member.replace(/=$/, "")}, which the build's bridge doesn't have`;
    }
    return null;
  }

  private build(rec: LiveMethod, all: HookDecl[]): Member & WovenCode {
    const { member, isStatic, cf } = rec;
    const actions: WeaveAction[] = [];
    // Woven sites hand over the frame's locals by slot; a hook's handlers take them in its decl's order.
    const slotsOf = new Map(all.filter((h) => Array.isArray(h.locals)).map((h) => [h.id, (h.locals as { slot: number }[]).map((l) => l.slot)]));
    const fireCall: CallApi["fireCall"] = (id, self, receiver, args, enclosing, original, frame) => {
      const slots = slotsOf.get(id);
      return this.host.fireCall(id, self, receiver, args, enclosing, original, slots ? slots.map((k) => frame[k]) : []);
    };
    let cur: Member = member;
    const vmc = this.host.vm();
    const invoke: CallApi["invoke"] = (owner, name, desc, kind, receiver, args) => (kind === "static" ? vmc.invokeStatic(owner, name, desc, args) : vmc.invokeVirtual(owner, name, desc, receiver, args));
    // The build's own hooks in a hooked body ($vanilla): run through the runtime, as their glue would.
    const compiled: CompiledCalls = {
      of: (owner, name) => (owner === HOOKS_CLASS ? this.compiledHookByName(cf, name) : null),
      fireCall: (id, self, receiver, args, enclosing, original, locals) => this.host.fireCall(id, self, receiver, args, enclosing, original, locals),
      fireConst: (id, self, value, enclosing, locals) => this.host.fireConst(id, self, value, enclosing, locals),
      invoke,
      field: (owner, name, desc, op, isStaticField, receiver, value) => {
        if (op === "get") return vmc.getGameField(owner, name, desc, isStaticField ? null : receiver);
        vmc.setGameField(owner, name, desc, isStaticField ? null : receiver, value);
        return undefined;
      },
      construct: (owner, desc, args) => vmc.newObjectLive(owner, desc, args),
    };
    // VAR first, on the body as scanned (its anchors are pcs there); later passes find their sites again.
    const vars = all.filter((h) => h.at === "VAR" && h.local);
    if (vars.length) {
      const byKind = new Map<string, ReturnType<typeof varAnchors>>();
      const sitesV = vars.map((h) => {
        const v = h.varAt as VarAt;
        if (!byKind.has(v)) byKind.set(v, varAnchors(cf, cur.code!.bytes, v, (o, n) => (o === HOOKS_CLASS ? (this.compiledHookByName(cf, n)?.callTarget ?? null) : null)));
        const a = byKind.get(v)!.find((x) => (x.target ?? "") === (h.target ?? "") && x.ordinal === (h.ordinal ?? 0) && (x.fieldOp ?? "") === (h.fieldOp ?? ""));
        if (!a) throw new Error(`no ${v} site for hook ${h.id}`);
        return { id: h.id, pc: a.pc, slot: h.local!.slot };
      });
      const out = weaveVars(cur, isStatic, sitesV, { fireConst: (id, self, value, enclosing, locals) => this.host.fireConst(id, self, value, enclosing, locals) }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const calls: CallSite[] = all.filter((h) => h.at === "INVOKE").map((h) => ({ id: h.id, target: h.target!, ordinal: h.ordinal ?? 0 }));
    if (calls.length) {
      const out = weaveCalls(cf, cur, isStatic, calls, { fireCall, invoke }, actions, compiled);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    if (cur.code!.refs.some((r) => r.op === "invoke" && r.owner === HOOKS_CLASS)) {
      const out = weaveCompiled(cf, cur, isStatic, compiled, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const fields: FieldSite[] = all.filter((h) => h.at === "FIELD").map((h) => ({ id: h.id, target: h.target!, op: h.fieldOp!, static: h.targetStatic === true, ordinal: h.ordinal ?? 0 }));
    if (fields.length) {
      const vm = this.host.vm();
      const out = weaveFields(cf, cur, isStatic, fields, {
        fireCall,
        field: (owner, name, desc, op, isStaticField, receiver, value) => {
          if (op === "get") return vm.getGameField(owner, name, desc, isStaticField ? null : receiver);
          vm.setGameField(owner, name, desc, isStaticField ? null : receiver, value);
          return undefined;
        },
      }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const consts = all.filter((h) => h.at === "CONSTANT").map((h) => ({ id: h.id, constant: h.constant!, ordinal: h.ordinal ?? 0 }));
    if (consts.length) {
      const out = weaveConstants(cf.cp, cur, isStatic, consts, { fireConst: this.host.fireConst }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const news = all.filter((h) => h.at === "NEW").map((h) => ({ id: h.id, target: h.target!, ordinal: h.ordinal ?? 0 }));
    if (news.length) {
      const vm = this.host.vm();
      const out = weaveNews(cf, cur, isStatic, news, { fireCall, construct: (owner, desc, args) => vm.newObjectLive(owner, desc, args) }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const locs = all.filter((h) => (h.at === "STORE" || h.at === "LOAD") && h.local).map((h) => ({ id: h.id, op: h.at as "STORE" | "LOAD", slot: h.local!.slot, desc: h.local!.desc, ordinal: h.ordinal ?? 0 }));
    if (locs.length) {
      const out = weaveLocals(cur, isStatic, locs, { fireConst: this.host.fireConst }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    const heads: HeadReturnSite[] = all.filter((h) => h.at === "HEAD" || h.at === "RETURN" || h.at === "TAIL").map((h) => ({ id: h.id, at: h.at as HeadReturnSite["at"] }));
    if (heads.length) {
      const out = weaveHeadReturn(cur, isStatic, heads, { fire: this.host.fire }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    // Parameters last: their code goes in before HEAD's, so @ModifyVariable at HEAD runs first.
    const argSites = all.filter((h) => h.at === "ARG").map((h) => ({ id: h.id, param: h.param ?? 0 }));
    if (argSites.length) {
      const out = weaveArgs(cur, isStatic, argSites, { fireArg: this.host.fireArg }, actions);
      cur = { ...cur, code: { ...cur.code!, bytes: out.bytes, handlers: out.handlers, length: out.bytes.length } };
    }
    return Object.assign(cur, { weave: actions });
  }

  /** The game handed a call of a woven method (its redirect slot): runs the woven copy. */
  run(slotId: number, self: unknown, args: unknown[]): unknown {
    const rec = this.bySlot.get(slotId);
    if (!rec?.woven || !rec.rc) throw new Error(`live weaving: nothing woven for slot ${slotId}`);
    if (this.depth >= MAX_WOVEN_DEPTH) {
      this.tooDeep++;
      throw new LiveTooDeep();
    }
    this.depth++;
    try {
      const bare = (xs: unknown[]) => this.host.vm().runDetached(rec.rc!, rec.woven!, self, xs);
      // As the build's Hooks.m<k> does: ARG hooks, HEAD (may cancel), the body, RETURN/TAIL.
      const around = rec.around ?? [];
      const body = !around.length
        ? bare
        : (xs: unknown[]) => {
            const args = [...xs];
            for (const h of around) if (h.at === "ARG" && typeof h.param === "number") args[h.param] = this.host.fireArg(h.id, self, args[h.param], args);
            for (const h of around) {
              if (h.at !== "HEAD") continue;
              const r = this.host.fire(h.id, self, args);
              if (r.cancel) return r.value;
            }
            let ret = bare(args);
            const isVoid = rec.member.desc.endsWith(")V");
            for (const h of around) {
              if (h.at !== "RETURN" && h.at !== "TAIL") continue;
              const r = this.host.fire(h.id, self, args, isVoid ? undefined : ret);
              if (!isVoid) ret = r.value;
            }
            return ret;
          };
      // A whole-method hook (@Overwrite / @WrapMethod) goes around the woven body (its other sites).
      const whole = rec.decls.find((h) => h.at === "METHOD");
      return whole ? this.host.fireMethod(whole.id, self, args, body) : body(args);
    } catch (e) {
      // A copy deeper down handed its call back: not this copy's failure (the game runs this one too).
      if (e instanceof LiveTooDeep || (e instanceof RangeError && /call stack/i.test(e.message))) throw e;
      if (++rec.failures >= FAILURES_TO_STOP) {
        this.host.game.redirect(rec.owner, rec.slot?.method ?? rec.member.name + rec.member.desc, false);
        this.bySlot.delete(slotId);
        const why = `the woven ${rec.owner.replace(/\//g, ".")}.${rec.member.name} failed ${rec.failures} times (last: ${(e as Error).message}); the game's own method runs`;
        this.host.log(`live weaving: ${why}`);
        this.host.broken(rec.decls.map((h) => h.id), why);
      }
      throw e;
    } finally {
      this.depth--;
    }
  }

  /** Whether a hook id is one made here. */
  static isLive(id: number): boolean {
    return id >= LIVE_ID_BASE;
  }

  /** The method a live hook sits in ("owner.name(desc)"). */
  static methodKey(h: HookDecl): string {
    return key(h.owner, h.method);
  }
}

