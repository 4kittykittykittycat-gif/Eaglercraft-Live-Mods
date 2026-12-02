import { FormatError } from "./errors.ts";

/** Big-endian reader over a byte array (class files are big-endian). Every read is bounds-checked. */
export class ByteReader {
  private view: DataView;
  pos = 0;

  constructor(
    readonly bytes: Uint8Array,
    private readonly what = "data",
  ) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number {
    return this.bytes.length - this.pos;
  }

  private need(n: number): void {
    if (n < 0 || this.pos + n > this.bytes.length) {
      throw new FormatError("TRUNCATED", `${this.what}: need ${n} bytes at offset ${this.pos}, have ${this.remaining}`);
    }
  }

  u1(): number {
    this.need(1);
    return this.bytes[this.pos++];
  }
  u2(): number {
    this.need(2);
    const v = this.view.getUint16(this.pos);
    this.pos += 2;
    return v;
  }
  u4(): number {
    this.need(4);
    const v = this.view.getUint32(this.pos);
    this.pos += 4;
    return v;
  }
  s4(): number {
    this.need(4);
    const v = this.view.getInt32(this.pos);
    this.pos += 4;
    return v;
  }
  f4(): number {
    this.need(4);
    const v = this.view.getFloat32(this.pos);
    this.pos += 4;
    return v;
  }
  s8(): bigint {
    this.need(8);
    const v = this.view.getBigInt64(this.pos);
    this.pos += 8;
    return v;
  }
  f8(): number {
    this.need(8);
    const v = this.view.getFloat64(this.pos);
    this.pos += 8;
    return v;
  }
  take(n: number): Uint8Array {
    this.need(n);
    const out = this.bytes.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  skip(n: number): void {
    this.need(n);
    this.pos += n;
  }
}

/** Little-endian helpers (zip structures are little-endian). */
export function le16(b: Uint8Array, o: number): number {
  if (o + 2 > b.length) throw new FormatError("TRUNCATED", `zip: le16 at ${o}`);
  return b[o] | (b[o + 1] << 8);
}
export function le32(b: Uint8Array, o: number): number {
  if (o + 4 > b.length) throw new FormatError("TRUNCATED", `zip: le32 at ${o}`);
  return (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16) | (b[o + 3] << 24)) >>> 0;
}

/**
 * Decode JVM "modified UTF-8" (JVMS 4.4.7) to a JS string.
 * Differences from UTF-8: NUL is 0xC0 0x80, and supplementary chars are two 3-byte surrogates.
 * JS strings are UTF-16, so emitting the surrogates as code units is exactly right.
 */
export function decodeModifiedUtf8(b: Uint8Array): string {
  let out = "";
  const units: number[] = [];
  let i = 0;
  const flush = () => {
    out += String.fromCharCode(...units);
    units.length = 0;
  };
  while (i < b.length) {
    const x = b[i];
    if (x === 0 || x >= 0xf0) throw new FormatError("BAD_UTF8", `invalid byte 0x${x.toString(16)} at ${i}`);
    if (x < 0x80) {
      units.push(x);
      i += 1;
    } else if ((x & 0xe0) === 0xc0) {
      if (i + 1 >= b.length || (b[i + 1] & 0xc0) !== 0x80) throw new FormatError("BAD_UTF8", `bad 2-byte seq at ${i}`);
      units.push(((x & 0x1f) << 6) | (b[i + 1] & 0x3f));
      i += 2;
    } else if ((x & 0xf0) === 0xe0) {
      if (i + 2 >= b.length || (b[i + 1] & 0xc0) !== 0x80 || (b[i + 2] & 0xc0) !== 0x80) {
        throw new FormatError("BAD_UTF8", `bad 3-byte seq at ${i}`);
      }
      units.push(((x & 0x0f) << 12) | ((b[i + 1] & 0x3f) << 6) | (b[i + 2] & 0x3f));
      i += 3;
    } else {
      throw new FormatError("BAD_UTF8", `bad lead byte 0x${x.toString(16)} at ${i}`);
    }
    if (units.length >= 4096) flush();
  }
  flush();
  return out;
}
