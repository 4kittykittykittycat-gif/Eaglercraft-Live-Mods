/**
 * Rewrites a method's Code attribute: replace instructions with new byte sequences and re-layout the
 * method, fixing every offset that depends on layout:
 *   branch and switch offsets (switch padding is recomputed), the exception table, StackMapTable
 *   frame offsets (and Uninitialized(offset) entries), LineNumberTable, LocalVariable(Type)Table.
 *
 * Contract for edits: a replacement must be branch-free and leave the operand stack and locals exactly
 * as the original instruction did, and must not need more stack than max_stack allows. Under that
 * contract every existing frame stays valid, so frames are only moved, never recomputed.
 */
import { ByteReader } from "../bytes.ts";
import { FormatError } from "../errors.ts";
import { ByteWriter, type Pool, type RawAttr } from "./rawclass.ts";

export interface CodeAttr {
  maxStack: number;
  maxLocals: number;
  code: Uint8Array;
  handlers: { start: number; end: number; handler: number; catchType: number }[];
  attrs: RawAttr[];
}

export function readCode(data: Uint8Array, readAttrs: (r: ByteReader) => RawAttr[]): CodeAttr {
  const r = new ByteReader(data, "Code");
  const maxStack = r.u2();
  const maxLocals = r.u2();
  const code = r.take(r.u4());
  const handlers: CodeAttr["handlers"] = [];
  for (let n = r.u2(); n > 0; n--) handlers.push({ start: r.u2(), end: r.u2(), handler: r.u2(), catchType: r.u2() });
  return { maxStack, maxLocals, code, handlers, attrs: readAttrs(r) };
}

export function writeCode(c: CodeAttr): Uint8Array {
  const w = new ByteWriter();
  w.u2(c.maxStack);
  w.u2(c.maxLocals);
  w.u4(c.code.length);
  w.raw(c.code);
  w.u2(c.handlers.length);
  for (const h of c.handlers) {
    w.u2(h.start);
    w.u2(h.end);
    w.u2(h.handler);
    w.u2(h.catchType);
  }
  w.u2(c.attrs.length);
  for (const a of c.attrs) {
    w.u2(a.nameIdx);
    w.u4(a.data.length);
    w.raw(a.data);
  }
  return w.bytes();
}

// ---------------------------------------------------------------------------------------------
// Instruction walking

const LEN = new Int8Array(256);
(() => {
  const set = (a: number, b: number, n: number) => {
    for (let i = a; i <= b; i++) LEN[i] = n;
  };
  set(0x00, 0x0f, 1);
  LEN[0x10] = 2;
  LEN[0x11] = 3;
  LEN[0x12] = 2;
  set(0x13, 0x14, 3);
  set(0x15, 0x19, 2);
  set(0x1a, 0x35, 1);
  set(0x36, 0x3a, 2);
  set(0x3b, 0x83, 1);
  LEN[0x84] = 3;
  set(0x85, 0x98, 1);
  set(0x99, 0xa8, 3);
  LEN[0xa9] = 2;
  LEN[0xaa] = -1;
  LEN[0xab] = -1;
  set(0xac, 0xb1, 1);
  set(0xb2, 0xb8, 3);
  LEN[0xb9] = 5;
  LEN[0xba] = 5;
  LEN[0xbb] = 3;
  LEN[0xbc] = 2;
  LEN[0xbd] = 3;
  set(0xbe, 0xbf, 1);
  set(0xc0, 0xc1, 3);
  set(0xc2, 0xc3, 1);
  LEN[0xc4] = -1;
  LEN[0xc5] = 4;
  set(0xc6, 0xc7, 3);
  set(0xc8, 0xc9, 5);
})();

const s4 = (b: Uint8Array, o: number) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3];
const u2 = (b: Uint8Array, o: number) => (b[o] << 8) | b[o + 1];
const s2 = (b: Uint8Array, o: number) => (u2(b, o) << 16) >> 16;

export function insnLength(code: Uint8Array, pc: number): number {
  const op = code[pc];
  const n = LEN[op];
  if (n > 0) return n;
  if (op === 0xc4) return code[pc + 1] === 0x84 ? 6 : 4;
  if (op === 0xaa || op === 0xab) {
    const p = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
    if (op === 0xaa) return p + 12 + (s4(code, p + 8) - s4(code, p + 4) + 1) * 4 - pc;
    return p + 8 + s4(code, p + 4) * 8 - pc;
  }
  throw new FormatError("BAD_CODE", `invalid opcode 0x${op.toString(16)} at ${pc}`);
}

/** Start offsets of all instructions, in order. */
export function instructions(code: Uint8Array): number[] {
  const out: number[] = [];
  for (let pc = 0; pc < code.length; pc += insnLength(code, pc)) out.push(pc);
  return out;
}

const isBranch16 = (op: number) => (op >= 0x99 && op <= 0xa8) || op === 0xc6 || op === 0xc7;
const isBranch32 = (op: number) => op === 0xc8 || op === 0xc9;

// ---------------------------------------------------------------------------------------------
// Rewriting

/** oldPc -> bytes replacing the whole instruction at oldPc. */
export type Edits = Map<number, Uint8Array>;

export function rewriteCode(c: CodeAttr, edits: Edits, pool: Pool): CodeAttr {
  const old = c.code;
  const starts = instructions(old);
  for (const pc of edits.keys()) if (!starts.includes(pc)) throw new FormatError("BAD_EDIT", `edit at ${pc} is not an instruction start`);

  // Layout: new start of every old instruction (and of the end of code).
  const map = new Map<number, number>();
  let cur = 0;
  for (const pc of starts) {
    map.set(pc, cur);
    const e = edits.get(pc);
    if (e) cur += e.length;
    else if (old[pc] === 0xaa || old[pc] === 0xab) cur += switchLength(old, pc, cur);
    else cur += insnLength(old, pc);
  }
  map.set(old.length, cur);
  const at = (pc: number) => {
    const v = map.get(pc);
    if (v === undefined) throw new FormatError("BAD_CODE", `offset ${pc} is not an instruction boundary`);
    return v;
  };

  // Emit.
  const out = new Uint8Array(cur);
  for (const pc of starts) {
    const np = at(pc);
    const e = edits.get(pc);
    const op = old[pc];
    if (e) {
      out.set(e, np);
    } else if (isBranch16(op)) {
      out[np] = op;
      const off = at(pc + s2(old, pc + 1)) - np;
      if (off < -32768 || off > 32767) throw new FormatError("TOO_LARGE", "branch offset overflow after rewriting (method too large to hook)");
      out[np + 1] = (off >> 8) & 0xff;
      out[np + 2] = off & 0xff;
    } else if (isBranch32(op)) {
      out[np] = op;
      writeS4(out, np + 1, at(pc + s4(old, pc + 1)) - np);
    } else if (op === 0xaa || op === 0xab) {
      out[np] = op;
      const po = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
      let pn = np + 1 + ((4 - ((np + 1) % 4)) % 4);
      writeS4(out, pn, at(pc + s4(old, po)) - np); // default
      if (op === 0xaa) {
        const lo = s4(old, po + 4), hi = s4(old, po + 8);
        writeS4(out, pn + 4, lo);
        writeS4(out, pn + 8, hi);
        for (let k = 0; k <= hi - lo; k++) writeS4(out, pn + 12 + k * 4, at(pc + s4(old, po + 12 + k * 4)) - np);
      } else {
        const n = s4(old, po + 4);
        writeS4(out, pn + 4, n);
        pn += 8;
        for (let k = 0; k < n; k++) {
          writeS4(out, pn + k * 8, s4(old, po + 8 + k * 8));
          writeS4(out, pn + k * 8 + 4, at(pc + s4(old, po + 8 + k * 8 + 4)) - np);
        }
      }
    } else {
      out.set(old.subarray(pc, pc + insnLength(old, pc)), np);
    }
  }

  const handlers = c.handlers.map((h) => ({ start: at(h.start), end: at(h.end), handler: at(h.handler), catchType: h.catchType }));

  const attrs: RawAttr[] = [];
  for (const a of c.attrs) {
    switch (a.name) {
      case "StackMapTable":
        attrs.push({ ...a, data: remapFrames(a.data, at) });
        break;
      case "LineNumberTable":
        attrs.push({ ...a, data: remapPairs(a.data, at) });
        break;
      case "LocalVariableTable":
      case "LocalVariableTypeTable":
        attrs.push({ ...a, data: remapLocals(a.data, at) });
        break;
      case "RuntimeVisibleTypeAnnotations":
      case "RuntimeInvisibleTypeAnnotations":
        break; // offset-bearing debug metadata: dropped rather than risk stale offsets
      default:
        attrs.push(a);
    }
  }
  void pool;
  return { ...c, code: out, handlers, attrs };
}

function switchLength(old: Uint8Array, pc: number, newPc: number): number {
  const po = pc + 1 + ((4 - ((pc + 1) % 4)) % 4);
  const pn = newPc + 1 + ((4 - ((newPc + 1) % 4)) % 4);
  const body = old[pc] === 0xaa ? 12 + (s4(old, po + 8) - s4(old, po + 4) + 1) * 4 : 8 + s4(old, po + 4) * 8;
  return pn - newPc + body;
}

function writeS4(b: Uint8Array, o: number, v: number): void {
  b[o] = (v >>> 24) & 0xff;
  b[o + 1] = (v >>> 16) & 0xff;
  b[o + 2] = (v >>> 8) & 0xff;
  b[o + 3] = v & 0xff;
}

/** StackMapTable: keep every frame's kind and contents; recompute offset deltas (widening to the extended form when needed). */
function remapFrames(data: Uint8Array, at: (pc: number) => number): Uint8Array {
  const r = new ByteReader(data, "StackMapTable");
  const w = new ByteWriter();
  const n = r.u2();
  w.u2(n);
  let prevOld = -1;
  let prevNew = -1;
  const vtypes = (count: number, out: ByteWriter) => {
    for (let k = 0; k < count; k++) {
      const t = r.u1();
      out.u1(t);
      if (t === 7) out.u2(r.u2()); // Object(cpool index)
      else if (t === 8) out.u2(at(r.u2())); // Uninitialized(offset of the `new`)
    }
  };
  for (let i = 0; i < n; i++) {
    const type = r.u1();
    let delta: number;
    if (type < 64) delta = type;
    else if (type < 128) delta = type - 64;
    else if (type >= 247) delta = r.u2();
    else throw new FormatError("BAD_FRAME", `reserved frame type ${type}`);
    const oldOff = prevOld + delta + 1;
    const newOff = at(oldOff);
    const nd = newOff - prevNew - 1;
    prevOld = oldOff;
    prevNew = newOff;
    if (type < 64) {
      if (nd < 64) w.u1(nd);
      else {
        w.u1(251);
        w.u2(nd);
      }
    } else if (type < 128) {
      if (nd < 64) w.u1(64 + nd);
      else {
        w.u1(247);
        w.u2(nd);
      }
      vtypes(1, w);
    } else {
      w.u1(type);
      w.u2(nd);
      if (type === 247) vtypes(1, w);
      else if (type >= 252 && type <= 254) vtypes(type - 251, w);
      else if (type === 255) {
        const nl = r.u2();
        w.u2(nl);
        vtypes(nl, w);
        const ns = r.u2();
        w.u2(ns);
        vtypes(ns, w);
      }
    }
  }
  if (r.remaining !== 0) throw new FormatError("BAD_FRAME", "trailing bytes in StackMapTable");
  return w.bytes();
}

function remapPairs(data: Uint8Array, at: (pc: number) => number): Uint8Array {
  const r = new ByteReader(data, "LineNumberTable");
  const w = new ByteWriter();
  const n = r.u2();
  w.u2(n);
  for (let i = 0; i < n; i++) {
    w.u2(at(r.u2()));
    w.u2(r.u2());
  }
  return w.bytes();
}

function remapLocals(data: Uint8Array, at: (pc: number) => number): Uint8Array {
  const r = new ByteReader(data, "LocalVariableTable");
  const w = new ByteWriter();
  const n = r.u2();
  w.u2(n);
  for (let i = 0; i < n; i++) {
    const start = r.u2();
    const len = r.u2();
    const ns = at(start);
    w.u2(ns);
    w.u2(at(start + len) - ns);
    w.u2(r.u2());
    w.u2(r.u2());
    w.u2(r.u2());
  }
  return w.bytes();
}

/** Offsets of the StackMapTable's frames (branch targets and handler starts) in a Code attribute. */
export function frameOffsets(c: CodeAttr): number[] {
  const a = c.attrs.find((x) => x.name === "StackMapTable");
  if (!a) return [];
  const r = new ByteReader(a.data, "StackMapTable");
  const out: number[] = [];
  const skip = (count: number) => {
    for (let k = 0; k < count; k++) {
      const t = r.u1();
      if (t === 7 || t === 8) r.u2();
    }
  };
  let prev = -1;
  for (let n = r.u2(), i = 0; i < n; i++) {
    const type = r.u1();
    let delta: number;
    if (type < 64) delta = type;
    else if (type < 128) {
      delta = type - 64;
      skip(1);
    } else {
      delta = r.u2();
      if (type === 247) skip(1);
      else if (type >= 252 && type <= 254) skip(type - 251);
      else if (type === 255) {
        skip(r.u2());
        skip(r.u2());
      }
    }
    prev = prev + delta + 1;
    out.push(prev);
  }
  return out;
}

/** One LocalVariableTable entry: the variable in `slot` holds a `desc` value for pc in [start, start + length). */
export interface LocalVar {
  start: number;
  length: number;
  name: string;
  desc: string;
  slot: number;
}

/** The method's LocalVariableTable (empty when the class was compiled without it). */
export function localVariables(c: CodeAttr, utf8: (i: number) => string): LocalVar[] {
  const out: LocalVar[] = [];
  for (const a of c.attrs) {
    if (a.name !== "LocalVariableTable") continue;
    const r = new ByteReader(a.data, "LocalVariableTable");
    for (let n = r.u2(); n > 0; n--) {
      const start = r.u2(), length = r.u2(), name = utf8(r.u2()), desc = utf8(r.u2()), slot = r.u2();
      out.push({ start, length, name, desc, slot });
    }
  }
  return out;
}

/** Loads local `slot` of type `desc` (iload/lload/fload/dload/aload, short or wide form). */
export function loadLocal(desc: string, slot: number): Uint8Array {
  const base = desc === "J" ? 0x16 : desc === "F" ? 0x17 : desc === "D" ? 0x18 : desc.length === 1 ? 0x15 : 0x19;
  const short = desc === "J" ? 0x1e : desc === "F" ? 0x22 : desc === "D" ? 0x26 : desc.length === 1 ? 0x1a : 0x2a;
  if (slot <= 3) return Uint8Array.of(short + slot);
  if (slot <= 255) return Uint8Array.of(base, slot);
  return Uint8Array.of(0xc4, base, slot >> 8, slot & 0xff);
}

export function storeLocal(desc: string, slot: number): Uint8Array {
  const base = desc === "J" ? 0x37 : desc === "F" ? 0x38 : desc === "D" ? 0x39 : desc.length === 1 ? 0x36 : 0x3a;
  const short = desc === "J" ? 0x3f : desc === "F" ? 0x43 : desc === "D" ? 0x47 : desc.length === 1 ? 0x3b : 0x4b;
  if (slot <= 3) return Uint8Array.of(short + slot);
  if (slot <= 255) return Uint8Array.of(base, slot);
  return Uint8Array.of(0xc4, base, slot >> 8, slot & 0xff);
}

/** A local-variable store or load at pc: its slot and kind ("I" for int-like, "J", "F", "D", "A"), or null. */
export function localAccess(code: Uint8Array, pc: number): { store: boolean; slot: number; kind: string } | null {
  let op = code[pc];
  let wide = false;
  if (op === 0xc4) {
    wide = true;
    op = code[pc + 1];
  }
  const kinds = "IJFDA";
  const idx = (o: number) => (wide ? (code[o] << 8) | code[o + 1] : code[o]);
  if (op >= 0x15 && op <= 0x19) return { store: false, slot: idx(pc + (wide ? 2 : 1)), kind: kinds[op - 0x15] };
  if (op >= 0x1a && op <= 0x2d) return { store: false, slot: (op - 0x1a) % 4, kind: kinds[Math.floor((op - 0x1a) / 4)] };
  if (op >= 0x36 && op <= 0x3a) return { store: true, slot: idx(pc + (wide ? 2 : 1)), kind: kinds[op - 0x36] };
  if (op >= 0x3b && op <= 0x4e) return { store: true, slot: (op - 0x3b) % 4, kind: kinds[Math.floor((op - 0x3b) / 4)] };
  return null;
}

/**
 * The method's local variable types at each stack map frame (entries in frame order: a long or double
 * is one entry spanning two slots). Types are descriptors ("I", "J", "F", "D", "Lpkg/C;", "[I"), or
 * null where the verifier has no usable type (top, null, uninitialized).
 */
export function frameLocals(c: CodeAttr, className: (i: number) => string, initial: (string | null)[]): { offset: number; locals: (string | null)[] }[] {
  const a = c.attrs.find((x) => x.name === "StackMapTable");
  const out: { offset: number; locals: (string | null)[] }[] = [{ offset: 0, locals: [...initial] }];
  if (!a) return out;
  const r = new ByteReader(a.data, "StackMapTable");
  const vtype = (): string | null => {
    const t = r.u1();
    switch (t) {
      case 1:
        return "I";
      case 2:
        return "F";
      case 3:
        return "D";
      case 4:
        return "J";
      case 7: {
        const n = className(r.u2());
        return n.startsWith("[") ? n : `L${n};`;
      }
      case 8:
        r.u2();
        return null;
      default:
        return null; // top, null, uninitializedThis
    }
  };
  let locals = [...initial];
  let prev = -1;
  for (let n = r.u2(), i = 0; i < n; i++) {
    const type = r.u1();
    let delta: number;
    if (type < 64) delta = type;
    else if (type < 128) {
      delta = type - 64;
      vtype();
    } else {
      delta = r.u2();
      if (type === 247) vtype();
      else if (type >= 248 && type <= 250) locals = locals.slice(0, Math.max(0, locals.length - (251 - type)));
      else if (type >= 252 && type <= 254) for (let k = 0; k < type - 251; k++) locals.push(vtype());
      else if (type === 255) {
        locals = [];
        for (let k = r.u2(); k > 0; k--) locals.push(vtype());
        for (let k = r.u2(); k > 0; k--) vtype();
      }
    }
    prev = prev + delta + 1;
    out.push({ offset: prev, locals: [...locals] });
  }
  return out;
}

/** Frame entries -> slot -> type (a long/double takes its slot and the next). */
export function slotsOf(entries: (string | null)[]): Map<number, string> {
  const m = new Map<number, string>();
  let slot = 0;
  for (const e of entries) {
    if (e) m.set(slot, e);
    slot += e === "J" || e === "D" ? 2 : 1;
  }
  return m;
}
