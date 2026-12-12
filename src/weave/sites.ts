/**
 * Live weaving B3 (docs/TASKS-90.md): hook sites made in a game method's bytecode at run time. Each site
 * is a WEAVE action calling the same runtime entry points the build's compiled hooks call
 * (ModRuntime.fire...), so every injector's semantics (priorities, cancels, @Local, @Share, wraps) come
 * from the runtime as they do for compiled hooks: the weaver only places the sites.
 */
import type { ExceptionHandler, Member } from "../classfile.ts";
import { TOP as TOP_SLOT, parseMethodDesc } from "../runtime/values.ts";
import { CodeEditor, decode, weaveInsn, type WeaveAction } from "./code.ts";

export interface FireApi {
  fire(hookId: number, self: unknown, args: unknown[], ret?: unknown): { cancel: boolean; value: unknown };
}

export interface HeadReturnSite {
  id: number;
  at: "HEAD" | "RETURN" | "TAIL";
}

const RETURNS = new Set([0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1]);
const wide = (d: string) => d === "J" || d === "D";

/** The method's arguments from its locals (longs and doubles take two slots). */
export function argsOf(locals: unknown[], desc: string, isStatic: boolean): unknown[] {
  const out: unknown[] = [];
  let slot = isStatic ? 0 : 1;
  for (const p of parseMethodDesc(desc).params) {
    out.push(locals[slot]);
    slot += wide(p) ? 2 : 1;
  }
  return out;
}

/**
 * Weaves HEAD / RETURN / TAIL sites into a method. HEAD runs before the first instruction (a cancel
 * returns the cancel value); RETURN before every return, TAIL before the last one (the handlers see the
 * return value and may change it: CallbackInfoReturnable.setReturnValue, @ModifyReturnValue).
 */
/** actions: an existing list to add to (a method woven in several passes shares one list). */
export function weaveHeadReturn(m: Member, isStatic: boolean, sites: HeadReturnSite[], api: FireApi, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const insns = decode(m.code.bytes);
  const returns = insns.filter((x) => RETURNS.has(x.op));
  for (const s of sites) {
    if (s.at === "HEAD") {
      actions.push((f) => {
        const r = api.fire(s.id, isStatic ? null : f.locals[0], argsOf(f.locals, m.desc, isStatic));
        if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.value };
      });
      ed.insertBefore(0, weaveInsn(actions.length - 1));
      continue;
    }
    for (const x of s.at === "TAIL" ? returns.slice(-1) : returns) {
      actions.push((f) => {
        const top = ret === "V" ? -1 : f.stack.length - (wide(ret) ? 2 : 1);
        const value = top < 0 ? undefined : f.stack[top];
        const r = api.fire(s.id, isStatic ? null : f.locals[0], argsOf(f.locals, m.desc, isStatic), value);
        if (top >= 0 && r.value !== undefined) f.stack[top] = r.value;
        if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.value };
      });
      ed.insertBefore(x.pc, weaveInsn(actions.length - 1));
    }
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

export interface CallApi {
  fireCall(id: number, self: unknown, receiver: unknown, args: unknown[], enclosing: unknown[], original: (receiver: unknown, args: unknown[]) => unknown, locals: unknown[]): { value: unknown; cancel: boolean; cancelValue?: unknown };
  /** The game's own call (what the site replaced): virtual/interface/special with a receiver, or static. */
  invoke(owner: string, name: string, desc: string, kind: "virtual" | "special" | "static" | "interface", receiver: unknown, args: unknown[]): unknown;
}

export interface CallSite {
  id: number;
  /** "Lowner;name(desc)ret" as in the hook table. */
  target: string;
  /** Which call to that target in the method (0-based, in code order, as Mixin counts). */
  ordinal: number;
}

const INVOKES: Record<number, "virtual" | "special" | "static" | "interface"> = { 0xb6: "virtual", 0xb7: "special", 0xb8: "static", 0xb9: "interface" };

/** Pops n argument values of these types from the stack top (longs/doubles: value + TOP). */
function popArgs(stack: unknown[], params: string[]): unknown[] {
  const out: unknown[] = new Array(params.length);
  for (let i = params.length - 1; i >= 0; i--) {
    if (wide(params[i])) stack.pop();
    out[i] = stack.pop();
  }
  return out;
}

/**
 * Call sites (INVOKE): the matching call is replaced by a weave action that hands the receiver, the
 * arguments and the original call to the runtime (ModRuntime.fireCall: @Redirect, @WrapOperation,
 * @ModifyArg(s), @WrapWithCondition, @ModifyExpressionValue, @Inject at INVOKE, in Mixin's order). A
 * cancel returns from the method with the cancel value.
 */
export function weaveCalls(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string } } }, m: Member, isStatic: boolean, sites: CallSite[], api: CallApi, actions: WeaveAction[] = [], compiled?: CompiledCalls): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const code = m.code.bytes;
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(code, m.code.handlers);
  const seen = new Map<string, number>();
  const calls: { pc: number; key: string; owner: string; name: string; desc: string; kind: "virtual" | "special" | "static" | "interface"; ordinal: number; hook?: CompiledHook }[] = [];
  for (const x of decode(code)) {
    const kind = INVOKES[x.op];
    if (!kind) continue;
    const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
    // A call hookgen already made a compiled hook (Hooks.c<id>): it counts as the call it wraps, as in
    // the official code Mixin sees.
    const hook = compiled?.of(ref.owner, ref.name);
    const key = hook?.kind === "c" && hook.callTarget ? hook.callTarget : `L${ref.owner};${ref.name}${ref.desc}`;
    const ordinal = seen.get(key) ?? 0;
    seen.set(key, ordinal + 1);
    calls.push({ pc: x.pc, key, owner: ref.owner, name: ref.name, desc: ref.desc, kind, ordinal, ...(hook ? { hook } : {}) });
  }
  for (const s of sites) {
    const c = calls.find((x) => x.key === s.target && x.ordinal === s.ordinal);
    if (!c) throw new Error(`weave: no call ${s.target} #${s.ordinal} in ${m.name}${m.desc}`);
    if (c.hook && compiled) {
      // The mod's site around the compiled one: its original is the compiled hook (other mods' handlers),
      // whose own original is the game's call.
      const h = c.hook;
      actions.push((f) => {
        const self = isStatic ? null : f.locals[0];
        const enclosing = argsOf(f.locals, m.desc, isStatic);
        const { receiver, args, locals } = splitCompiled(h, popArgs(f.stack, parseMethodDesc(c.desc).params));
        try {
          const r = api.fireCall(s.id, self, receiver, args, enclosing, (rc, xs) => runCompiledCall(h, compiled, self, rc, xs, enclosing, locals), f.locals);
          if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.cancelValue };
          if (h.ret !== "V") {
            f.stack.push(r.value);
            if (wide(h.ret)) f.stack.push(TOP_SLOT);
          }
        } catch (e) {
          if (e instanceof CompiledCancel) return { ret: true, value: ret === "V" ? undefined : e.value };
          throw e;
        }
      });
      ed.replace(c.pc, weaveInsn(actions.length - 1));
      continue;
    }
    const sig = parseMethodDesc(c.desc);
    actions.push((f) => {
      const args = popArgs(f.stack, sig.params);
      const receiver = c.kind === "static" ? null : f.stack.pop();
      const r = api.fireCall(s.id, isStatic ? null : f.locals[0], receiver, args, argsOf(f.locals, m.desc, isStatic), (rc, xs) => api.invoke(c.owner, c.name, c.desc, c.kind, rc, xs), f.locals);
      if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.cancelValue };
      if (sig.ret !== "V") {
        f.stack.push(r.value);
        if (wide(sig.ret)) f.stack.push(TOP_SLOT);
      }
    });
    const insn = weaveInsn(actions.length - 1);
    // invokeinterface is 5 bytes: pad the rest with nops so offsets stay simple.
    const len = c.kind === "interface" ? 5 : 3;
    ed.replace(c.pc, [...insn, ...new Array(len - 3).fill(0)]);
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

export interface FieldSite {
  id: number;
  /** "Lowner;name:desc" as in the hook table. */
  target: string;
  op: "get" | "put";
  static: boolean;
  /** Which access of that field with that opcode in the method (0-based, in code order). */
  ordinal: number;
}

export interface FieldApi {
  fireCall: CallApi["fireCall"];
  /** The game's own field access (what the site replaced): a get gives the value; a put sets args[0]. */
  field(owner: string, name: string, desc: string, op: "get" | "put", isStatic: boolean, receiver: unknown, value?: unknown): unknown;
}

const FIELD_OPS: Record<number, { op: "get" | "put"; static: boolean }> = { 0xb2: { op: "get", static: true }, 0xb3: { op: "put", static: true }, 0xb4: { op: "get", static: false }, 0xb5: { op: "put", static: false } };

/** The field accesses of a method, in code order, with their per-target ordinals ("Lowner;name:desc" + op + static). */
export function fieldAccesses(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string } } }, code: Uint8Array): { pc: number; target: string; owner: string; name: string; desc: string; op: "get" | "put"; static: boolean; ordinal: number }[] {
  const seen = new Map<string, number>();
  const out = [];
  for (const x of decode(code)) {
    const f = FIELD_OPS[x.op];
    if (!f) continue;
    const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
    const target = `L${ref.owner};${ref.name}:${ref.desc}`;
    const k = `${target}|${f.op}|${f.static}`;
    const ordinal = seen.get(k) ?? 0;
    seen.set(k, ordinal + 1);
    out.push({ pc: x.pc, target, owner: ref.owner, name: ref.name, desc: ref.desc, ...f, ordinal });
  }
  return out;
}

/**
 * Field access sites (FIELD): the matching getfield/putfield/getstatic/putstatic is replaced by a weave
 * action that hands the receiver (and the value, for a put) and the game's own access to the runtime
 * (ModRuntime.fireCall: @Redirect, @WrapOperation, @ModifyExpressionValue... on a field, as for calls).
 */
export function weaveFields(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string } } }, m: Member, isStatic: boolean, sites: FieldSite[], api: FieldApi, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const all = fieldAccesses(cf, m.code.bytes);
  for (const s of sites) {
    const c = all.find((x) => x.target === s.target && x.op === s.op && x.static === s.static && x.ordinal === s.ordinal);
    if (!c) throw new Error(`weave: no ${s.op} of ${s.target} #${s.ordinal} in ${m.name}${m.desc}`);
    const w = wide(c.desc);
    actions.push((f) => {
      let value: unknown;
      if (c.op === "put") {
        if (w) f.stack.pop();
        value = f.stack.pop();
      }
      const receiver = c.static ? null : f.stack.pop();
      const r = api.fireCall(s.id, isStatic ? null : f.locals[0], receiver, c.op === "put" ? [value] : [], argsOf(f.locals, m.desc, isStatic), (rc, xs) => api.field(c.owner, c.name, c.desc, c.op, c.static, rc, xs[0]), f.locals);
      if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.cancelValue };
      if (c.op === "get") {
        f.stack.push(r.value);
        if (w) f.stack.push(TOP_SLOT);
      }
    });
    ed.replace(c.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

export interface ArgSite {
  id: number;
  /** Parameter index (0-based, not counting `this`). */
  param: number;
}

/**
 * Parameters at entry (ARG: @ModifyVariable at HEAD on an argument): before the first instruction, each
 * parameter's local gets the value the runtime answers (ModRuntime.fireArg).
 */
export function weaveArgs(m: Member, isStatic: boolean, sites: ArgSite[], api: { fireArg(id: number, self: unknown, value: unknown, enclosing: unknown[]): unknown }, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const params = parseMethodDesc(m.desc).params;
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  for (const s of sites) {
    let slot = isStatic ? 0 : 1;
    for (let i = 0; i < s.param; i++) slot += wide(params[i]) ? 2 : 1;
    actions.push((f) => {
      f.locals[slot] = api.fireArg(s.id, isStatic ? null : f.locals[0], f.locals[slot], argsOf(f.locals, m.desc, isStatic));
    });
    ed.insertBefore(0, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

/** A constant in code, as the hook table names it (HookConstant), and its value as the interpreter pushes it. */
export interface CodeConstant {
  pc: number;
  constant: { int?: number; float?: number; double?: number; long?: string; string?: string };
  value: unknown;
  wide: boolean;
  /** Which load of that same constant in the method (0-based, in code order). */
  ordinal: number;
}

export function constantsOf(cp: { entry(i: number): unknown; utf8(i: number): string }, code: Uint8Array): CodeConstant[] {
  const seen = new Map<string, number>();
  const out: CodeConstant[] = [];
  const add = (pc: number, constant: CodeConstant["constant"], value: unknown, isWide = false) => {
    const k = JSON.stringify(constant);
    const ordinal = seen.get(k) ?? 0;
    seen.set(k, ordinal + 1);
    out.push({ pc, constant, value, wide: isWide, ordinal });
  };
  for (const x of decode(code)) {
    const op = x.op;
    if (op >= 0x02 && op <= 0x08) add(x.pc, { int: op - 0x03 }, op - 0x03);
    else if (op === 0x09 || op === 0x0a) add(x.pc, { long: String(op - 0x09) }, BigInt(op - 0x09), true);
    else if (op >= 0x0b && op <= 0x0d) add(x.pc, { float: op - 0x0b }, op - 0x0b);
    else if (op === 0x0e || op === 0x0f) add(x.pc, { double: op - 0x0e }, op - 0x0e, true);
    else if (op === 0x10) add(x.pc, { int: (code[x.pc + 1] << 24) >> 24 }, (code[x.pc + 1] << 24) >> 24);
    else if (op === 0x11) {
      const v = (((code[x.pc + 1] << 8) | code[x.pc + 2]) << 16) >> 16;
      add(x.pc, { int: v }, v);
    } else if (op === 0x12 || op === 0x13 || op === 0x14) {
      const i = op === 0x12 ? code[x.pc + 1] : (code[x.pc + 1] << 8) | code[x.pc + 2];
      const e = cp.entry(i) as { tag: number; value?: number | bigint; string?: number };
      if (e.tag === 3) add(x.pc, { int: e.value as number }, e.value);
      else if (e.tag === 4) add(x.pc, { float: Math.fround(e.value as number) }, Math.fround(e.value as number));
      else if (e.tag === 5) add(x.pc, { long: String(e.value) }, e.value, true);
      else if (e.tag === 6) add(x.pc, { double: e.value as number }, e.value, true);
      else if (e.tag === 8) add(x.pc, { string: cp.utf8(e.string!) }, cp.utf8(e.string!));
    }
  }
  return out;
}

export interface ConstSite {
  id: number;
  constant: CodeConstant["constant"];
  ordinal: number;
}

/**
 * Constants (CONSTANT: @ModifyConstant, @ModifyExpressionValue on a constant): the load is replaced by a
 * weave action that pushes the value the runtime answers for it (ModRuntime.fireConst).
 */
export function weaveConstants(cp: { entry(i: number): unknown; utf8(i: number): string }, m: Member, isStatic: boolean, sites: ConstSite[], api: { fireConst(id: number, self: unknown, value: unknown, enclosing: unknown[], locals: unknown[]): unknown }, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const all = constantsOf(cp, m.code.bytes);
  for (const s of sites) {
    const key = JSON.stringify(s.constant);
    const c = all.find((x) => JSON.stringify(x.constant) === key && x.ordinal === s.ordinal);
    if (!c) throw new Error(`weave: no constant ${key} #${s.ordinal} in ${m.name}${m.desc}`);
    actions.push((f) => {
      f.stack.push(api.fireConst(s.id, isStatic ? null : f.locals[0], c.value, argsOf(f.locals, m.desc, isStatic), f.locals));
      if (c.wide) f.stack.push(TOP_SLOT);
    });
    ed.replace(c.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

/** A load or store of a local variable, with its variable from the LocalVariableTable. */
export interface LocalAccess {
  pc: number;
  /** The instruction's length (the store's value is used up at pc; a load's value is there after pc + len). */
  len: number;
  op: "STORE" | "LOAD";
  slot: number;
  desc: string;
  name: string;
  /** Which access of this op to this variable in the method (0-based, in code order). */
  ordinal: number;
  /** Among the variables of this type in scope there (by slot): which one this is, and how many. */
  typeIndex: number;
  typeCount: number;
}

const LOADS: Record<number, number> = { 0x15: -1, 0x16: -1, 0x17: -1, 0x18: -1, 0x19: -1 };
const STORES: Record<number, number> = { 0x36: -1, 0x37: -1, 0x38: -1, 0x39: -1, 0x3a: -1 };
const isLoad = (op: number) => op in LOADS || (op >= 0x1a && op <= 0x2d);
const isStore = (op: number) => op in STORES || (op >= 0x3b && op <= 0x4e);
const shortSlot = (op: number) => (op >= 0x1a && op <= 0x2d ? (op - 0x1a) % 4 : op >= 0x3b && op <= 0x4e ? (op - 0x3b) % 4 : -1);

export function localAccesses(code: { bytes: Uint8Array; locals?: { start: number; length: number; name: string; desc: string; slot: number }[] }): LocalAccess[] {
  const lvt = code.locals ?? [];
  const out: LocalAccess[] = [];
  const seen = new Map<string, number>();
  const bytes = code.bytes;
  for (const x of decode(bytes)) {
    let op = x.op;
    let slot: number;
    let len = x.len;
    if (op === 0xc4) {
      // wide xload / xstore
      op = bytes[x.pc + 1];
      if (!(op in LOADS) && !(op in STORES)) continue;
      slot = (bytes[x.pc + 2] << 8) | bytes[x.pc + 3];
    } else if (op in LOADS || op in STORES) slot = bytes[x.pc + 1];
    else if (isLoad(op) || isStore(op)) slot = shortSlot(op);
    else continue;
    const kind: "STORE" | "LOAD" = isStore(op) ? "STORE" : "LOAD";
    // A store's variable starts its scope after the store; a load's is in scope at it.
    const at = kind === "STORE" ? x.pc + len : x.pc;
    const v = lvt.find((l) => l.slot === slot && l.start <= at && at < l.start + l.length) ?? (kind === "STORE" ? lvt.find((l) => l.slot === slot && l.start === at) : undefined);
    if (!v) continue;
    const sameType = lvt.filter((l) => l.desc === v.desc && l.start <= at && at < l.start + l.length).sort((a, b) => a.slot - b.slot);
    const k = `${kind}|${slot}|${v.desc}|${v.name}`;
    const ordinal = seen.get(k) ?? 0;
    seen.set(k, ordinal + 1);
    out.push({ pc: x.pc, len, op: kind, slot, desc: v.desc, name: v.name, ordinal, typeIndex: Math.max(0, sameType.indexOf(v)), typeCount: Math.max(1, sameType.length) });
  }
  return out;
}

export interface LocalSite {
  id: number;
  op: "STORE" | "LOAD";
  slot: number;
  desc: string;
  ordinal: number;
}

/**
 * Locals (STORE / LOAD: @ModifyVariable, @ModifyExpressionValue on a local): the value being stored, or
 * the value just loaded, goes through the runtime (ModRuntime.fireConst) and is replaced by its answer.
 */
export function weaveLocals(m: Member, isStatic: boolean, sites: LocalSite[], api: { fireConst(id: number, self: unknown, value: unknown, enclosing: unknown[], locals: unknown[]): unknown }, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const all = localAccesses(m.code);
  for (const s of sites) {
    const c = all.find((x) => x.op === s.op && x.slot === s.slot && x.desc === s.desc && x.ordinal === s.ordinal);
    if (!c) throw new Error(`weave: no ${s.op} of local ${s.slot} ${s.desc} #${s.ordinal} in ${m.name}${m.desc}`);
    const w = wide(c.desc);
    actions.push((f) => {
      if (w) f.stack.pop();
      const v = f.stack.pop();
      f.stack.push(api.fireConst(s.id, isStatic ? null : f.locals[0], v, argsOf(f.locals, m.desc, isStatic), f.locals));
      if (w) f.stack.push(TOP_SLOT);
    });
    if (c.op === "STORE") ed.insertBefore(c.pc, weaveInsn(actions.length - 1));
    else ed.insertAfter(c.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

/** Object creations: each `new X` paired with its X.<init> call (not a constructor's super/this call). */
export function newSites(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string }; className(i: number): string } }, code: Uint8Array): { pc: number; owner: string; desc: string; target: string; ordinal: number }[] {
  const open: string[] = [];
  const seen = new Map<string, number>();
  const out = [];
  for (const x of decode(code)) {
    if (x.op === 0xbb) open.push(cf.cp.className((code[x.pc + 1] << 8) | code[x.pc + 2]));
    else if (x.op === 0xb7) {
      const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
      if (ref.name !== "<init>" || open[open.length - 1] !== ref.owner) continue;
      open.pop();
      const target = `L${ref.owner};<init>${ref.desc}`;
      const ordinal = seen.get(target) ?? 0;
      seen.set(target, ordinal + 1);
      out.push({ pc: x.pc, owner: ref.owner, desc: ref.desc, target, ordinal });
    }
  }
  return out;
}

export interface NewSite {
  id: number;
  /** "Lowner;<init>(args)V" as in the hook table. */
  target: string;
  ordinal: number;
}

/**
 * Object creations (NEW: @WrapOperation / @ModifyExpressionValue / @Redirect on `new X(...)`): the X.<init>
 * call is replaced by a weave action that hands the arguments and the creation itself (a fresh object
 * each call) to the runtime, and puts its answer where the uninitialized reference was.
 */
export function weaveNews(cf: Parameters<typeof newSites>[0], m: Member, isStatic: boolean, sites: NewSite[], api: { fireCall: CallApi["fireCall"]; construct(owner: string, desc: string, args: unknown[]): unknown }, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const all = newSites(cf, m.code.bytes);
  for (const s of sites) {
    const c = all.find((x) => x.target === s.target && x.ordinal === s.ordinal);
    if (!c) throw new Error(`weave: no new ${s.target} #${s.ordinal} in ${m.name}${m.desc}`);
    const params = parseMethodDesc(c.desc).params;
    actions.push((f) => {
      const args: unknown[] = [];
      for (let i = params.length - 1; i >= 0; i--) {
        if (wide(params[i])) f.stack.pop();
        args[i] = f.stack.pop();
      }
      const pending = f.stack.pop(); // the dup; the other copy stays where the new object goes
      const r = api.fireCall(s.id, isStatic ? null : f.locals[0], null, args, argsOf(f.locals, m.desc, isStatic), (_rc, xs) => api.construct(c.owner, c.desc, xs), f.locals);
      if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.cancelValue };
      for (let k = 0; k < f.stack.length; k++) if (f.stack[k] === pending) f.stack[k] = r.value;
      for (let k = 0; k < f.locals.length; k++) if (f.locals[k] === pending) f.locals[k] = r.value;
    });
    ed.replace(c.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

// ---------------------------------------------------------------------------------------------
// Compiled hooks inside a woven body

/** The generated class hookgen's edits call (src/hookgen/hookgen.ts HOOKS). */
export const HOOKS_CLASS = "modlab/gen/Hooks";

/**
 * A hook hookgen compiled into the method's body: Hooks.c<id>(receiver?, args..., locals...) for a call,
 * field or new site; Hooks.k<id>(v) for a constant or a local. In a woven copy these run through the
 * runtime as the generated glue would (same handlers, same order).
 */
export interface CompiledHook {
  id: number;
  kind: "c" | "k";
  /** "c": what the site does when no handler replaces it. */
  at?: string;
  /** "c" at INVOKE: "Lowner;name(desc)ret" (the official call, for matching mods' INVOKE sites). */
  callTarget?: string;
  owner?: string;
  name?: string;
  desc?: string;
  targetStatic?: boolean;
  fieldOp?: "get" | "put";
  /** Number of the site's own arguments (the helper's parameters after the receiver, before locals). */
  nArgs: number;
  /** The helper's return descriptor. */
  ret: string;
}

export interface CompiledCalls {
  /** The compiled hook a call to owner.name is, or null. */
  of(owner: string, name: string): CompiledHook | null;
  fireCall: CallApi["fireCall"];
  fireConst(id: number, self: unknown, value: unknown, enclosing: unknown[], locals: unknown[]): unknown;
  invoke: CallApi["invoke"];
  field(owner: string, name: string, desc: string, op: "get" | "put", isStatic: boolean, receiver: unknown, value: unknown): unknown;
  construct(owner: string, desc: string, args: unknown[]): unknown;
}

/** A compiled hook's cancel, from inside a mod's original(): the woven method returns its value. */
export class CompiledCancel {
  constructor(readonly value: unknown) {}
}

/** A compiled hook from the table's declaration (its id, position and target). */
export function compiledHookOf(kind: "c" | "k", decl: { id: number; at: string; target?: string; targetStatic?: boolean; fieldOp?: "get" | "put" }, helperDesc: string): CompiledHook | null {
  const sig = parseMethodDesc(helperDesc);
  if (kind === "k") return { id: decl.id, kind, nArgs: 1, ret: sig.ret };
  const t = decl.target;
  if (!t) return null;
  const semi = t.indexOf(";");
  const owner = t.slice(1, semi);
  const rest = t.slice(semi + 1);
  if (decl.at === "FIELD") {
    const colon = rest.indexOf(":");
    const name = rest.slice(0, colon), desc = rest.slice(colon + 1);
    return { id: decl.id, kind, at: "FIELD", owner, name, desc, targetStatic: !!decl.targetStatic, fieldOp: decl.fieldOp ?? "get", nArgs: decl.fieldOp === "put" ? 1 : 0, ret: sig.ret };
  }
  const paren = rest.indexOf("(");
  const name = rest.slice(0, paren), desc = rest.slice(paren);
  const n = parseMethodDesc(desc).params.length;
  if (decl.at === "NEW" || name === "<init>") return { id: decl.id, kind, at: "NEW", owner, name, desc, targetStatic: true, nArgs: n, ret: sig.ret };
  return { id: decl.id, kind, at: "INVOKE", callTarget: t, owner, name, desc, targetStatic: !!decl.targetStatic, nArgs: n, ret: sig.ret };
}

/** The helper's arguments as the site's receiver, its own arguments and the locals that follow. */
function splitCompiled(h: CompiledHook, all: unknown[]): { receiver: unknown; args: unknown[]; locals: unknown[] } {
  const r = h.targetStatic ? 0 : 1;
  return { receiver: r ? all[0] : null, args: all.slice(r, r + h.nArgs), locals: all.slice(r + h.nArgs) };
}

/** The game's own operation behind a compiled call/field/new site. */
function compiledOriginal(h: CompiledHook, api: CompiledCalls): (receiver: unknown, args: unknown[]) => unknown {
  if (h.at === "FIELD") return (rc, xs) => api.field(h.owner!, h.name!, h.desc!, h.fieldOp!, !!h.targetStatic, rc, xs[0]);
  if (h.at === "NEW") return (_rc, xs) => api.construct(h.owner!, h.desc!, xs);
  return (rc, xs) => api.invoke(h.owner!, h.name!, h.desc!, h.targetStatic ? "static" : "virtual", rc, xs);
}

/** Runs a compiled call hook (its handlers around the game's operation); a cancel becomes CompiledCancel. */
function runCompiledCall(h: CompiledHook, api: CompiledCalls, self: unknown, receiver: unknown, args: unknown[], enclosing: unknown[], locals: unknown[]): unknown {
  const r = api.fireCall(h.id, self, receiver, args, enclosing, compiledOriginal(h, api), locals);
  if (r.cancel) throw new CompiledCancel(r.cancelValue);
  return r.value;
}

/**
 * Every compiled hook call left in the method (Hooks.c / Hooks.k) becomes a weave action that runs it
 * through the runtime. Without this a woven copy of a hooked method ($vanilla body) would call the
 * generated class, which the interpreter can't reach.
 */
export function weaveCompiled(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string } } }, m: Member, isStatic: boolean, api: CompiledCalls, actions: WeaveAction[]): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const code = m.code.bytes;
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(code, m.code.handlers);
  for (const x of decode(code)) {
    if (x.op !== 0xb8) continue;
    const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
    if (ref.owner !== HOOKS_CLASS) continue;
    const h = api.of(ref.owner, ref.name);
    if (!h) throw new Error(`weave: compiled hook ${ref.name} isn't in the hook table`);
    const params = parseMethodDesc(ref.desc).params;
    actions.push((f) => {
      const self = isStatic ? null : f.locals[0];
      const enclosing = argsOf(f.locals, m.desc, isStatic);
      const all = popArgs(f.stack, params);
      let value: unknown;
      if (h.kind === "k") value = api.fireConst(h.id, self, all[0], enclosing, []);
      else {
        const { receiver, args, locals } = splitCompiled(h, all);
        const r = api.fireCall(h.id, self, receiver, args, enclosing, compiledOriginal(h, api), locals);
        if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.cancelValue };
        value = r.value;
      }
      if (h.ret !== "V") {
        f.stack.push(value);
        if (wide(h.ret)) f.stack.push(TOP_SLOT);
      }
    });
    ed.replace(x.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}

// ---------------------------------------------------------------------------------------------
// VAR: @ModifyVariable at a call, the store after a call, a field access or a return

export type VarAt = "INVOKE" | "INVOKE_ASSIGN" | "FIELD" | "RETURN" | "TAIL";

/** One place a VAR hook can sit: the instruction it runs before (or, INVOKE_ASSIGN, after). */
export interface VarAnchor {
  /** Insert before this pc. */
  pc: number;
  /** Where locals are looked up (in scope there). */
  scopeAt: number;
  target?: string;
  fieldOp?: "get" | "put";
  targetStatic?: boolean;
  ordinal: number;
}

const STORE_OPS = new Set([0x36, 0x37, 0x38, 0x39, 0x3a, ...Array.from({ length: 20 }, (_, i) => 0x3b + i)]);

/** The anchors of one kind in a method body (calls counted as the official code has them: compiled ones by their target). */
export function varAnchors(cf: { cp: { memberRef(i: number): { owner: string; name: string; desc: string } } }, code: Uint8Array, at: VarAt, compiledTarget?: (owner: string, name: string) => string | null): VarAnchor[] {
  const insns = decode(code);
  if (at === "RETURN" || at === "TAIL") {
    const rets = insns.filter((x) => RETURNS.has(x.op));
    const list = rets.map((x, i) => ({ pc: x.pc, scopeAt: x.pc, ordinal: i }));
    return at === "TAIL" ? list.slice(-1).map((a) => ({ ...a, ordinal: 0 })) : list;
  }
  if (at === "FIELD") return fieldAccesses(cf, code).map((f) => ({ pc: f.pc, scopeAt: f.pc, target: f.target, fieldOp: f.op, ...(f.static ? { targetStatic: true } : {}), ordinal: f.ordinal }));
  const seen = new Map<string, number>();
  const out: VarAnchor[] = [];
  for (let i = 0; i < insns.length; i++) {
    const x = insns[i];
    const kind = INVOKES[x.op];
    if (!kind) continue;
    const ref = cf.cp.memberRef((code[x.pc + 1] << 8) | code[x.pc + 2]);
    if (ref.name === "<init>") continue;
    const t = compiledTarget?.(ref.owner, ref.name) ?? (ref.owner === HOOKS_CLASS ? null : `L${ref.owner};${ref.name}${ref.desc}`);
    if (!t) continue;
    const ordinal = seen.get(t) ?? 0;
    seen.set(t, ordinal + 1);
    if (at === "INVOKE") out.push({ pc: x.pc, scopeAt: x.pc, target: t, ...(kind === "static" ? { targetStatic: true } : {}), ordinal });
    else {
      // INVOKE_ASSIGN: right after the store of the call's result (the next instruction a store).
      const next = insns[i + 1];
      const after = insns[i + 2];
      if (!next || !(STORE_OPS.has(next.op) || (next.op === 0xc4 && STORE_OPS.has(code[next.pc + 1]))) || !after) continue;
      out.push({ pc: after.pc, scopeAt: after.pc, target: t, ...(kind === "static" ? { targetStatic: true } : {}), ordinal });
    }
  }
  return out;
}

export interface VarSite {
  id: number;
  pc: number;
  slot: number;
}

/** Each VAR site: before its anchor, the local goes through the runtime (ModRuntime.fireConst) and back. */
export function weaveVars(m: Member, isStatic: boolean, sites: VarSite[], api: { fireConst(id: number, self: unknown, value: unknown, enclosing: unknown[], locals: unknown[]): unknown }, actions: WeaveAction[] = []): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  for (const s of sites) {
    actions.push((f) => {
      f.locals[s.slot] = api.fireConst(s.id, isStatic ? null : f.locals[0], f.locals[s.slot], argsOf(f.locals, m.desc, isStatic), []);
    });
    ed.insertBefore(s.pc, weaveInsn(actions.length - 1));
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}
