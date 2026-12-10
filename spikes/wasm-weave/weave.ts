/**
 * Load-time weaving of a TeaVM Wasm-GC module: the alternative to compiling hooks into the client.
 *
 * The client is built once with no per-mod hooks, only a fixed set of generic natives (LM.java). When
 * the page loads, before the module is compiled, this rewrites the bytes for the mods the player has:
 *   - HEAD hooks: a short prologue in the target function's body calls the generic native, and returns
 *     the hook's value when the mod cancels;
 *   - call-site hooks: one `call` in a function's body is pointed at a new wrapper function;
 *   - bridge members: new exported wrapper functions call any game function from JS.
 * New functions, types and exports are appended, so no existing index changes and only the bodies that
 * change are decoded. Spike quality: what TeaVM's output looks like is the point of the experiment.
 */

// ---- LEB128 ----
export function readU(b: Uint8Array, p: number): [number, number] {
  let r = 0;
  let s = 0;
  for (;;) {
    const x = b[p++];
    r += (x & 0x7f) * 2 ** s;
    s += 7;
    if (!(x & 0x80)) return [r, p];
  }
}
export function readS(b: Uint8Array, p: number): [number, number] {
  let r = 0n;
  let s = 0n;
  let x: number;
  do {
    x = b[p++];
    r |= BigInt(x & 0x7f) << s;
    s += 7n;
  } while (x & 0x80);
  if (x & 0x40) r -= 1n << s;
  return [Number(r), p];
}
export function u(n: number): number[] {
  const o: number[] = [];
  do {
    let x = n % 128;
    n = Math.floor(n / 128);
    if (n) x |= 0x80;
    o.push(x);
  } while (n);
  return o;
}
export function s(n: number): number[] {
  const o: number[] = [];
  let v = BigInt(n);
  for (;;) {
    const x = Number(v & 0x7fn);
    v >>= 7n;
    const done = (v === 0n && !(x & 0x40)) || (v === -1n && x & 0x40);
    o.push(done ? x : x | 0x80);
    if (done) return o;
  }
}
const str = (t: string) => {
  const e = new TextEncoder().encode(t);
  return [...u(e.length), ...e];
};

// ---- types ----
/** A value type as its raw bytes (numbers, or 0x63/0x64 + heap type, or a short ref type). */
type ValType = number[];
function readValType(b: Uint8Array, p: number): [ValType, number] {
  const x = b[p];
  if (x === 0x63 || x === 0x64) {
    const [, q] = readS(b, p + 1);
    return [[...b.subarray(p, q)], q];
  }
  return [[x], p + 1];
}
export interface FuncType {
  params: ValType[];
  results: ValType[];
}

interface Section {
  id: number;
  head: number; // offset of the section id byte
  start: number; // content start
  end: number;
  name?: string;
}

export class WasmModule {
  readonly bytes: Uint8Array;
  readonly sections: Section[] = [];
  /** Function type of every type index that is a func type (others undefined). */
  readonly types: (FuncType | undefined)[] = [];
  readonly funcTypeOf: number[] = []; // per function index (imports first)
  importedFuncs = 0;
  readonly names = new Map<number, string>();
  /** Global names (the name section's subsection 7), by global index (imports first). */
  readonly globalNames = new Map<number, string>();
  /** Type names (subsection 4) and struct field names (subsection 10: type -> field index -> name). */
  readonly typeNames = new Map<number, string>();
  readonly fieldNames = new Map<number, Map<number, string>>();
  /** Struct types' fields, by type index. */
  readonly structs = new Map<number, { type: ValType; mutable: boolean }[]>();
  /** Code section: [body start, body end] per defined function. */
  readonly bodies: [number, number][] = [];

  constructor(bytes: Uint8Array) {
    this.bytes = bytes;
    let p = 8;
    while (p < bytes.length) {
      const id = bytes[p];
      const [size, q] = readU(bytes, p + 1);
      const sec: Section = { id, head: p, start: q, end: q + size };
      if (id === 0) {
        const [n, r] = readU(bytes, q);
        sec.name = new TextDecoder().decode(bytes.subarray(r, r + n));
      }
      this.sections.push(sec);
      p = q + size;
    }
    this.parseTypes();
    this.parseImports();
    this.parseGlobals();
    this.parseFunctions();
    this.parseCode();
    this.parseNames();
  }

  section(id: number, name?: string): Section | undefined {
    return this.sections.find((x) => x.id === id && (name === undefined || x.name === name));
  }

  private parseTypes(): void {
    const sec = this.section(1);
    if (!sec) return;
    const b = this.bytes;
    let [n, p] = readU(b, sec.start);
    const one = (): void => {
      // sub / sub final with supertypes
      if (b[p] === 0x50 || b[p] === 0x4f) {
        p++;
        let k: number;
        [k, p] = readU(b, p);
        for (let i = 0; i < k; i++) [, p] = readU(b, p);
      }
      const form = b[p++];
      if (form === 0x60) {
        const params: ValType[] = [];
        const results: ValType[] = [];
        let k: number;
        [k, p] = readU(b, p);
        for (let i = 0; i < k; i++) {
          let t: ValType;
          [t, p] = readValType(b, p);
          params.push(t);
        }
        [k, p] = readU(b, p);
        for (let i = 0; i < k; i++) {
          let t: ValType;
          [t, p] = readValType(b, p);
          results.push(t);
        }
        this.types.push({ params, results });
      } else if (form === 0x5f) {
        let k: number;
        [k, p] = readU(b, p);
        const fields: { type: ValType; mutable: boolean }[] = [];
        for (let i = 0; i < k; i++) {
          let t: ValType;
          if (b[p] === 0x78 || b[p] === 0x77) t = [b[p++]];
          else [t, p] = readValType(b, p);
          fields.push({ type: t, mutable: b[p++] === 1 });
        }
        this.structs.set(this.types.length, fields);
        this.types.push(undefined);
      } else if (form === 0x5e) {
        if (b[p] === 0x78 || b[p] === 0x77) p++;
        else [, p] = readValType(b, p);
        p++;
        this.types.push(undefined);
      } else throw new Error(`type form 0x${form.toString(16)}`);
    };
    for (let i = 0; i < n; i++) {
      if (b[p] === 0x4e) {
        p++;
        let k: number;
        [k, p] = readU(b, p);
        for (let j = 0; j < k; j++) one();
      } else one();
    }
    void n;
  }

  /** "module.field" of each imported function, by function index. */
  readonly importNames = new Map<number, string>();

  private parseImports(): void {
    const sec = this.section(2);
    if (!sec) return;
    const b = this.bytes;
    const dec = new TextDecoder();
    let [n, p] = readU(b, sec.start);
    for (let i = 0; i < n; i++) {
      let l: number;
      [l, p] = readU(b, p);
      const mod = dec.decode(b.subarray(p, p + l));
      p += l;
      [l, p] = readU(b, p);
      const field = dec.decode(b.subarray(p, p + l));
      p += l;
      const kind = b[p++];
      if (kind === 0) {
        let t: number;
        [t, p] = readU(b, p);
        this.importNames.set(this.importedFuncs, `${mod}.${field}`);
        this.funcTypeOf.push(t);
        this.importedFuncs++;
      } else if (kind === 1) {
        [, p] = readValType(b, p);
        const f = b[p++];
        [, p] = readU(b, p);
        if (f & 1) [, p] = readU(b, p);
      } else if (kind === 2) {
        const f = b[p++];
        [, p] = readU(b, p);
        if (f & 1) [, p] = readU(b, p);
      } else if (kind === 3) {
        const at = p;
        [, p] = readValType(b, p);
        this.globalTypes.push([...b.subarray(at, p)]);
        p++;
      } else if (kind === 4) {
        p++;
        [, p] = readU(b, p);
      } else throw new Error(`import kind ${kind}`);
    }
  }

  /** Value type of every global, by global index (imports first). */
  readonly globalTypes: ValType[] = [];

  private parseGlobals(): void {
    const sec = this.section(6);
    if (!sec) return;
    const b = this.bytes;
    let [n, p] = readU(b, sec.start);
    for (let i = 0; i < n; i++) {
      const at = p;
      [, p] = readValType(b, p);
      this.globalTypes.push([...b.subarray(at, p)]);
      p = walkExpr(b, p + 1, sec.end, () => {}, true);
    }
  }

  private parseFunctions(): void {
    const sec = this.section(3);
    if (!sec) return;
    let [n, p] = readU(this.bytes, sec.start);
    for (let i = 0; i < n; i++) {
      let t: number;
      [t, p] = readU(this.bytes, p);
      this.funcTypeOf.push(t);
    }
  }

  private parseCode(): void {
    const sec = this.section(10);
    if (!sec) return;
    let [n, p] = readU(this.bytes, sec.start);
    for (let i = 0; i < n; i++) {
      let size: number;
      [size, p] = readU(this.bytes, p);
      this.bodies.push([p, p + size]);
      p += size;
    }
  }

  private parseNames(): void {
    const sec = this.section(0, "name");
    if (!sec) return;
    const b = this.bytes;
    let [l, p] = readU(b, sec.start);
    p += l;
    while (p < sec.end) {
      const id = b[p++];
      let size: number;
      [size, p] = readU(b, p);
      if (id === 10) {
        // Indirect name map: for each type, its fields' names.
        let [n, q] = readU(b, p);
        for (let i = 0; i < n; i++) {
          let t: number;
          let k: number;
          [t, q] = readU(b, q);
          [k, q] = readU(b, q);
          const fm = new Map<number, string>();
          for (let j = 0; j < k; j++) {
            let idx: number;
            let len: number;
            [idx, q] = readU(b, q);
            [len, q] = readU(b, q);
            fm.set(idx, new TextDecoder().decode(b.subarray(q, q + len)));
            q += len;
          }
          this.fieldNames.set(t, fm);
        }
      }
      if (id === 1 || id === 7 || id === 4) {
        const into = id === 1 ? this.names : id === 7 ? this.globalNames : this.typeNames;
        let [n, q] = readU(b, p);
        for (let i = 0; i < n; i++) {
          let idx: number;
          let len: number;
          [idx, q] = readU(b, q);
          [len, q] = readU(b, q);
          into.set(idx, new TextDecoder().decode(b.subarray(q, q + len)));
          q += len;
        }
      }
      p += size;
    }
  }

  /** Function indices whose name matches. */
  find(re: RegExp): number[] {
    const out: number[] = [];
    for (const [i, n] of this.importNames) if (!this.names.has(i) && re.test(n)) out.push(i);
    for (const [i, n] of this.names) if (re.test(n)) out.push(i);
    return out;
  }

  typeOfFunc(f: number): FuncType {
    const t = this.types[this.funcTypeOf[f]];
    if (!t) throw new Error(`function ${f} has no func type`);
    return t;
  }
}

// ---- instruction walking (only for bodies that change) ----
/** Calls `on(op offset, opcode, immediates end)` for every instruction of a body's expression. */
export function walkBody(b: Uint8Array, start: number, end: number, on: (at: number, op: number, next: number, imm: number) => void): number {
  let [n, p] = readU(b, start);
  for (let i = 0; i < n; i++) {
    [, p] = readU(b, p);
    [, p] = readValType(b, p);
  }
  const exprStart = p;
  walkExpr(b, p, end, on);
  return exprStart;
}

/**
 * The instructions of an expression from p; with untilEnd, stops after the `end` that closes it (a
 * constant expression, e.g. a global's initializer) and returns the position after it.
 */
export function walkExpr(b: Uint8Array, p: number, end: number, on: (at: number, op: number, next: number, imm: number) => void, untilEnd = false): number {
  let depth = 0;
  const blockType = (q: number): number => {
    const x = b[q];
    if (x === 0x40) return q + 1;
    if (x === 0x63 || x === 0x64) return readS(b, q + 1)[1];
    if (x >= 0x69 && x <= 0x7f) return q + 1;
    return readS(b, q)[1];
  };
  const heap = (q: number) => readS(b, q)[1];
  const U = (q: number) => readU(b, q)[1];
  while (p < end) {
    const at = p;
    const op = b[p++];
    let imm = -1;
    switch (op) {
      case 0x02: case 0x03: case 0x04: case 0x06:
        p = blockType(p);
        break;
      case 0x07: case 0x08: case 0x09: case 0x0c: case 0x0d: case 0x18: case 0x14: case 0x15: case 0xd5: case 0xd6:
      case 0x20: case 0x21: case 0x22: case 0x23: case 0x24: case 0x25: case 0x26: case 0x3f: case 0x40:
        p = U(p);
        break;
      case 0x10: case 0x12: case 0xd2:
        [imm, p] = readU(b, p);
        break;
      case 0x0e: {
        let k: number;
        [k, p] = readU(b, p);
        for (let j = 0; j <= k; j++) p = U(p);
        break;
      }
      case 0x11: case 0x13:
        p = U(U(p));
        break;
      case 0x1c: {
        let k: number;
        [k, p] = readU(b, p);
        for (let j = 0; j < k; j++) [, p] = readValType(b, p);
        break;
      }
      case 0x1f: {
        p = blockType(p);
        let k: number;
        [k, p] = readU(b, p);
        for (let j = 0; j < k; j++) {
          const kind = b[p++];
          if (kind === 0 || kind === 1) p = U(p);
          p = U(p);
        }
        break;
      }
      case 0xd0:
        p = heap(p);
        break;
      case 0x41:
        p = readS(b, p)[1];
        break;
      case 0x42:
        p = readS(b, p)[1];
        break;
      case 0x43:
        p += 4;
        break;
      case 0x44:
        p += 8;
        break;
      case 0xfb: {
        let sub: number;
        [sub, p] = readU(b, p);
        if ([0, 1, 6, 7, 11, 12, 13, 14, 16].includes(sub)) p = U(p);
        else if ([2, 3, 4, 5, 8, 9, 10, 17, 18, 19].includes(sub)) p = U(U(p));
        else if (sub >= 20 && sub <= 23) p = heap(p);
        else if (sub === 24 || sub === 25) p = heap(heap(U(p + 1)));
        else if (sub === 15 || (sub >= 26 && sub <= 30)) {
          /* no immediates */
        } else throw new Error(`0xfb ${sub}`);
        break;
      }
      case 0xfc: {
        let sub: number;
        [sub, p] = readU(b, p);
        if (sub <= 7) {
          /* none */
        } else if (sub === 8 || sub === 10 || sub === 12 || sub === 14) p = U(U(p));
        else if (sub === 9 || sub === 11 || sub === 13 || (sub >= 15 && sub <= 17)) p = U(p);
        else throw new Error(`0xfc ${sub}`);
        break;
      }
      default:
        if (op >= 0x28 && op <= 0x3e) {
          let a: number;
          [a, p] = readU(b, p);
          if (a & 0x40) p = U(p);
          p = U(p);
        } else if (op === 0xfd || op === 0xfe) throw new Error(`prefix 0x${op.toString(16)} not handled`);
        else if (!((op >= 0x00 && op <= 0x01) || op === 0x05 || op === 0x0a || op === 0x0b || op === 0x0f || op === 0x19 || op === 0x1a || op === 0x1b || (op >= 0x45 && op <= 0xc4) || op === 0xd1 || op === 0xd3 || op === 0xd4))
          throw new Error(`opcode 0x${op.toString(16)} at ${at}`);
    }
    on(at, op, p, imm);
    if (untilEnd) {
      if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06 || op === 0x1f) depth++;
      else if (op === 0x0b && depth-- === 0) return p;
    }
  }
  return p;
}

// ---- edits ----
export interface Edits {
  /** Bytes to insert at the start of a function's expression (after its locals). */
  prologue: Map<number, number[]>;
  /**
   * In function f, the nth `call target` (0-based) is pointed at newTarget; `prefix` goes right before the
   * call (more arguments for newTarget), `suffix` right after it.
   */
  redirects: { f: number; target: number; ordinal: number; newTarget: number; prefix?: number[]; suffix?: number[] }[];
  /** New functions: type index, locals (raw entries), expression bytes ending with 0x0b. */
  newFuncs: { type: number; locals: number[]; expr: number[] }[];
  /** New func types (appended). */
  newTypes: FuncType[];
  /** New exports of functions. */
  newExports: { name: string; func: number }[];
  /**
   * Void functions only: code inserted before each `return` (returns, RETURN hooks) and before the
   * body's final `end` (tail, TAIL hooks; also before a `return` that is the body's last instruction).
   */
  exits?: Map<number, { returns: number[]; tail: number[] }>;
}

export function newEdits(): Edits {
  return { prologue: new Map(), redirects: [], newFuncs: [], newTypes: [], newExports: [] };
}

/** A new function (its own new func type); returns its function index. Locals as raw entries ([0]: none). */
export function addFunc(m: WasmModule, e: Edits, type: FuncType, locals: number[], expr: number[]): number {
  e.newTypes.push(type);
  e.newFuncs.push({ type: m.types.length + e.newTypes.length - 1, locals, expr });
  return m.importedFuncs + m.bodies.length + e.newFuncs.length - 1;
}

/**
 * A copy of defined function f's body as built (prologues and other edits to f don't reach it), same
 * type; returns its index. With a prologue on f that calls the copy and returns, f becomes a wrapper:
 * code before and after the original (woven hooks that change a method's value).
 */
export function addCopy(m: WasmModule, e: Edits, f: number): number {
  const [bs, be] = m.bodies[f - m.importedFuncs];
  // The call-site redirects already set for f apply to its copy too (the copy is the code that runs).
  const want = e.redirects.filter((r) => r.f === f);
  let expr: number[];
  if (!want.length) expr = [...m.bytes.subarray(bs, be)];
  else {
    const counts = new Map<number, number>();
    const swaps: [number, number, number[]][] = [];
    walkBody(m.bytes, bs, be, (at, op, next, imm) => {
      if (op !== 0x10) return;
      const c = counts.get(imm) ?? 0;
      counts.set(imm, c + 1);
      const r = want.find((x) => x.target === imm && x.ordinal === c);
      if (r) swaps.push([at, next, [...(r.prefix ?? []), 0x10, ...u(r.newTarget), ...(r.suffix ?? [])]]);
    });
    if (swaps.length !== want.length) throw new Error(`function ${f}: copy found ${swaps.length} of ${want.length} call sites`);
    expr = [];
    let k = bs;
    for (const [at, next, code] of swaps) {
      expr.push(...m.bytes.subarray(k, at), ...code);
      k = next;
    }
    expr.push(...m.bytes.subarray(k, be));
  }
  e.newFuncs.push({ type: m.funcTypeOf[f], locals: [], expr });
  return m.importedFuncs + m.bodies.length + e.newFuncs.length - 1;
}


/** Output built from chunks: untouched ranges are views of the input (no per-byte copying). */
class Out {
  readonly parts: Uint8Array[] = [];
  size = 0;
  add(x: Uint8Array | number[]): void {
    const a = x instanceof Uint8Array ? x : Uint8Array.from(x);
    this.parts.push(a);
    this.size += a.length;
  }
  join(): Uint8Array {
    const r = new Uint8Array(this.size);
    let o = 0;
    for (const p of this.parts) {
      r.set(p, o);
      o += p.length;
    }
    return r;
  }
}

/**
 * Applies the edits; returns the new module bytes. Only edited sections are rebuilt, and in the code
 * section only edited bodies: runs of untouched bodies are copied as one slice (a 134 MB client is
 * mostly one memcpy).
 */
export function applyEdits(m: WasmModule, e: Edits): Uint8Array {
  const b = m.bytes;
  const out = new Out();
  out.add(b.subarray(0, 8));
  const section = (id: number, body: Out) => {
    out.add([id, ...u(body.size)]);
    for (const p of body.parts) out.add(p);
  };
  for (const sec of m.sections) {
    if (sec.id === 1 && e.newTypes.length) {
      const [n, p] = readU(b, sec.start);
      const o = new Out();
      o.add(u(n + e.newTypes.length));
      o.add(b.subarray(p, sec.end));
      o.add(e.newTypes.flatMap((t) => [0x60, ...u(t.params.length), ...t.params.flat(), ...u(t.results.length), ...t.results.flat()]));
      section(1, o);
    } else if (sec.id === 3 && e.newFuncs.length) {
      const [n, p] = readU(b, sec.start);
      const o = new Out();
      o.add(u(n + e.newFuncs.length));
      o.add(b.subarray(p, sec.end));
      o.add(e.newFuncs.flatMap((f) => u(f.type)));
      section(3, o);
    } else if (sec.id === 7 && e.newExports.length) {
      const [n, p] = readU(b, sec.start);
      const o = new Out();
      o.add(u(n + e.newExports.length));
      o.add(b.subarray(p, sec.end));
      o.add(e.newExports.flatMap((x) => [...str(x.name), 0, ...u(x.func)]));
      section(7, o);
    } else if (sec.id === 10) {
      const o = new Out();
      o.add(u(m.bodies.length + e.newFuncs.length));
      const touched = new Set<number>([...e.prologue.keys(), ...e.redirects.map((r) => r.f), ...(e.exits?.keys() ?? [])]);
      // Start of the current run of untouched bodies (their size prefixes included), or -1.
      let runStart = -1;
      let runEnd = -1;
      const flush = () => {
        if (runStart >= 0) o.add(b.subarray(runStart, runEnd));
        runStart = -1;
      };
      // Each body's size prefix starts right after the previous body ends.
      let prefix = readU(b, sec.start)[1];
      for (let i = 0; i < m.bodies.length; i++) {
        const f = i + m.importedFuncs;
        const [bs, be] = m.bodies[i];
        if (!touched.has(f)) {
          if (runStart < 0) runStart = prefix;
          runEnd = be;
          prefix = be;
          continue;
        }
        flush();
        prefix = be;
        const swaps = new Map<number, [number, number, number[], number[]]>();
        const counts = new Map<number, number>();
        const want = e.redirects.filter((r) => r.f === f);
        const exit = e.exits?.get(f);
        const returns: number[] = [];
        let lastOp = -1;
        let lastOpCode = -1;
        const exprStart = walkBody(b, bs, be, (at, op, next, imm) => {
          if (at < be - 1) {
            lastOp = at;
            lastOpCode = op;
          }
          if (op === 0x0f) returns.push(at);
          if (op !== 0x10) return;
          const c = counts.get(imm) ?? 0;
          counts.set(imm, c + 1);
          const r = want.find((x) => x.target === imm && x.ordinal === c);
          if (r) swaps.set(at, [next, r.newTarget, r.prefix ?? [], r.suffix ?? []]);
        });
        if (swaps.size !== want.length) throw new Error(`function ${f}: found ${swaps.size} of ${want.length} call sites`);
        // Inserts at a position: [position, bytes] (before the instruction there).
        const inserts: [number, number[]][] = [];
        if (exit) {
          const finalReturn = lastOpCode === 0x0f ? lastOp : -1;
          for (const at of returns) inserts.push([at, at === finalReturn ? [...exit.returns, ...exit.tail] : exit.returns]);
          if (finalReturn < 0) inserts.push([be - 1, [...exit.returns, ...exit.tail]]);
        }
        const body = new Out();
        body.add(b.subarray(bs, exprStart));
        body.add(e.prologue.get(f) ?? []);
        let k = exprStart;
        const ops: [number, () => void][] = [
          ...[...swaps].map(([at, [next, nt, prefix, suffix]]): [number, () => void] => [at, () => {
            body.add(b.subarray(k, at));
            body.add([...prefix, 0x10, ...u(nt), ...suffix]);
            k = next;
          }]),
          ...inserts.map(([at, code]): [number, () => void] => [at, () => {
            body.add(b.subarray(k, at));
            body.add(code);
            k = at;
          }]),
        ];
        for (const [, run] of ops.sort((x, y) => x[0] - y[0])) run();
        body.add(b.subarray(k, be));
        o.add(u(body.size));
        for (const p of body.parts) o.add(p);
      }
      flush();
      for (const f of e.newFuncs) {
        const body = [...f.locals, ...f.expr];
        o.add([...u(body.length), ...body]);
      }
      section(10, o);
    } else {
      out.add(b.subarray(sec.head, sec.end));
    }
  }
  return out.join();
}

/** Instruction helpers for woven code. */
export const I = {
  localGet: (i: number) => [0x20, ...u(i)],
  i32: (v: number) => [0x41, ...s(v)],
  call: (f: number) => [0x10, ...u(f)],
  ifVoid: [0x04, 0x40],
  localSet: (i: number) => [0x21, ...u(i)],
  drop: [0x1a],
  end: [0x0b],
  ret: [0x0f],
  refCastNull: (t: ValType) => {
    // t is (ref null ht) / (ref ht) as 0x63/0x64 + heap type bytes
    const heapBytes = t.slice(1);
    return [0xfb, ...u(t[0] === 0x63 ? 23 : 22), ...heapBytes];
  },
};

/** Full decode of every body (to measure how long a whole-module pass would take). */
export function decodeAll(m: WasmModule): { functions: number; instructions: number; failed: number; firstError?: string } {
  let instructions = 0;
  let failed = 0;
  let firstError: string | undefined;
  for (const [bs, be] of m.bodies) {
    try {
      walkBody(m.bytes, bs, be, () => instructions++);
    } catch (err) {
      failed++;
      firstError ??= String(err);
    }
  }
  return { functions: m.bodies.length, instructions, failed, firstError };
}
