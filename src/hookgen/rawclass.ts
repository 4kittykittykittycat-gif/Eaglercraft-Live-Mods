/**
 * Structure-preserving class-file reader/writer for the hook generator.
 * Everything we don't change round-trips byte for byte; the constant pool only grows (new entries are
 * appended), so existing indexes, and therefore existing StackMapTable frames, stay valid.
 */
import { ByteReader, decodeModifiedUtf8 } from "../bytes.ts";
import { FormatError } from "../errors.ts";

export interface RawAttr {
  name: string;
  nameIdx: number;
  data: Uint8Array;
}

export interface RawMember {
  access: number;
  nameIdx: number;
  descIdx: number;
  attrs: RawAttr[];
}

interface CpRaw {
  tag: number;
  body: Uint8Array; // bytes after the tag; empty for the unusable slot after Long/Double
}

export class RawClass {
  minor = 0;
  major = 0;
  access = 0;
  thisClass = 0;
  superClass = 0;
  interfaces: number[] = [];
  fields: RawMember[] = [];
  methods: RawMember[] = [];
  attrs: RawAttr[] = [];
  readonly cp: Pool = new Pool();

  static read(bytes: Uint8Array): RawClass {
    const r = new ByteReader(bytes, "class");
    if (r.u4() !== 0xcafebabe) throw new FormatError("BAD_MAGIC", "not a class file");
    const c = new RawClass();
    c.minor = r.u2();
    c.major = r.u2();
    c.cp.read(r);
    c.access = r.u2();
    c.thisClass = r.u2();
    c.superClass = r.u2();
    for (let n = r.u2(); n > 0; n--) c.interfaces.push(r.u2());
    const members = () => {
      const out: RawMember[] = [];
      for (let n = r.u2(); n > 0; n--) out.push({ access: r.u2(), nameIdx: r.u2(), descIdx: r.u2(), attrs: c.readAttrs(r) });
      return out;
    };
    c.fields = members();
    c.methods = members();
    c.attrs = c.readAttrs(r);
    if (r.remaining !== 0) throw new FormatError("TRAILING", "bytes after class end");
    return c;
  }

  readAttrs(r: ByteReader): RawAttr[] {
    const out: RawAttr[] = [];
    for (let n = r.u2(); n > 0; n--) {
      const nameIdx = r.u2();
      const len = r.u4();
      out.push({ nameIdx, name: this.cp.utf8(nameIdx), data: r.take(len) });
    }
    return out;
  }

  get name(): string {
    return this.cp.className(this.thisClass);
  }

  superName(): string | null {
    return this.superClass ? this.cp.className(this.superClass) : null;
  }

  interfaceNames(): string[] {
    return this.interfaces.map((i) => this.cp.className(i));
  }

  memberName(m: RawMember): string {
    return this.cp.utf8(m.nameIdx);
  }

  memberDesc(m: RawMember): string {
    return this.cp.utf8(m.descIdx);
  }

  findMethod(name: string, desc: string): RawMember | undefined {
    return this.methods.find((m) => this.memberName(m) === name && this.memberDesc(m) === desc);
  }

  write(): Uint8Array {
    const w = new ByteWriter();
    w.u4(0xcafebabe);
    w.u2(this.minor);
    w.u2(this.major);
    this.cp.write(w);
    w.u2(this.access);
    w.u2(this.thisClass);
    w.u2(this.superClass);
    w.u2(this.interfaces.length);
    for (const i of this.interfaces) w.u2(i);
    for (const list of [this.fields, this.methods]) {
      w.u2(list.length);
      for (const m of list) {
        w.u2(m.access);
        w.u2(m.nameIdx);
        w.u2(m.descIdx);
        writeAttrs(w, m.attrs);
      }
    }
    writeAttrs(w, this.attrs);
    return w.bytes();
  }
}

function writeAttrs(w: ByteWriter, attrs: RawAttr[]): void {
  w.u2(attrs.length);
  for (const a of attrs) {
    w.u2(a.nameIdx);
    w.u4(a.data.length);
    w.raw(a.data);
  }
}

/** Constant pool that can look up and append entries. */
export class Pool {
  private entries: CpRaw[] = [{ tag: 0, body: new Uint8Array() }];
  private utf8s = new Map<string, number>();
  private keyed = new Map<string, number>();

  read(r: ByteReader): void {
    const count = r.u2();
    for (let i = 1; i < count; i++) {
      const start = r.pos;
      const tag = r.u1();
      switch (tag) {
        case 1:
          r.skip(r.u2());
          break;
        case 3: case 4: r.skip(4); break;
        case 5: case 6: r.skip(8); break;
        case 7: case 8: case 16: case 19: case 20: r.skip(2); break;
        case 9: case 10: case 11: case 12: case 17: case 18: r.skip(4); break;
        case 15: r.skip(3); break;
        default:
          throw new FormatError("BAD_POOL", `unknown constant tag ${tag}`);
      }
      this.push({ tag, body: r.bytes.slice(start + 1, r.pos) });
      if (tag === 5 || tag === 6) {
        this.entries.push({ tag: 0, body: new Uint8Array() });
        i++;
      }
    }
  }

  private push(e: CpRaw): number {
    const idx = this.entries.length;
    this.entries.push(e);
    if (e.tag === 1) {
      const s = decodeModifiedUtf8(e.body.subarray(2));
      if (!this.utf8s.has(s)) this.utf8s.set(s, idx);
    } else {
      const k = `${e.tag}:${Array.from(e.body).join(",")}`;
      if (!this.keyed.has(k)) this.keyed.set(k, idx);
    }
    return idx;
  }

  get size(): number {
    return this.entries.length;
  }

  tag(i: number): number {
    return this.entries[i]?.tag ?? -1;
  }

  private u2at(i: number, off: number): number {
    const b = this.entries[i].body;
    return (b[off] << 8) | b[off + 1];
  }

  utf8(i: number): string {
    const e = this.entries[i];
    if (!e || e.tag !== 1) throw new FormatError("BAD_POOL", `index ${i} is not Utf8`);
    return decodeModifiedUtf8(e.body.subarray(2));
  }

  className(i: number): string {
    if (this.tag(i) !== 7) throw new FormatError("BAD_POOL", `index ${i} is not a Class`);
    return this.utf8(this.u2at(i, 0));
  }

  /** Field/Method/InterfaceMethod ref at index i. */
  memberRef(i: number): { owner: string; name: string; desc: string; tag: number } {
    const tag = this.tag(i);
    if (tag !== 9 && tag !== 10 && tag !== 11) throw new FormatError("BAD_POOL", `index ${i} is not a member ref`);
    const nat = this.u2at(i, 2);
    return { owner: this.className(this.u2at(i, 0)), name: this.utf8(this.u2at(nat, 0)), desc: this.utf8(this.u2at(nat, 2)), tag };
  }

  /** Loadable constant at index i (Integer/Float/Long/Double/String), for @ModifyConstant matching. */
  constant(i: number): { type: "I" | "F" | "J" | "D" | "S"; value: number | bigint | string } | null {
    const e = this.entries[i];
    if (!e) return null;
    const dv = new DataView(e.body.buffer, e.body.byteOffset, e.body.byteLength);
    switch (e.tag) {
      case 3: return { type: "I", value: dv.getInt32(0) };
      case 4: return { type: "F", value: dv.getFloat32(0) };
      case 5: return { type: "J", value: dv.getBigInt64(0) };
      case 6: return { type: "D", value: dv.getFloat64(0) };
      case 8: return { type: "S", value: this.utf8(this.u2at(i, 0)) };
      default: return null;
    }
  }

  addUtf8(s: string): number {
    const hit = this.utf8s.get(s);
    if (hit) return hit;
    const enc = encodeModifiedUtf8(s);
    const body = new Uint8Array(2 + enc.length);
    body[0] = enc.length >> 8;
    body[1] = enc.length & 0xff;
    body.set(enc, 2);
    return this.push({ tag: 1, body });
  }

  private addKeyed(tag: number, ...u2s: number[]): number {
    const body = new Uint8Array(u2s.length * 2);
    u2s.forEach((v, k) => {
      body[k * 2] = v >> 8;
      body[k * 2 + 1] = v & 0xff;
    });
    const hit = this.keyed.get(`${tag}:${Array.from(body).join(",")}`);
    return hit ?? this.push({ tag, body });
  }

  addClass(name: string): number {
    return this.addKeyed(7, this.addUtf8(name));
  }

  addNameAndType(name: string, desc: string): number {
    return this.addKeyed(12, this.addUtf8(name), this.addUtf8(desc));
  }

  addMethodRef(owner: string, name: string, desc: string, itf = false): number {
    return this.addKeyed(itf ? 11 : 10, this.addClass(owner), this.addNameAndType(name, desc));
  }

  write(w: ByteWriter): void {
    if (this.entries.length > 0xffff) throw new FormatError("POOL_FULL", "constant pool overflow");
    w.u2(this.entries.length);
    for (let i = 1; i < this.entries.length; i++) {
      const e = this.entries[i];
      if (e.tag === 0) continue; // second slot of Long/Double
      w.u1(e.tag);
      w.raw(e.body);
    }
  }
}

export class ByteWriter {
  private buf = new Uint8Array(1024);
  private n = 0;
  private grow(k: number): void {
    if (this.n + k <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.n + k) size *= 2;
    const b = new Uint8Array(size);
    b.set(this.buf.subarray(0, this.n));
    this.buf = b;
  }
  get length(): number {
    return this.n;
  }
  u1(v: number): void {
    this.grow(1);
    this.buf[this.n++] = v & 0xff;
  }
  u2(v: number): void {
    this.grow(2);
    this.buf[this.n++] = (v >> 8) & 0xff;
    this.buf[this.n++] = v & 0xff;
  }
  u4(v: number): void {
    this.grow(4);
    this.buf[this.n++] = (v >>> 24) & 0xff;
    this.buf[this.n++] = (v >>> 16) & 0xff;
    this.buf[this.n++] = (v >>> 8) & 0xff;
    this.buf[this.n++] = v & 0xff;
  }
  raw(b: Uint8Array): void {
    this.grow(b.length);
    this.buf.set(b, this.n);
    this.n += b.length;
  }
  bytes(): Uint8Array {
    return this.buf.slice(0, this.n);
  }
}

/** JVM modified UTF-8 (JVMS 4.4.7): NUL as C0 80, supplementary chars as surrogate pairs. */
export function encodeModifiedUtf8(s: string): Uint8Array {
  const out: number[] = [];
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c !== 0 && c < 0x80) out.push(c);
    else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
    else out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
  }
  return new Uint8Array(out);
}
