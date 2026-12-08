/**
 * Bytecode editing for live weaving (docs/TASKS-90.md B2): decode a method's code into instructions,
 * insert blocks before or after instructions, and encode it again with every branch, switch and
 * exception range moved. Woven methods run in our interpreter, never on a JVM verifier, so no stack
 * map frames are kept or made; inserted blocks are usually one WEAVE instruction (impdep1 + u2: a
 * weave action of that method, run by the interpreter: src/runtime/interp.ts).
 */
import type { ExceptionHandler } from "../classfile.ts";

/** impdep1: reserved by the JVM spec for implementations; here "run weave action <u2>". */
export const WEAVE_OP = 0xfe;

/** What a weave action sees: the operand stack (longs/doubles take two slots: value, TOP) and locals. */
export interface WeaveFrame {
  stack: unknown[];
  locals: unknown[];
}
/** A weave action; returning { ret: true, value } ends the method with that value (a cancel). */
export type WeaveAction = (f: WeaveFrame) => { ret: true; value: unknown } | void;
/** A method whose code holds WEAVE instructions: its actions by index. */
export interface WovenCode {
  weave?: WeaveAction[];
}
export const weaveInsn = (action: number): number[] => [WEAVE_OP, (action >> 8) & 0xff, action & 0xff];

export interface Insn {
  pc: number;
  op: number;
  len: number;
  /** Branch targets (absolute pcs): if*, goto(_w), jsr(_w); switches: default first, then cases. */
  targets?: number[];
  /** tableswitch low/high, lookupswitch keys. */
  sw?: { low?: number; high?: number; keys?: number[] };
}

// Lengths of fixed-size instructions (operand bytes + 1); 0 = variable (wide, switches).
const LEN = new Uint8Array(256).fill(1);
for (const op of [0x10, 0x12, 0x15, 0x16, 0x17, 0x18, 0x19, 0x36, 0x37, 0x38, 0x39, 0x3a, 0xa9, 0xbc]) LEN[op] = 2;
for (const op of [0x11, 0x13, 0x14, 0x84, 0xb2, 0xb3, 0xb4, 0xb5, 0xb6, 0xb7, 0xb8, 0xbb, 0xbd, 0xc0, 0xc1, WEAVE_OP]) LEN[op] = 3;
for (let op = 0x99; op <= 0xa8; op++) LEN[op] = 3; // if*, goto, jsr
LEN[0xc6] = LEN[0xc7] = 3; // ifnull, ifnonnull
LEN[0xc5] = 4; // multianewarray
LEN[0xb9] = LEN[0xba] = 5; // invokeinterface, invokedynamic
LEN[0xc8] = LEN[0xc9] = 5; // goto_w, jsr_w
LEN[0xc4] = 0; // wide
LEN[0xaa] = LEN[0xab] = 0; // tableswitch, lookupswitch

const isBranch2 = (op: number) => (op >= 0x99 && op <= 0xa8) || op === 0xc6 || op === 0xc7;
const s16 = (b: Uint8Array, p: number) => ((b[p] << 8) | b[p + 1]) << 16 >> 16;
const s32 = (b: Uint8Array, p: number) => (b[p] << 24) | (b[p + 1] << 16) | (b[p + 2] << 8) | b[p + 3];

export function decode(code: Uint8Array): Insn[] {
  const out: Insn[] = [];
  let pc = 0;
  while (pc < code.length) {
    const op = code[pc];
    let len = LEN[op];
    const insn: Insn = { pc, op, len };
    if (op === 0xc4) len = code[pc + 1] === 0x84 ? 6 : 4;
    else if (op === 0xaa || op === 0xab) {
      const pad = (4 - ((pc + 1) % 4)) % 4;
      const base = pc + 1 + pad;
      const def = pc + s32(code, base);
      if (op === 0xaa) {
        const low = s32(code, base + 4);
        const high = s32(code, base + 8);
        const n = high - low + 1;
        insn.targets = [def];
        for (let i = 0; i < n; i++) insn.targets.push(pc + s32(code, base + 12 + 4 * i));
        insn.sw = { low, high };
        len = 1 + pad + 12 + 4 * n;
      } else {
        const n = s32(code, base + 4);
        insn.targets = [def];
        const keys: number[] = [];
        for (let i = 0; i < n; i++) {
          keys.push(s32(code, base + 8 + 8 * i));
          insn.targets.push(pc + s32(code, base + 12 + 8 * i));
        }
        insn.sw = { keys };
        len = 1 + pad + 8 + 8 * n;
      }
    } else if (isBranch2(op)) insn.targets = [pc + s16(code, pc + 1)];
    else if (op === 0xc8 || op === 0xc9) insn.targets = [pc + s32(code, pc + 1)];
    if (len <= 0) throw new Error(`bytecode: bad length at ${pc} (op 0x${op.toString(16)})`);
    insn.len = len;
    out.push(insn);
    pc += len;
  }
  if (pc !== code.length) throw new Error("bytecode: last instruction runs past the end");
  return out;
}

/** Edits of one method's code, applied together by build(). */
export class CodeEditor {
  readonly insns: Insn[];
  private readonly byPc = new Map<number, number>();
  private readonly pre = new Map<number, number[]>();
  private readonly post = new Map<number, number[]>();
  private readonly repl = new Map<number, number[]>();

  constructor(readonly code: Uint8Array, readonly handlers: ExceptionHandler[] = []) {
    this.insns = decode(code);
    this.insns.forEach((x, i) => this.byPc.set(x.pc, i));
  }

  private at(pc: number): Insn {
    const i = this.byPc.get(pc);
    if (i === undefined) throw new Error(`bytecode: no instruction at ${pc}`);
    return this.insns[i];
  }

  /** Code that runs before the instruction at pc; jumps to pc run it too (code before a return, HEAD). */
  insertBefore(pc: number, bytes: number[]): void {
    this.at(pc);
    this.pre.set(pc, [...(this.pre.get(pc) ?? []), ...bytes]);
  }

  /** Code that runs right after the instruction at pc (not a branch): jumps to the next instruction skip it. */
  insertAfter(pc: number, bytes: number[]): void {
    const x = this.at(pc);
    if (x.targets || x.op === 0xa7 || (x.op >= 0xac && x.op <= 0xb1) || x.op === 0xbf) throw new Error(`bytecode: can't insert after a branch, return or throw (at ${pc})`);
    this.post.set(pc, [...(this.post.get(pc) ?? []), ...bytes]);
  }

  /** Replaces a non-branching instruction (a call redirected to a weave action, a constant...). */
  replace(pc: number, bytes: number[]): void {
    const x = this.at(pc);
    if (x.targets) throw new Error(`bytecode: can't replace a branch (at ${pc})`);
    this.repl.set(pc, bytes);
  }

  /** The new code, handlers moved, and where each old instruction now starts (its pre block's start). */
  build(): { bytes: Uint8Array; handlers: ExceptionHandler[]; map: (oldPc: number) => number } {
    const n = this.insns.length;
    const wideGoto = new Set<number>(); // goto/jsr that need the 4-byte form
    let start = new Int32Array(n + 1); // new pc of each instruction's pre block; [n] = end
    let insnAt = new Int32Array(n); // new pc of the instruction itself
    const bodyLen = (x: Insn, at: number): number => {
      if (this.repl.has(x.pc)) return this.repl.get(x.pc)!.length;
      if (x.op === 0xaa || x.op === 0xab) return x.len - ((4 - ((x.pc + 1) % 4)) % 4) + ((4 - ((at + 1) % 4)) % 4);
      if ((x.op === 0xa7 || x.op === 0xa8) && wideGoto.has(x.pc)) return 5;
      return x.len;
    };
    for (let iter = 0; iter < 8; iter++) {
      let pc = 0;
      for (let i = 0; i < n; i++) {
        const x = this.insns[i];
        start[i] = pc;
        pc += this.pre.get(x.pc)?.length ?? 0;
        insnAt[i] = pc;
        pc += bodyLen(x, pc) + (this.post.get(x.pc)?.length ?? 0);
      }
      start[n] = pc;
      let grew = false;
      for (let i = 0; i < n; i++) {
        const x = this.insns[i];
        if (!x.targets || !isBranch2(x.op)) continue;
        const off = this.target(x.targets[0], start) - insnAt[i];
        if (off < -32768 || off > 32767) {
          if (x.op !== 0xa7 && x.op !== 0xa8) throw new Error(`bytecode: a conditional branch at ${x.pc} is out of 16-bit range after weaving`);
          if (!wideGoto.has(x.pc)) {
            wideGoto.add(x.pc);
            grew = true;
          }
        }
      }
      if (!grew) break;
      start = new Int32Array(start);
      insnAt = new Int32Array(insnAt);
    }
    const out = new Uint8Array(start[n]);
    for (let i = 0; i < n; i++) {
      const x = this.insns[i];
      let p = start[i];
      for (const b of this.pre.get(x.pc) ?? []) out[p++] = b;
      const at = insnAt[i];
      p = this.writeInsn(x, at, out, start);
      for (const b of this.post.get(x.pc) ?? []) out[p++] = b;
    }
    if (start[n] > 65535) throw new Error("bytecode: the woven method is longer than 65535 bytes");
    const map = (oldPc: number) => this.target(oldPc, start);
    const handlers = this.handlers.map((h) => ({ ...h, start: map(h.start), end: map(h.end), handler: map(h.handler) }));
    return { bytes: out, handlers, map };
  }

  /** A jump target's new pc: the start of the target instruction's pre block (or the code's end). */
  private target(oldPc: number, start: Int32Array): number {
    if (oldPc === this.code.length) return start[this.insns.length];
    const i = this.byPc.get(oldPc);
    if (i === undefined) throw new Error(`bytecode: branch into the middle of an instruction (${oldPc})`);
    return start[i];
  }

  private writeInsn(x: Insn, at: number, out: Uint8Array, start: Int32Array): number {
    const w16 = (p: number, v: number) => ((out[p] = (v >> 8) & 0xff), (out[p + 1] = v & 0xff));
    const w32 = (p: number, v: number) => ((out[p] = (v >>> 24) & 0xff), (out[p + 1] = (v >>> 16) & 0xff), (out[p + 2] = (v >>> 8) & 0xff), (out[p + 3] = v & 0xff));
    const r = this.repl.get(x.pc);
    if (r) {
      out.set(r, at);
      return at + r.length;
    }
    if (x.op === 0xaa || x.op === 0xab) {
      out[at] = x.op;
      const pad = (4 - ((at + 1) % 4)) % 4;
      let p = at + 1 + pad;
      const t = x.targets!;
      w32(p, this.target(t[0], start) - at);
      p += 4;
      if (x.op === 0xaa) {
        w32(p, x.sw!.low!);
        w32(p + 4, x.sw!.high!);
        p += 8;
        for (let i = 1; i < t.length; i++, p += 4) w32(p, this.target(t[i], start) - at);
      } else {
        w32(p, x.sw!.keys!.length);
        p += 4;
        for (let i = 0; i < x.sw!.keys!.length; i++, p += 8) {
          w32(p, x.sw!.keys![i]);
          w32(p + 4, this.target(t[i + 1], start) - at);
        }
      }
      return p;
    }
    if (x.targets && isBranch2(x.op)) {
      const off = this.target(x.targets[0], start) - at;
      if ((x.op === 0xa7 || x.op === 0xa8) && (off < -32768 || off > 32767)) {
        out[at] = x.op === 0xa7 ? 0xc8 : 0xc9;
        w32(at + 1, off);
        return at + 5;
      }
      out[at] = x.op;
      w16(at + 1, off);
      return at + 3;
    }
    if (x.op === 0xc8 || x.op === 0xc9) {
      out[at] = x.op;
      w32(at + 1, this.target(x.targets![0], start) - at);
      return at + 5;
    }
    out.set(this.code.subarray(x.pc, x.pc + x.len), at);
    return at + x.len;
  }
}
