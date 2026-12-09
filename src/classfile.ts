/**
 * JVM class-file parser (JVMS chapter 4). Pure TypeScript, no dependencies, runs in browsers and Node.
 * Parses: constant pool, access flags, fields, methods, Code, annotations (visible AND invisible),
 * BootstrapMethods, and walks bytecode to collect every member/class reference with its location.
 */
import { ByteReader, decodeModifiedUtf8 } from "./bytes.ts";
import { FormatError } from "./errors.ts";

export const ACC = {
  PUBLIC: 0x0001,
  PRIVATE: 0x0002,
  PROTECTED: 0x0004,
  STATIC: 0x0008,
  FINAL: 0x0010,
  SYNCHRONIZED: 0x0020,
  NATIVE: 0x0100,
  INTERFACE: 0x0200,
  ABSTRACT: 0x0400,
  ANNOTATION: 0x2000,
  ENUM: 0x4000,
} as const;

/** Oldest and newest class-file major versions we accept. 69 = Java 25. */
export const MIN_MAJOR = 45;
export const MAX_MAJOR = 69;

export type CpEntry =
  | { tag: 0 } // unusable slot (index 0, and the slot after Long/Double)
  | { tag: 1; value: string } // Utf8
  | { tag: 3; value: number } // Integer
  | { tag: 4; value: number } // Float
  | { tag: 5; value: bigint } // Long
  | { tag: 6; value: number } // Double
  | { tag: 7; name: number } // Class
  | { tag: 8; string: number } // String
  | { tag: 9 | 10 | 11; cls: number; nat: number } // Field/Method/InterfaceMethod ref
  | { tag: 12; name: number; desc: number } // NameAndType
  | { tag: 15; kind: number; ref: number } // MethodHandle
  | { tag: 16; desc: number } // MethodType
  | { tag: 17 | 18; bsm: number; nat: number } // Dynamic / InvokeDynamic
  | { tag: 19 | 20; name: number }; // Module / Package

export type ElementValue =
  | { kind: "const"; tag: "B" | "C" | "D" | "F" | "I" | "J" | "S" | "Z" | "s"; value: string | number | bigint | boolean }
  | { kind: "enum"; type: string; name: string }
  | { kind: "class"; desc: string }
  | { kind: "annotation"; value: Annotation }
  | { kind: "array"; values: ElementValue[] };

export interface Annotation {
  /** Field descriptor, e.g. "Lorg/spongepowered/asm/mixin/Mixin;" */
  type: string;
  values: Record<string, ElementValue>;
  /** true = RuntimeVisibleAnnotations, false = RuntimeInvisibleAnnotations (CLASS retention) */
  visible: boolean;
}

export interface MemberRef {
  owner: string; // internal name, e.g. "java/lang/System"
  name: string;
  desc: string;
}

export type CodeRef =
  | ({ op: "field"; opcode: number } & MemberRef)
  | ({ op: "invoke"; opcode: number; itf: boolean } & MemberRef)
  | { op: "indy"; name: string; desc: string; bootstrap: MemberRef | null }
  | { op: "class"; opcode: number; cls: string } // new, anewarray, checkcast, instanceof, multianewarray
  | { op: "ldc"; kind: "string" | "class" | "methodtype" | "methodhandle" | "number" | "dynamic"; value: string };

export interface ExceptionHandler {
  start: number;
  end: number; // exclusive
  handler: number;
  catchType: string | null; // null = catch everything (finally)
}

export interface Code {
  maxStack: number;
  maxLocals: number;
  length: number;
  bytes: Uint8Array;
  handlers: ExceptionHandler[];
  refs: CodeRef[];
  /** The LocalVariableTable when the class has one (javac -g; the official game jar does): live weaving's @ModifyVariable. */
  locals?: LocalVar[];
}

export interface LocalVar {
  /** In scope for start <= pc < start + length. */
  start: number;
  length: number;
  name: string;
  desc: string;
  slot: number;
}

export interface Member {
  access: number;
  name: string;
  desc: string;
  annotations: Annotation[];
  code: Code | null;
  /** Per parameter (methods): their annotations (MixinExtras @Local, @Share...). */
  paramAnnotations?: Annotation[][];
  /** Annotation-type methods: the element's default value. */
  annotationDefault?: ElementValue;
  /** Generic signature (fields: List<String> etc.), when the compiler kept one. */
  signature?: string;
}

export interface ClassFile {
  major: number;
  minor: number;
  access: number;
  name: string;
  superName: string | null;
  interfaces: string[];
  fields: Member[];
  methods: Member[];
  annotations: Annotation[];
  /** All classes referenced through the constant pool (fast "does it touch X" checks). */
  cpClasses: Set<string>;
  /** All member refs in the constant pool. */
  cpMembers: MemberRef[];
  bootstrapMethods: { method: MemberRef | null; args: number[] }[];
  /** Generic signature (type parameters, generic superclass and interfaces), when the compiler kept one. */
  signature?: string;
  pool: CpEntry[];
  cp: ConstantPool;
}

export interface ParseOptions {
  /** Walk bytecode and record references per method. Default true. */
  walkCode?: boolean;
  /** Max bytes accepted for one class file. Default 4 MiB. */
  maxClassBytes?: number;
}

export function parseClass(bytes: Uint8Array, opts: ParseOptions = {}): ClassFile {
  const maxBytes = opts.maxClassBytes ?? 4 * 1024 * 1024;
  if (bytes.length > maxBytes) throw new FormatError("TOO_LARGE", `class file is ${bytes.length} bytes (limit ${maxBytes})`);
  const r = new ByteReader(bytes, "class");
  if (r.u4() !== 0xcafebabe) throw new FormatError("BAD_MAGIC", "not a class file");
  const minor = r.u2();
  const major = r.u2();
  if (major < MIN_MAJOR || major > MAX_MAJOR) {
    throw new FormatError("BAD_VERSION", `class version ${major}.${minor} outside ${MIN_MAJOR}..${MAX_MAJOR}`);
  }

  const pool = readPool(r);
  const cp = new ConstantPool(pool);

  const access = r.u2();
  const name = cp.className(r.u2());
  const superIdx = r.u2();
  const superName = superIdx === 0 ? null : cp.className(superIdx);
  const interfaces: string[] = [];
  for (let n = r.u2(); n > 0; n--) interfaces.push(cp.className(r.u2()));

  // BootstrapMethods is a class attribute that comes AFTER methods, but indy resolution needs it.
  // So: read members raw first, read class attributes, then walk code.
  const rawFields = readMembers(r, cp);
  const rawMethods = readMembers(r, cp);
  const classAttrs = readAttributes(r, cp);
  const sigAttr = classAttrs.get("Signature");
  const classSig = sigAttr && sigAttr.length === 2 ? cp.utf8((sigAttr[0] << 8) | sigAttr[1]) : undefined;

  const bootstrapMethods: ClassFile["bootstrapMethods"] = [];
  const bsmAttr = classAttrs.get("BootstrapMethods");
  if (bsmAttr) {
    const br = new ByteReader(bsmAttr, "BootstrapMethods");
    for (let n = br.u2(); n > 0; n--) {
      const ref = br.u2();
      const args: number[] = [];
      for (let k = br.u2(); k > 0; k--) args.push(br.u2());
      bootstrapMethods.push({ method: cp.methodHandleTarget(ref), args });
    }
  }

  const walk = opts.walkCode ?? true;
  const finish = (m: RawMember): Member => ({
    access: m.access,
    name: m.name,
    desc: m.desc,
    annotations: m.annotations,
    code: m.codeBytes ? parseCode(m.codeBytes, cp, bootstrapMethods, walk) : null,
    ...(m.paramAnnotations ? { paramAnnotations: m.paramAnnotations } : {}),
    ...(m.annotationDefault !== undefined ? { annotationDefault: m.annotationDefault } : {}),
    ...(m.signature !== undefined ? { signature: m.signature } : {}),
  });

  const cpClasses = new Set<string>();
  const cpMembers: MemberRef[] = [];
  for (let i = 1; i < pool.length; i++) {
    const e = pool[i];
    if (e.tag === 7) cpClasses.add(cp.utf8(e.name));
    else if (e.tag === 9 || e.tag === 10 || e.tag === 11) cpMembers.push(cp.memberRef(i));
  }

  return {
    major,
    minor,
    access,
    name,
    superName,
    interfaces,
    fields: rawFields.map(finish),
    methods: rawMethods.map(finish),
    annotations: annotationsFrom(classAttrs, cp),
    cpClasses,
    cpMembers,
    bootstrapMethods,
    pool,
    cp,
    ...(classSig ? { signature: classSig } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// Constant pool

function readPool(r: ByteReader): CpEntry[] {
  const count = r.u2();
  if (count === 0) throw new FormatError("BAD_POOL", "constant_pool_count is 0");
  const pool: CpEntry[] = [{ tag: 0 }];
  for (let i = 1; i < count; i++) {
    const tag = r.u1();
    switch (tag) {
      case 1: {
        const len = r.u2();
        pool.push({ tag: 1, value: decodeModifiedUtf8(r.take(len)) });
        break;
      }
      case 3:
        pool.push({ tag: 3, value: r.s4() });
        break;
      case 4:
        pool.push({ tag: 4, value: r.f4() });
        break;
      case 5:
      case 6:
        pool.push(tag === 5 ? { tag: 5, value: r.s8() } : { tag: 6, value: r.f8() });
        pool.push({ tag: 0 }); // 8-byte constants take two slots (JVMS 4.4.5)
        i++;
        break;
      case 7:
      case 16:
      case 19:
      case 20:
        pool.push(tag === 16 ? { tag, desc: r.u2() } : { tag, name: r.u2() } as CpEntry);
        break;
      case 8:
        pool.push({ tag: 8, string: r.u2() });
        break;
      case 9:
      case 10:
      case 11:
        pool.push({ tag, cls: r.u2(), nat: r.u2() });
        break;
      case 12:
        pool.push({ tag: 12, name: r.u2(), desc: r.u2() });
        break;
      case 15:
        pool.push({ tag: 15, kind: r.u1(), ref: r.u2() });
        break;
      case 17:
      case 18:
        pool.push({ tag, bsm: r.u2(), nat: r.u2() });
        break;
      default:
        throw new FormatError("BAD_POOL", `unknown constant tag ${tag} at index ${i}`);
    }
  }
  if (pool.length !== count) throw new FormatError("BAD_POOL", "pool size mismatch");
  return pool;
}

/** Typed, bounds-checked accessors over the pool. */
export class ConstantPool {
  constructor(private readonly p: CpEntry[]) {}

  private at(i: number): CpEntry {
    if (i <= 0 || i >= this.p.length) throw new FormatError("BAD_POOL", `index ${i} out of range`);
    return this.p[i];
  }
  utf8(i: number): string {
    const e = this.at(i);
    if (e.tag !== 1) throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected Utf8`);
    return e.value;
  }
  className(i: number): string {
    const e = this.at(i);
    if (e.tag !== 7) throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected Class`);
    return this.utf8(e.name);
  }
  nat(i: number): { name: string; desc: string } {
    const e = this.at(i);
    if (e.tag !== 12) throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected NameAndType`);
    return { name: this.utf8(e.name), desc: this.utf8(e.desc) };
  }
  memberRef(i: number): MemberRef & { itf: boolean; tag: number } {
    const e = this.at(i);
    if (e.tag !== 9 && e.tag !== 10 && e.tag !== 11) {
      throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected a member ref`);
    }
    return { owner: this.className(e.cls), ...this.nat(e.nat), itf: e.tag === 11, tag: e.tag };
  }
  methodHandleTarget(i: number): MemberRef | null {
    const e = this.at(i);
    if (e.tag !== 15) throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected MethodHandle`);
    const { owner, name, desc } = this.memberRef(e.ref);
    return { owner, name, desc };
  }
  entry(i: number): CpEntry {
    return this.at(i);
  }
  /** MethodHandle with its reference kind (JVMS 5.4.3.5): 5 virtual, 6 static, 7 special, 8 newInvokeSpecial, 9 interface. */
  methodHandle(i: number): MemberRef & { kind: number; itf: boolean } {
    const e = this.at(i);
    if (e.tag !== 15) throw new FormatError("BAD_POOL", `index ${i} is tag ${e.tag}, expected MethodHandle`);
    const m = this.memberRef(e.ref);
    return { kind: e.kind, owner: m.owner, name: m.name, desc: m.desc, itf: m.itf };
  }
}

// ---------------------------------------------------------------------------------------------
// Members and attributes

interface RawMember {
  access: number;
  name: string;
  desc: string;
  annotations: Annotation[];
  codeBytes: Uint8Array | null;
  paramAnnotations?: Annotation[][];
  annotationDefault?: ElementValue;
  signature?: string;
}

function readMembers(r: ByteReader, cp: ConstantPool): RawMember[] {
  const out: RawMember[] = [];
  for (let n = r.u2(); n > 0; n--) {
    const access = r.u2();
    const name = cp.utf8(r.u2());
    const desc = cp.utf8(r.u2());
    const attrs = readAttributes(r, cp);
    const m: RawMember = { access, name, desc, annotations: annotationsFrom(attrs, cp), codeBytes: attrs.get("Code") ?? null };
    // Parameter annotations (both retentions, merged per parameter).
    for (const [attr, visible] of [["RuntimeVisibleParameterAnnotations", true], ["RuntimeInvisibleParameterAnnotations", false]] as const) {
      const raw = attrs.get(attr);
      if (!raw) continue;
      const pr = new ByteReader(raw, attr);
      const n = pr.u1();
      m.paramAnnotations ??= [];
      for (let i = 0; i < n; i++) {
        const list = (m.paramAnnotations[i] ??= []);
        for (let k = pr.u2(); k > 0; k--) list.push(readAnnotation(pr, cp, visible, 0));
      }
    }
    const def = attrs.get("AnnotationDefault");
    if (def) m.annotationDefault = readElementValue(new ByteReader(def, "AnnotationDefault"), cp, true, 0);
    const sig = attrs.get("Signature");
    if (sig && sig.length === 2) m.signature = cp.utf8((sig[0] << 8) | sig[1]);
    out.push(m);
  }
  return out;
}

/** Reads an attribute table. Unknown attributes are kept as raw bytes (and ignored by callers). */
function readAttributes(r: ByteReader, cp: ConstantPool): Map<string, Uint8Array> {
  const out = new Map<string, Uint8Array>();
  for (let n = r.u2(); n > 0; n--) {
    const name = cp.utf8(r.u2());
    const len = r.u4();
    out.set(name, r.take(len));
  }
  return out;
}

const VISIBLE = "RuntimeVisibleAnnotations";
const INVISIBLE = "RuntimeInvisibleAnnotations";

/**
 * Reads BOTH annotation tables. Mixin-style annotations may use CLASS retention (invisible) or
 * RUNTIME retention (visible) depending on the annotation; consumers should not care which.
 */
function annotationsFrom(attrs: Map<string, Uint8Array>, cp: ConstantPool): Annotation[] {
  const out: Annotation[] = [];
  for (const [attr, visible] of [[VISIBLE, true], [INVISIBLE, false]] as const) {
    const raw = attrs.get(attr);
    if (!raw) continue;
    const r = new ByteReader(raw, attr);
    for (let n = r.u2(); n > 0; n--) out.push(readAnnotation(r, cp, visible, 0));
  }
  return out;
}

const MAX_ANNOTATION_DEPTH = 32;

function readAnnotation(r: ByteReader, cp: ConstantPool, visible: boolean, depth: number): Annotation {
  if (depth > MAX_ANNOTATION_DEPTH) throw new FormatError("TOO_DEEP", "annotation nesting too deep");
  const type = cp.utf8(r.u2());
  const values: Record<string, ElementValue> = {};
  for (let n = r.u2(); n > 0; n--) {
    const key = cp.utf8(r.u2());
    values[key] = readElementValue(r, cp, visible, depth + 1);
  }
  return { type, values, visible };
}

function readElementValue(r: ByteReader, cp: ConstantPool, visible: boolean, depth: number): ElementValue {
  if (depth > MAX_ANNOTATION_DEPTH) throw new FormatError("TOO_DEEP", "element_value nesting too deep");
  const tag = String.fromCharCode(r.u1());
  switch (tag) {
    case "B":
    case "C":
    case "I":
    case "S":
    case "Z":
    case "D":
    case "F":
    case "J":
    case "s": {
      const e = cp.entry(r.u2());
      let value: string | number | bigint | boolean;
      if (tag === "s") value = e.tag === 1 ? e.value : bad(`string element_value not Utf8`);
      else if (e.tag === 3) value = tag === "Z" ? e.value !== 0 : e.value;
      else if (e.tag === 4 || e.tag === 5 || e.tag === 6) value = e.value;
      else value = bad(`const element_value has tag ${e.tag}`);
      return { kind: "const", tag, value };
    }
    case "e":
      return { kind: "enum", type: cp.utf8(r.u2()), name: cp.utf8(r.u2()) };
    case "c":
      return { kind: "class", desc: cp.utf8(r.u2()) };
    case "@":
      return { kind: "annotation", value: readAnnotation(r, cp, visible, depth + 1) };
    case "[": {
      const values: ElementValue[] = [];
      for (let n = r.u2(); n > 0; n--) values.push(readElementValue(r, cp, visible, depth + 1));
      return { kind: "array", values };
    }
    default:
      throw new FormatError("BAD_ANNOTATION", `unknown element_value tag '${tag}'`);
  }
}

function bad(msg: string): never {
  throw new FormatError("BAD_ANNOTATION", msg);
}

// ---------------------------------------------------------------------------------------------
// Code attribute and bytecode walk

function parseCode(raw: Uint8Array, cp: ConstantPool, bsms: ClassFile["bootstrapMethods"], walk: boolean): Code {
  const r = new ByteReader(raw, "Code");
  const maxStack = r.u2();
  const maxLocals = r.u2();
  const len = r.u4();
  if (len === 0 || len > 65535) throw new FormatError("BAD_CODE", `code_length ${len} invalid`);
  const code = r.take(len);
  const handlers: ExceptionHandler[] = [];
  for (let n = r.u2(); n > 0; n--) {
    const start = r.u2();
    const end = r.u2();
    const handler = r.u2();
    const ct = r.u2();
    if (start >= end || end > len || handler >= len) throw new FormatError("BAD_CODE", "exception table entry out of range");
    handlers.push({ start, end, handler, catchType: ct === 0 ? null : cp.className(ct) });
  }
  const attrs = readAttributes(r, cp);
  const lvt = attrs.get("LocalVariableTable");
  let locals: LocalVar[] | undefined;
  if (lvt) {
    const lr = new ByteReader(lvt, "LocalVariableTable");
    locals = [];
    for (let n = lr.u2(); n > 0; n--) {
      const start = lr.u2();
      const length = lr.u2();
      const name = cp.utf8(lr.u2());
      const desc = cp.utf8(lr.u2());
      locals.push({ start, length, name, desc, slot: lr.u2() });
    }
  }
  return { maxStack, maxLocals, length: len, bytes: code, handlers, refs: walk ? walkCode(code, cp, bsms) : [], ...(locals ? { locals } : {}) };
}

/** Instruction lengths for fixed-size opcodes (JVMS 6.5). 0 = invalid, -1 = variable. */
const LEN = new Int8Array(256);
(() => {
  const set = (from: number, to: number, n: number) => {
    for (let i = from; i <= to; i++) LEN[i] = n;
  };
  set(0x00, 0x0f, 1);
  LEN[0x10] = 2; // bipush
  LEN[0x11] = 3; // sipush
  LEN[0x12] = 2; // ldc
  set(0x13, 0x14, 3); // ldc_w, ldc2_w
  set(0x15, 0x19, 2); // xload
  set(0x1a, 0x35, 1);
  set(0x36, 0x3a, 2); // xstore
  set(0x3b, 0x83, 1);
  LEN[0x84] = 3; // iinc
  set(0x85, 0x98, 1);
  set(0x99, 0xa8, 3); // if*, goto, jsr
  LEN[0xa9] = 2; // ret
  LEN[0xaa] = -1; // tableswitch
  LEN[0xab] = -1; // lookupswitch
  set(0xac, 0xb1, 1); // returns
  set(0xb2, 0xb8, 3); // fields, invokevirtual/special/static
  LEN[0xb9] = 5; // invokeinterface
  LEN[0xba] = 5; // invokedynamic
  LEN[0xbb] = 3; // new
  LEN[0xbc] = 2; // newarray
  LEN[0xbd] = 3; // anewarray
  set(0xbe, 0xbf, 1);
  set(0xc0, 0xc1, 3); // checkcast, instanceof
  set(0xc2, 0xc3, 1); // monitors
  LEN[0xc4] = -1; // wide
  LEN[0xc5] = 4; // multianewarray
  set(0xc6, 0xc7, 3); // ifnull, ifnonnull
  set(0xc8, 0xc9, 5); // goto_w, jsr_w
})();

function walkCode(code: Uint8Array, cp: ConstantPool, bsms: ClassFile["bootstrapMethods"]): CodeRef[] {
  const refs: CodeRef[] = [];
  const r = new ByteReader(code, "bytecode");
  while (r.remaining > 0) {
    const pc = r.pos;
    const op = r.u1();
    const len = LEN[op];
    if (len === 0) throw new FormatError("BAD_CODE", `invalid opcode 0x${op.toString(16)} at pc ${pc}`);
    if (op === 0xaa || op === 0xab) {
      r.skip((4 - ((pc + 1) % 4)) % 4); // padding to a 4-byte boundary from the code start
      r.s4(); // default
      if (op === 0xaa) {
        const lo = r.s4();
        const hi = r.s4();
        if (hi < lo) throw new FormatError("BAD_CODE", `tableswitch hi<lo at pc ${pc}`);
        r.skip((hi - lo + 1) * 4);
      } else {
        const n = r.s4();
        if (n < 0) throw new FormatError("BAD_CODE", `lookupswitch npairs<0 at pc ${pc}`);
        r.skip(n * 8);
      }
      continue;
    }
    if (op === 0xc4) {
      r.skip(r.u1() === 0x84 ? 4 : 2); // wide iinc: idx(2)+const(2); otherwise idx(2)
      continue;
    }
    switch (op) {
      case 0x12: // ldc
        refs.push(ldcRef(cp, r.u1()));
        break;
      case 0x13:
      case 0x14:
        refs.push(ldcRef(cp, r.u2()));
        break;
      case 0xb2:
      case 0xb3:
      case 0xb4:
      case 0xb5: {
        const m = cp.memberRef(r.u2());
        refs.push({ op: "field", opcode: op, owner: m.owner, name: m.name, desc: m.desc });
        break;
      }
      case 0xb6:
      case 0xb7:
      case 0xb8:
      case 0xb9: {
        const m = cp.memberRef(r.u2());
        refs.push({ op: "invoke", opcode: op, owner: m.owner, name: m.name, desc: m.desc, itf: m.itf });
        if (op === 0xb9) r.skip(2);
        break;
      }
      case 0xba: {
        const e = cp.entry(r.u2());
        r.skip(2);
        if (e.tag !== 18) throw new FormatError("BAD_CODE", `invokedynamic operand is tag ${e.tag}`);
        const nat = cp.nat(e.nat);
        const bsm = bsms[e.bsm];
        if (!bsm) throw new FormatError("BAD_CODE", `invokedynamic bootstrap #${e.bsm} missing`);
        refs.push({ op: "indy", name: nat.name, desc: nat.desc, bootstrap: bsm.method });
        break;
      }
      case 0xbb:
      case 0xbd:
      case 0xc0:
      case 0xc1:
        refs.push({ op: "class", opcode: op, cls: cp.className(r.u2()) });
        break;
      case 0xc5:
        refs.push({ op: "class", opcode: op, cls: cp.className(r.u2()) });
        r.skip(1);
        break;
      default:
        r.skip(len - 1);
    }
  }
  return refs;
}

function ldcRef(cp: ConstantPool, i: number): CodeRef {
  const e = cp.entry(i);
  switch (e.tag) {
    case 8:
      return { op: "ldc", kind: "string", value: cp.utf8(e.string) };
    case 7:
      return { op: "ldc", kind: "class", value: cp.utf8(e.name) };
    case 16:
      return { op: "ldc", kind: "methodtype", value: cp.utf8(e.desc) };
    case 15: {
      const t = cp.methodHandleTarget(i)!;
      return { op: "ldc", kind: "methodhandle", value: `${t.owner}.${t.name}${t.desc}` };
    }
    case 17:
      return { op: "ldc", kind: "dynamic", value: cp.nat(e.nat).name };
    case 3:
    case 4:
    case 5:
    case 6:
      return { op: "ldc", kind: "number", value: String(e.value) };
    default:
      throw new FormatError("BAD_CODE", `ldc of tag ${e.tag}`);
  }
}

// ---------------------------------------------------------------------------------------------
// Small helpers for consumers

export function findAnnotation(list: Annotation[], type: string): Annotation | undefined {
  return list.find((a) => a.type === type);
}

/** Flatten an element value to strings (handy for String[] and Class[] annotation fields). */
export function strings(v: ElementValue | undefined): string[] {
  if (!v) return [];
  if (v.kind === "array") return v.values.flatMap((x) => strings(x));
  if (v.kind === "const" && typeof v.value === "string") return [v.value];
  if (v.kind === "class") return [v.desc];
  if (v.kind === "enum") return [v.name];
  return [];
}

export function constOf(v: ElementValue | undefined): string | number | bigint | boolean | undefined {
  return v && v.kind === "const" ? v.value : undefined;
}

/** "Lnet/minecraft/Foo;" -> "net/minecraft/Foo". Non-object descriptors are returned unchanged. */
export function descToInternal(desc: string): string {
  return desc.startsWith("L") && desc.endsWith(";") ? desc.slice(1, -1) : desc;
}
