/**
 * Minimal, defensive zip reader for jars. No dependencies: inflation uses the platform
 * DecompressionStream("deflate-raw") available in modern browsers and Node 22.
 * Every size is capped so a hostile jar (zip bomb, huge entry count) fails fast with a FormatError.
 */
import { le16, le32 } from "./bytes.ts";
import { FormatError } from "./errors.ts";

export interface ZipLimits {
  maxArchiveBytes: number;
  maxEntries: number;
  maxEntryBytes: number; // uncompressed, per entry
  maxTotalBytes: number; // uncompressed, whole archive (enforced by the caller across reads)
  maxRatio: number; // uncompressed / compressed, checked once an entry passes 1 MiB
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxArchiveBytes: 64 * 1024 * 1024,
  maxEntries: 20_000,
  maxEntryBytes: 32 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxRatio: 100,
};

export interface ZipEntry {
  name: string;
  method: number; // 0 stored, 8 deflate
  compressedSize: number;
  size: number;
  localHeaderOffset: number;
  encrypted: boolean;
}

export class ZipArchive {
  readonly entries: Map<string, ZipEntry>;
  private totalRead = 0;

  private constructor(
    private readonly data: Uint8Array,
    entries: ZipEntry[],
    private readonly limits: ZipLimits,
  ) {
    this.entries = new Map(entries.map((e) => [e.name, e]));
  }

  static open(data: Uint8Array, limits: ZipLimits = DEFAULT_ZIP_LIMITS): ZipArchive {
    if (data.length > limits.maxArchiveBytes) {
      throw new FormatError("JAR_TOO_LARGE", `${data.length} bytes (limit ${limits.maxArchiveBytes})`);
    }
    const eocd = findEocd(data);
    const count = le16(data, eocd + 10);
    const cdSize = le32(data, eocd + 12);
    const cdOffset = le32(data, eocd + 16);
    if (count === 0xffff || cdOffset === 0xffffffff || cdSize === 0xffffffff) {
      throw new FormatError("ZIP64_UNSUPPORTED", "zip64 archives are not accepted");
    }
    if (count > limits.maxEntries) throw new FormatError("TOO_MANY_ENTRIES", `${count} entries (limit ${limits.maxEntries})`);
    if (cdOffset + cdSize > eocd) throw new FormatError("BAD_ZIP", "central directory overlaps end record");

    const entries: ZipEntry[] = [];
    const seen = new Set<string>();
    let p = cdOffset;
    for (let i = 0; i < count; i++) {
      if (le32(data, p) !== 0x02014b50) throw new FormatError("BAD_ZIP", `bad central header #${i}`);
      const flags = le16(data, p + 8);
      const method = le16(data, p + 10);
      const compressedSize = le32(data, p + 20);
      const size = le32(data, p + 24);
      const nameLen = le16(data, p + 28);
      const extraLen = le16(data, p + 30);
      const commentLen = le16(data, p + 32);
      const localHeaderOffset = le32(data, p + 42);
      if (p + 46 + nameLen > data.length) throw new FormatError("TRUNCATED", "zip entry name");
      const name = new TextDecoder("utf-8", { fatal: false }).decode(data.subarray(p + 46, p + 46 + nameLen));
      p += 46 + nameLen + extraLen + commentLen;

      if (name.includes("\0") || name.startsWith("/") || name.split("/").includes("..")) {
        throw new FormatError("BAD_ENTRY_NAME", `unsafe entry name ${JSON.stringify(name)}`);
      }
      if (seen.has(name)) throw new FormatError("DUPLICATE_ENTRY", `duplicate entry ${name}`);
      seen.add(name);
      if (size > limits.maxEntryBytes) throw new FormatError("ENTRY_TOO_LARGE", `${name} declares ${size} bytes`);
      entries.push({ name, method, compressedSize, size, localHeaderOffset, encrypted: (flags & 1) !== 0 });
    }
    return new ZipArchive(data, entries, limits);
  }

  names(): string[] {
    return [...this.entries.keys()];
  }

  has(name: string): boolean {
    return this.entries.has(name);
  }

  /** Reads and inflates one entry. Enforces per-entry, ratio and archive-wide limits. */
  async read(name: string): Promise<Uint8Array> {
    const e = this.entries.get(name);
    if (!e) throw new FormatError("NO_ENTRY", name);
    if (e.encrypted) throw new FormatError("ENCRYPTED", name);
    const lh = e.localHeaderOffset;
    if (le32(this.data, lh) !== 0x04034b50) throw new FormatError("BAD_ZIP", `bad local header for ${name}`);
    const start = lh + 30 + le16(this.data, lh + 26) + le16(this.data, lh + 28);
    const end = start + e.compressedSize;
    if (end > this.data.length) throw new FormatError("TRUNCATED", `entry ${name}`);
    const raw = this.data.subarray(start, end);

    let out: Uint8Array;
    if (e.method === 0) {
      out = raw;
    } else if (e.method === 8) {
      out = await inflateCapped(raw, Math.min(this.limits.maxEntryBytes, e.size || this.limits.maxEntryBytes), this.limits.maxRatio, name);
    } else {
      throw new FormatError("UNSUPPORTED_METHOD", `${name} uses compression method ${e.method}`);
    }
    if (out.length !== e.size) throw new FormatError("SIZE_MISMATCH", `${name}: declared ${e.size}, got ${out.length}`);
    this.totalRead += out.length;
    if (this.totalRead > this.limits.maxTotalBytes) {
      throw new FormatError("ARCHIVE_TOO_LARGE", `more than ${this.limits.maxTotalBytes} uncompressed bytes`);
    }
    return out;
  }

  async readText(name: string): Promise<string> {
    return new TextDecoder("utf-8").decode(await this.read(name));
  }
}

function findEocd(data: Uint8Array): number {
  // EOCD is 22 bytes + up to 65535 bytes of comment, at the end of the file.
  const min = Math.max(0, data.length - 22 - 65535);
  for (let i = data.length - 22; i >= min; i--) {
    if (data[i] === 0x50 && data[i + 1] === 0x4b && data[i + 2] === 0x05 && data[i + 3] === 0x06) return i;
  }
  throw new FormatError("NOT_A_ZIP", "end of central directory not found");
}

async function inflateCapped(raw: Uint8Array, cap: number, maxRatio: number, name: string): Promise<Uint8Array> {
  const stream = new Blob([raw as BlobPart]).stream().pipeThrough(new DecompressionStream("deflate-raw"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.length;
      if (total > cap) throw new FormatError("ENTRY_TOO_LARGE", `${name} inflates past ${cap} bytes`);
      if (total > 1024 * 1024 && total / Math.max(1, raw.length) > maxRatio) {
        throw new FormatError("ZIP_BOMB", `${name} compression ratio above ${maxRatio}:1`);
      }
      chunks.push(value);
    }
  } catch (err) {
    await reader.cancel().catch(() => {});
    if (err instanceof FormatError) throw err;
    throw new FormatError("BAD_DEFLATE", `${name}: ${(err as Error).message}`);
  }
  const out = new Uint8Array(total);
  let o = 0;
  for (const c of chunks) {
    out.set(c, o);
    o += c.length;
  }
  return out;
}
