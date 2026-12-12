/**
 * java.util.zip for mod code: ZipInputStream / ZipOutputStream / ZipFile / JarFile / ZipEntry,
 * GZIPInputStream / GZIPOutputStream, CRC32, Inflater-free (a synchronous inflate here; output is
 * written as stored deflate blocks, which every reader accepts).
 */
import { JArray } from "./values.ts";
import { construct as libConstruct, invokeStatic as libStatic, type VM } from "./classlib.ts";
import { JInStream } from "./vfs.ts";

export const NOT_ZIP = Symbol("not zip");

// ---------------------------------------------------------------------------------------------
// Inflate (RFC 1951), after tiny-inflate.

class Tree {
  table = new Uint16Array(16);
  trans = new Uint16Array(288);
}
const LEN_BITS = new Uint8Array(30), LEN_BASE = new Uint16Array(30), DIST_BITS = new Uint8Array(30), DIST_BASE = new Uint16Array(30);
function buildBits(bits: Uint8Array, base: Uint16Array, delta: number, first: number): void {
  for (let i = 0; i < delta; i++) bits[i] = 0;
  for (let i = 0; i < 30 - delta; i++) bits[i + delta] = (i / delta) | 0;
  for (let sum = first, i = 0; i < 30; i++) {
    base[i] = sum;
    sum += 1 << bits[i];
  }
}
buildBits(LEN_BITS, LEN_BASE, 4, 3);
buildBits(DIST_BITS, DIST_BASE, 2, 1);
LEN_BITS[28] = 0;
LEN_BASE[28] = 258;
const CLEN_ORDER = [16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15];

function buildTree(t: Tree, lengths: Uint8Array, off: number, num: number): void {
  const offs = new Uint16Array(16);
  t.table.fill(0);
  for (let i = 0; i < num; i++) t.table[lengths[off + i]]++;
  t.table[0] = 0;
  for (let sum = 0, i = 0; i < 16; i++) {
    offs[i] = sum;
    sum += t.table[i];
  }
  for (let i = 0; i < num; i++) if (lengths[off + i]) t.trans[offs[lengths[off + i]]++] = i;
}
const FIXED_L = new Tree(), FIXED_D = new Tree();
{
  for (let i = 0; i < 7; i++) FIXED_L.table[i] = 0;
  FIXED_L.table[7] = 24;
  FIXED_L.table[8] = 152;
  FIXED_L.table[9] = 112;
  for (let i = 0; i < 24; i++) FIXED_L.trans[i] = 256 + i;
  for (let i = 0; i < 144; i++) FIXED_L.trans[24 + i] = i;
  for (let i = 0; i < 8; i++) FIXED_L.trans[24 + 144 + i] = 280 + i;
  for (let i = 0; i < 112; i++) FIXED_L.trans[24 + 144 + 8 + i] = 144 + i;
  for (let i = 0; i < 5; i++) FIXED_D.table[i] = 0;
  FIXED_D.table[5] = 32;
  for (let i = 0; i < 32; i++) FIXED_D.trans[i] = i;
}

export function inflateRaw(src: Uint8Array, start = 0): { out: Uint8Array; end: number } {
  let pos = start, tag = 0, bitcount = 0;
  let out = new Uint8Array(Math.max(1024, src.length * 4));
  let n = 0;
  const need = (k: number) => {
    if (n + k <= out.length) return;
    const bigger = new Uint8Array(Math.max(out.length * 2, n + k));
    bigger.set(out.subarray(0, n));
    out = bigger;
  };
  const getbit = () => {
    if (!bitcount--) {
      if (pos >= src.length) throw new Error("unexpected end of deflate data");
      tag = src[pos++];
      bitcount = 7;
    }
    const b = tag & 1;
    tag >>>= 1;
    return b;
  };
  const readBits = (num: number, base: number) => {
    if (!num) return base;
    let val = 0;
    for (let i = 0; i < num; i++) val |= getbit() << i;
    return val + base;
  };
  const decodeSym = (t: Tree) => {
    let sum = 0, cur = 0, len = 0;
    do {
      cur = 2 * cur + getbit();
      len++;
      sum += t.table[len];
      cur -= t.table[len];
    } while (cur >= 0);
    return t.trans[sum + cur];
  };
  const lt = new Tree(), dt = new Tree();
  const lengths = new Uint8Array(288 + 32);
  const codeTree = new Tree();
  let bfinal = 0;
  do {
    bfinal = getbit();
    const btype = readBits(2, 0);
    if (btype === 0) {
      // stored: from the next byte boundary
      bitcount = 0;
      const len = src[pos] | (src[pos + 1] << 8);
      pos += 4;
      need(len);
      out.set(src.subarray(pos, pos + len), n);
      n += len;
      pos += len;
      continue;
    }
    let L = FIXED_L, D = FIXED_D;
    if (btype === 2) {
      const hlit = readBits(5, 257), hdist = readBits(5, 1), hclen = readBits(4, 4);
      lengths.fill(0, 0, 19);
      for (let i = 0; i < hclen; i++) lengths[CLEN_ORDER[i]] = readBits(3, 0);
      buildTree(codeTree, lengths, 0, 19);
      for (let num = 0; num < hlit + hdist; ) {
        const sym = decodeSym(codeTree);
        if (sym === 16) {
          const prev = lengths[num - 1];
          for (let l = readBits(2, 3); l; l--) lengths[num++] = prev;
        } else if (sym === 17) for (let l = readBits(3, 3); l; l--) lengths[num++] = 0;
        else if (sym === 18) for (let l = readBits(7, 11); l; l--) lengths[num++] = 0;
        else lengths[num++] = sym;
      }
      buildTree(lt, lengths, 0, hlit);
      buildTree(dt, lengths, hlit, hdist);
      L = lt;
      D = dt;
    } else if (btype !== 1) throw new Error("invalid deflate block type");
    for (;;) {
      const sym = decodeSym(L);
      if (sym === 256) break;
      if (sym < 256) {
        need(1);
        out[n++] = sym;
      } else {
        const s = sym - 257;
        const len = readBits(LEN_BITS[s], LEN_BASE[s]);
        const ds = decodeSym(D);
        const dist = readBits(DIST_BITS[ds], DIST_BASE[ds]);
        need(len);
        for (let i = 0; i < len; i++) out[n + i] = out[n + i - dist];
        n += len;
      }
    }
  } while (!bfinal);
  return { out: out.slice(0, n), end: pos };
}

/** Deflate as stored blocks (no compression; valid for every reader). */
export function deflateStored(data: Uint8Array): Uint8Array {
  const blocks = Math.max(1, Math.ceil(data.length / 65535));
  const out = new Uint8Array(data.length + blocks * 5);
  let o = 0;
  for (let b = 0; b < blocks; b++) {
    const part = data.subarray(b * 65535, Math.min(data.length, (b + 1) * 65535));
    out[o++] = b === blocks - 1 ? 1 : 0;
    out[o++] = part.length & 0xff;
    out[o++] = part.length >> 8;
    out[o++] = ~part.length & 0xff;
    out[o++] = (~part.length >> 8) & 0xff;
    out.set(part, o);
    o += part.length;
  }
  return out;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();
export function crc32(data: Uint8Array, crc = 0): number {
  let c = ~crc >>> 0;
  for (let i = 0; i < data.length; i++) c = CRC_TABLE[(c ^ data[i]) & 0xff] ^ (c >>> 8);
  return ~c >>> 0;
}

// ---------------------------------------------------------------------------------------------
// Archives

export class JZipEntry {
  size = -1n;
  csize = -1n;
  crc = -1n;
  time = -1n;
  comment: string | null = null;
  method = -1;
  data: Uint8Array | null = null;
  constructor(public name: string) {}
}

/** Reads a whole zip (central directory) into entries with their data. */
function readZip(b: Uint8Array): JZipEntry[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  let eocd = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) {
    eocd = i;
    break;
  }
  if (eocd < 0) return readZipLocal(b);
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const out: JZipEntry[] = [];
  for (let k = 0; k < count && dv.getUint32(p, true) === 0x02014b50; k++) {
    const method = dv.getUint16(p + 10, true);
    const time = dv.getUint16(p + 12, true), date = dv.getUint16(p + 14, true);
    const crc = dv.getUint32(p + 16, true), csize = dv.getUint32(p + 20, true), size = dv.getUint32(p + 24, true);
    const nlen = dv.getUint16(p + 28, true), xlen = dv.getUint16(p + 30, true), clen = dv.getUint16(p + 32, true);
    const loc = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(b.subarray(p + 46, p + 46 + nlen));
    const e = new JZipEntry(name);
    e.method = method;
    e.crc = BigInt(crc);
    e.size = BigInt(size);
    e.csize = BigInt(csize);
    e.time = BigInt(dosToMillis(date, time));
    const lstart = loc + 30 + dv.getUint16(loc + 26, true) + dv.getUint16(loc + 28, true);
    const raw = b.subarray(lstart, lstart + csize);
    e.data = method === 0 ? raw.slice() : inflateRaw(raw).out;
    out.push(e);
    p += 46 + nlen + xlen + clen;
  }
  return out;
}
/** A stream without a central directory (ZipInputStream over a cut file): the local headers. */
function readZipLocal(b: Uint8Array): JZipEntry[] {
  const dv = new DataView(b.buffer, b.byteOffset, b.byteLength);
  const out: JZipEntry[] = [];
  let p = 0;
  while (p + 30 <= b.length && dv.getUint32(p, true) === 0x04034b50) {
    const flags = dv.getUint16(p + 6, true), method = dv.getUint16(p + 8, true);
    const time = dv.getUint16(p + 10, true), date = dv.getUint16(p + 12, true);
    let csize = dv.getUint32(p + 18, true);
    const nlen = dv.getUint16(p + 26, true), xlen = dv.getUint16(p + 28, true);
    const e = new JZipEntry(new TextDecoder().decode(b.subarray(p + 30, p + 30 + nlen)));
    e.method = method;
    e.time = BigInt(dosToMillis(date, time));
    const start = p + 30 + nlen + xlen;
    if (method === 8 && (flags & 8 || !csize)) {
      const r = inflateRaw(b, start);
      e.data = r.out;
      csize = r.end - start;
      p = r.end + (flags & 8 ? (dv.getUint32(r.end, true) === 0x08074b50 ? 16 : 12) : 0);
    } else {
      const raw = b.subarray(start, start + csize);
      e.data = method === 0 ? raw.slice() : inflateRaw(raw).out;
      p = start + csize;
    }
    e.size = BigInt(e.data.length);
    e.csize = BigInt(csize);
    e.crc = BigInt(crc32(e.data));
    out.push(e);
  }
  return out;
}
function dosToMillis(date: number, time: number): number {
  return new Date(((date >> 9) & 0x7f) + 1980, ((date >> 5) & 0xf) - 1, date & 0x1f, (time >> 11) & 0x1f, (time >> 5) & 0x3f, (time & 0x1f) * 2).getTime();
}
function millisToDos(ms: number): [number, number] {
  const d = new Date(ms < 0 ? Date.now() : ms);
  const y = Math.max(1980, d.getFullYear());
  return [((y - 1980) << 9) | ((d.getMonth() + 1) << 5) | d.getDate(), (d.getHours() << 11) | (d.getMinutes() << 5) | (d.getSeconds() >> 1)];
}
/** A zip of these entries, deflated as stored blocks (method 8) or stored (method 0). */
function writeZip(entries: JZipEntry[]): Uint8Array {
  const enc = new TextEncoder();
  const parts: Uint8Array[] = [];
  const central: Uint8Array[] = [];
  let off = 0;
  for (const e of entries) {
    const data = e.data ?? new Uint8Array();
    const name = enc.encode(e.name);
    const body = e.method === 0 ? data : deflateStored(data);
    const method = e.method === 0 ? 0 : 8;
    const crc = crc32(data);
    const [dd, tt] = millisToDos(Number(e.time));
    const loc = new Uint8Array(30 + name.length);
    const lv = new DataView(loc.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(8, method, true);
    lv.setUint16(10, tt, true);
    lv.setUint16(12, dd, true);
    lv.setUint32(14, crc, true);
    lv.setUint32(18, body.length, true);
    lv.setUint32(22, data.length, true);
    lv.setUint16(26, name.length, true);
    loc.set(name, 30);
    const cen = new Uint8Array(46 + name.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 20, true);
    cv.setUint16(6, 20, true);
    cv.setUint16(10, method, true);
    cv.setUint16(12, tt, true);
    cv.setUint16(14, dd, true);
    cv.setUint32(16, crc, true);
    cv.setUint32(20, body.length, true);
    cv.setUint32(24, data.length, true);
    cv.setUint16(28, name.length, true);
    cv.setUint32(42, off, true);
    cen.set(name, 46);
    parts.push(loc, body);
    central.push(cen);
    off += loc.length + body.length;
  }
  const cenLen = central.reduce((s, c) => s + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, cenLen, true);
  ev.setUint32(16, off, true);
  const all = [...parts, ...central, end];
  const out = new Uint8Array(all.reduce((s, c) => s + c.length, 0));
  let o = 0;
  for (const c of all) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}

export function gunzip(b: Uint8Array): Uint8Array {
  if (b[0] !== 0x1f || b[1] !== 0x8b) throw new Error("Not in GZIP format");
  const flg = b[3];
  let p = 10;
  if (flg & 4) p += 2 + (b[p] | (b[p + 1] << 8));
  if (flg & 8) while (b[p++]);
  if (flg & 16) while (b[p++]);
  if (flg & 2) p += 2;
  return inflateRaw(b, p).out;
}
export function gzip(data: Uint8Array): Uint8Array {
  const body = deflateStored(data);
  const out = new Uint8Array(10 + body.length + 8);
  out.set([0x1f, 0x8b, 8, 0, 0, 0, 0, 0, 0, 255]);
  out.set(body, 10);
  const dv = new DataView(out.buffer);
  dv.setUint32(10 + body.length, crc32(data), true);
  dv.setUint32(14 + body.length, data.length >>> 0, true);
  return out;
}

/** ZipInputStream: every entry read up front; read() reads the current one. */
export class JZipIn {
  entries: JZipEntry[];
  i = -1;
  cur: JInStream | null = null;
  constructor(bytes: Uint8Array) {
    this.entries = readZipLocal(bytes);
    if (!this.entries.length) this.entries = readZip(bytes);
  }
}
export class JZipOut {
  entries: JZipEntry[] = [];
  cur: JZipEntry | null = null;
  buf: number[] = [];
  done = false;
  method = 8;
  constructor(readonly out: unknown) {}
}
export class JGzOut {
  buf: number[] = [];
  done = false;
  constructor(readonly out: unknown) {}
}
export class JZipFile {
  closed = false;
  constructor(
    readonly name: string,
    readonly entries: JZipEntry[],
    readonly jar: boolean,
  ) {}
}
export class JCrc {
  v = 0;
  constructor(readonly adler = false) {}
}

const bytesOf = (a: unknown): Uint8Array => Uint8Array.from((a as JArray).data as ArrayLike<number>, (x) => x & 0xff);
const toJava = (b: Uint8Array): JArray => new JArray("[B", Int8Array.from(b, (x) => (x << 24) >> 24));
const readAll = (inp: unknown, vm: VM): Uint8Array => bytesOf(vm.callVirtual(inp, "readAllBytes", "()[B", []));

export function zipConstruct(owner: string, desc: string, a: unknown[], vm: VM): unknown {
  switch (`${owner}${desc}`) {
    case "java/util/zip/ZipInputStream(Ljava/io/InputStream;)V":
    case "java/util/zip/ZipInputStream(Ljava/io/InputStream;Ljava/nio/charset/Charset;)V":
    case "java/util/jar/JarInputStream(Ljava/io/InputStream;)V":
      return new JZipIn(readAll(a[0], vm));
    case "java/util/zip/ZipOutputStream(Ljava/io/OutputStream;)V":
    case "java/util/zip/ZipOutputStream(Ljava/io/OutputStream;Ljava/nio/charset/Charset;)V":
    case "java/util/jar/JarOutputStream(Ljava/io/OutputStream;)V":
      return new JZipOut(a[0]);
    case "java/util/zip/GZIPInputStream(Ljava/io/InputStream;)V":
    case "java/util/zip/GZIPInputStream(Ljava/io/InputStream;I)V":
      try {
        return new JInStream(gunzip(readAll(a[0], vm)));
      } catch (e) {
        vm.throwJava("java/util/zip/ZipException", (e as Error).message);
      }
      return null;
    case "java/util/zip/InflaterInputStream(Ljava/io/InputStream;)V":
      try {
        const b = readAll(a[0], vm);
        return new JInStream(inflateRaw(b, 2).out); // zlib header (2 bytes)
      } catch (e) {
        vm.throwJava("java/util/zip/ZipException", (e as Error).message);
      }
      return null;
    case "java/util/zip/GZIPOutputStream(Ljava/io/OutputStream;)V":
    case "java/util/zip/GZIPOutputStream(Ljava/io/OutputStream;I)V":
    case "java/util/zip/GZIPOutputStream(Ljava/io/OutputStream;Z)V":
      return new JGzOut(a[0]);
    case "java/util/zip/ZipEntry(Ljava/lang/String;)V":
    case "java/util/jar/JarEntry(Ljava/lang/String;)V":
      return new JZipEntry(vm.str(a[0]));
    case "java/util/zip/ZipEntry(Ljava/util/zip/ZipEntry;)V": {
      const o = a[0] as JZipEntry;
      return Object.assign(new JZipEntry(o.name), { size: o.size, csize: o.csize, crc: o.crc, time: o.time, method: o.method });
    }
    case "java/util/zip/ZipFile(Ljava/io/File;)V":
    case "java/util/zip/ZipFile(Ljava/lang/String;)V":
    case "java/util/jar/JarFile(Ljava/io/File;)V":
    case "java/util/jar/JarFile(Ljava/lang/String;)V":
    case "java/util/jar/JarFile(Ljava/io/File;Z)V":
    case "java/util/jar/JarFile(Ljava/lang/String;Z)V": {
      const path = typeof a[0] === "string" ? a[0] : vm.str(vm.callVirtual(a[0], "getPath", "()Ljava/lang/String;", []));
      const p = libStatic("java/nio/file/Path", "of", "(Ljava/lang/String;[Ljava/lang/String;)Ljava/nio/file/Path;", [path, new JArray("[Ljava/lang/String;", [])], vm);
      const b = bytesOf(libStatic("java/nio/file/Files", "readAllBytes", "(Ljava/nio/file/Path;)[B", [p], vm));
      try {
        return new JZipFile(path, readZip(b), owner.startsWith("java/util/jar/"));
      } catch (e) {
        vm.throwJava("java/util/zip/ZipException", (e as Error).message);
      }
      return null;
    }
    case "java/util/zip/CRC32()V":
      return new JCrc();
    case "java/util/zip/Adler32()V":
      return Object.assign(new JCrc(true), { v: 1 });
  }
  return NOT_ZIP;
}

function entryList(z: JZipFile, vm: VM): unknown {
  return vm.newList(z.entries);
}

export function zipVirtual(self: unknown, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const key = name + desc;
  if (self instanceof JZipEntry) {
    switch (name) {
      case "getName":
      case "toString":
        return self.name;
      case "isDirectory":
        return self.name.endsWith("/") ? 1 : 0;
      case "getSize":
        return self.size;
      case "getCompressedSize":
        return self.csize;
      case "getCrc":
        return self.crc;
      case "getTime":
        return self.time;
      case "getMethod":
        return self.method;
      case "getComment":
        return self.comment;
      case "getExtra":
        return null;
      case "setTime":
        self.time = a[0] as bigint;
        return undefined;
      case "setSize":
        self.size = a[0] as bigint;
        return undefined;
      case "setCompressedSize":
        self.csize = a[0] as bigint;
        return undefined;
      case "setCrc":
        self.crc = a[0] as bigint;
        return undefined;
      case "setMethod":
        self.method = a[0] as number;
        return undefined;
      case "setComment":
        self.comment = a[0] === null ? null : vm.str(a[0]);
        return undefined;
      case "hashCode":
        return [...self.name].reduce((h, c) => (Math.imul(h, 31) + c.charCodeAt(0)) | 0, 0);
    }
  }
  if (self instanceof JZipIn) {
    switch (key) {
      case "getNextEntry()Ljava/util/zip/ZipEntry;":
      case "getNextJarEntry()Ljava/util/jar/JarEntry;": {
        self.i++;
        const e = self.entries[self.i];
        self.cur = e ? new JInStream(e.data ?? new Uint8Array()) : null;
        return e ?? null;
      }
      case "closeEntry()V":
        self.cur = null;
        return undefined;
      case "close()V":
        return undefined;
      case "available()I":
        return self.cur && self.cur.pos < self.cur.data.length ? 1 : 0;
      case "getManifest()Ljava/util/jar/Manifest;":
        return null;
    }
    if (name.startsWith("read") || name === "skip" || name === "transferTo") {
      if (!self.cur) return name === "readAllBytes" ? toJava(new Uint8Array()) : name.startsWith("read") && desc.endsWith(")I") ? -1 : 0n;
      return vm.callVirtual(self.cur, name, desc, a);
    }
  }
  if (self instanceof JZipOut) {
    const flushEntry = () => {
      if (self.cur) {
        self.cur.data = Uint8Array.from(self.buf);
        self.cur.size = BigInt(self.buf.length);
        self.entries.push(self.cur);
        self.cur = null;
        self.buf = [];
      }
    };
    switch (key) {
      case "putNextEntry(Ljava/util/zip/ZipEntry;)V":
        flushEntry();
        self.cur = a[0] as JZipEntry;
        if (self.cur.method < 0) self.cur.method = self.method;
        return undefined;
      case "closeEntry()V":
        flushEntry();
        return undefined;
      case "setMethod(I)V":
        self.method = a[0] as number;
        return undefined;
      case "setLevel(I)V":
      case "setComment(Ljava/lang/String;)V":
        return undefined;
      case "write(I)V":
        self.buf.push((a[0] as number) & 0xff);
        return undefined;
      case "write([B)V":
        for (const x of bytesOf(a[0])) self.buf.push(x);
        return undefined;
      case "write([BII)V": {
        const b = bytesOf(a[0]);
        for (let i = a[1] as number; i < (a[1] as number) + (a[2] as number); i++) self.buf.push(b[i]);
        return undefined;
      }
      case "flush()V":
        return undefined;
      case "finish()V":
      case "close()V":
        if (!self.done) {
          flushEntry();
          self.done = true;
          vm.callVirtual(self.out, "write", "([B)V", [toJava(writeZip(self.entries))]);
        }
        if (name === "close") vm.callVirtual(self.out, "close", "()V", []);
        return undefined;
    }
  }
  if (self instanceof JGzOut) {
    switch (key) {
      case "write(I)V":
        self.buf.push((a[0] as number) & 0xff);
        return undefined;
      case "write([B)V":
        for (const x of bytesOf(a[0])) self.buf.push(x);
        return undefined;
      case "write([BII)V": {
        const b = bytesOf(a[0]);
        for (let i = a[1] as number; i < (a[1] as number) + (a[2] as number); i++) self.buf.push(b[i]);
        return undefined;
      }
      case "flush()V":
        return undefined;
      case "finish()V":
      case "close()V":
        if (!self.done) {
          self.done = true;
          vm.callVirtual(self.out, "write", "([B)V", [toJava(gzip(Uint8Array.from(self.buf)))]);
        }
        if (name === "close") vm.callVirtual(self.out, "close", "()V", []);
        return undefined;
    }
  }
  if (self instanceof JZipFile) {
    switch (key) {
      case "entries()Ljava/util/Enumeration;":
        return vm.callVirtual(entryList(self, vm), "iterator", "()Ljava/util/Iterator;", []);
      case "stream()Ljava/util/stream/Stream;":
        return vm.callVirtual(entryList(self, vm), "stream", "()Ljava/util/stream/Stream;", []);
      case "getEntry(Ljava/lang/String;)Ljava/util/zip/ZipEntry;":
      case "getJarEntry(Ljava/lang/String;)Ljava/util/jar/JarEntry;": {
        const n = vm.str(a[0]);
        return self.entries.find((e) => e.name === n) ?? self.entries.find((e) => e.name === `${n}/`) ?? null;
      }
      case "getInputStream(Ljava/util/zip/ZipEntry;)Ljava/io/InputStream;": {
        const e = self.entries.find((x) => x.name === (a[0] as JZipEntry).name);
        return e ? new JInStream(e.data ?? new Uint8Array()) : null;
      }
      case "size()I":
        return self.entries.length;
      case "getName()Ljava/lang/String;":
        return self.name;
      case "close()V":
        self.closed = true;
        return undefined;
      case "getManifest()Ljava/util/jar/Manifest;": {
        const e = self.entries.find((x) => x.name === "META-INF/MANIFEST.MF");
        if (!e) return null;
        return libConstruct("java/util/jar/Manifest", "(Ljava/io/InputStream;)V", [new JInStream(e.data ?? new Uint8Array())], vm);
      }
    }
  }
  if (self instanceof JCrc) {
    const upd = (b: Uint8Array) => {
      if (self.adler) {
        let s1 = self.v & 0xffff, s2 = self.v >>> 16;
        for (const x of b) {
          s1 = (s1 + x) % 65521;
          s2 = (s2 + s1) % 65521;
        }
        self.v = ((s2 << 16) | s1) >>> 0;
      } else self.v = crc32(b, self.v);
    };
    switch (key) {
      case "update(I)V":
        upd(Uint8Array.of((a[0] as number) & 0xff));
        return undefined;
      case "update([B)V":
        upd(bytesOf(a[0]));
        return undefined;
      case "update([BII)V":
        upd(bytesOf(a[0]).subarray(a[1] as number, (a[1] as number) + (a[2] as number)));
        return undefined;
      case "getValue()J":
        return BigInt(self.v >>> 0);
      case "reset()V":
        self.v = self.adler ? 1 : 0;
        return undefined;
    }
  }
  return NOT_ZIP;
}

export function zipClasses(v: object): string[] | undefined {
  if (v instanceof JZipEntry) return ["java/util/zip/ZipEntry", "java/util/jar/JarEntry", "java/lang/Cloneable"];
  if (v instanceof JZipIn) return ["java/util/zip/ZipInputStream", "java/util/zip/InflaterInputStream", "java/io/FilterInputStream", "java/io/InputStream", "java/io/Closeable", "java/lang/AutoCloseable"];
  if (v instanceof JZipOut) return ["java/util/zip/ZipOutputStream", "java/util/zip/DeflaterOutputStream", "java/io/FilterOutputStream", "java/io/OutputStream", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable"];
  if (v instanceof JGzOut) return ["java/util/zip/GZIPOutputStream", "java/util/zip/DeflaterOutputStream", "java/io/FilterOutputStream", "java/io/OutputStream", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable"];
  if (v instanceof JZipFile) return v.jar ? ["java/util/jar/JarFile", "java/util/zip/ZipFile", "java/io/Closeable", "java/lang/AutoCloseable"] : ["java/util/zip/ZipFile", "java/io/Closeable", "java/lang/AutoCloseable"];
  if (v instanceof JCrc) return v.adler ? ["java/util/zip/Adler32", "java/util/zip/Checksum"] : ["java/util/zip/CRC32", "java/util/zip/Checksum"];
  return undefined;
}
