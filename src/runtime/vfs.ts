/**
 * Virtual mod storage: the files mods see. There is no real file system here; mods get a small
 * folder tree held by the page (memory, saved per device by the page if it wants), shared by the
 * mods of one runtime like a real game folder:
 *
 *   /           game folder   (FabricLoader.getGameDir, relative paths)
 *   /config     config folder (FabricLoader.getConfigDir)
 *
 * Paths are normalised and clamped to this root (".." never leaves it). Limits: 1 MiB a file,
 * 8 MiB and 512 files in all; going over is an IOException in the mod, never a crash.
 *
 * Java side: java.nio.file Path/Paths/Files, java.io File, readers, writers and byte streams over
 * these files, plus StringReader/StringWriter. Anything else in java.nio.file / java.io.File* is
 * unsupported (the mod gets a strike if it insists).
 */
import { JArray } from "./values.ts";
import { JStream, JWatch, javaFormat, items as listItems } from "./jutil.ts";
import { box, type VM } from "./classlib.ts";
import { JDirStream, JFileAttrs } from "./jmore.ts";
import { JUri } from "./jtext.ts";

export const VFS_LIMITS = { fileBytes: 1 << 20, totalBytes: 8 << 20, files: 512 };

export class Vfs {
  readonly files = new Map<string, Uint8Array>();
  readonly dirs = new Set<string>(["/", "/config"]);
  /** Last-modified times (ms) of files written this session; files loaded from storage have none (0, as a missing file). */
  readonly mtimes = new Map<string, number>();
  /** Called after a file is written or deleted (the page saves it). */
  onChange: ((path: string, data: Uint8Array | null) => void) | null = null;

  total(): number {
    let n = 0;
    for (const f of this.files.values()) n += f.length;
    return n;
  }
  isDir(p: string): boolean {
    if (this.dirs.has(p)) return true;
    const pre = p === "/" ? "/" : `${p}/`;
    for (const f of this.files.keys()) if (f.startsWith(pre)) return true;
    return false;
  }
  /** Writes a file; returns an error message instead of throwing. */
  write(p: string, data: Uint8Array): string | null {
    if (p === "/" || this.isDir(p)) return `${p} is a directory`;
    if (data.length > VFS_LIMITS.fileBytes) return `${p}: file too large for mod storage (max ${VFS_LIMITS.fileBytes} bytes)`;
    const old = this.files.get(p);
    if (!old && this.files.size >= VFS_LIMITS.files) return "mod storage is full (too many files)";
    if (this.total() - (old?.length ?? 0) + data.length > VFS_LIMITS.totalBytes) return "mod storage is full";
    this.files.set(p, data);
    this.mtimes.set(p, Date.now());
    for (let d = parent(p); d && !this.dirs.has(d); d = parent(d)) this.dirs.add(d);
    this.onChange?.(p, data);
    return null;
  }
  delete(p: string): boolean {
    this.mtimes.delete(p);
    if (this.files.delete(p)) {
      this.onChange?.(p, null);
      return true;
    }
    if (this.dirs.has(p) && p !== "/" && p !== "/config" && !this.isDirNonEmpty(p)) return this.dirs.delete(p);
    return false;
  }
  private isDirNonEmpty(p: string): boolean {
    const pre = `${p}/`;
    for (const f of this.files.keys()) if (f.startsWith(pre)) return true;
    for (const d of this.dirs) if (d.startsWith(pre)) return true;
    return false;
  }
  list(p: string): string[] {
    const pre = p === "/" ? "/" : `${p}/`;
    const out = new Set<string>();
    for (const k of [...this.files.keys(), ...this.dirs]) {
      if (!k.startsWith(pre) || k === p) continue;
      const rest = k.slice(pre.length);
      if (rest) out.add(pre + rest.split("/")[0]);
    }
    return [...out].sort();
  }
}

/** "/a/./b/../c" -> "/a/c"; relative paths are under the game folder; never above "/". */
export function normPath(p: string): string {
  const out: string[] = [];
  for (const part of p.replace(/\\/g, "/").split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") out.pop();
    else out.push(part);
  }
  return `/${out.join("/")}`;
}
function parent(p: string): string | null {
  if (p === "/") return null;
  const i = p.lastIndexOf("/");
  return i <= 0 ? "/" : p.slice(0, i);
}
const baseName = (p: string): string => (p === "/" ? "" : p.slice(p.lastIndexOf("/") + 1));

// ---------------------------------------------------------------------------------------------
// Java objects

export class JPath {
  /** `rel`: the path as the mod wrote it (relative paths print without the leading "/"). */
  constructor(
    readonly p: string,
    readonly rel = false,
  ) {}
  toString(): string {
    return this.rel ? this.p.slice(1) : this.p;
  }
}
export class JFile {
  constructor(
    readonly p: string,
    readonly rel = false,
  ) {}
  toString(): string {
    return this.rel ? this.p.slice(1) : this.p;
  }
}
/** java.util.Scanner over a file's or string's text (whitespace tokens, lines, ints, doubles). */
export class JScanner {
  pos = 0;
  /** useDelimiter: null = whitespace; "whole" = \\A / \\z (the rest is one token). */
  delim: RegExp | "whole" | null = null;
  constructor(readonly text: string) {}
}
export class JReader {
  pos = 0;
  constructor(readonly text: string) {}
}
/** An OutputStream that isn't one of ours (a mod's subclass, a game stream): bytes go to its write([BII)V. */
export class ForeignOut {
  constructor(readonly stream: unknown) {}
}
export class JWriter {
  buf = "";
  constructor(
    /** Where the text goes: a file, a byte stream, or nowhere (StringWriter). */
    readonly sink: { file: string; prefix: string } | JOutStream | ForeignOut | null,
    readonly autoFlush = false,
  ) {}
}
export class JInStream {
  pos = 0;
  constructor(readonly data: Uint8Array) {}
}
export class JOutStream {
  chunks: number[] = [];
  constructor(
    readonly file: string | null,
    readonly prefix: Uint8Array = new Uint8Array(),
  ) {}
}
export class JOpenOption {
  constructor(
    readonly cls: string,
    readonly name: string,
  ) {}
}

/** java.nio.file.attribute.FileTime: a file's last-modified time (ms). */
export class JFileTime {
  constructor(readonly ms: number) {}
}

export const NOT_VFS = Symbol("not vfs");
const enc = new TextEncoder();
const dec = new TextDecoder();

const READER = ["java/io/Reader", "java/io/BufferedReader", "java/io/InputStreamReader", "java/io/FileReader", "java/io/StringReader", "java/io/Closeable", "java/lang/AutoCloseable", "java/lang/Readable"];
const WRITER = ["java/io/Writer", "java/io/BufferedWriter", "java/io/OutputStreamWriter", "java/io/FileWriter", "java/io/PrintWriter", "java/io/StringWriter", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable", "java/lang/Appendable"];
const INS = ["java/io/InputStream", "java/io/FileInputStream", "java/io/BufferedInputStream", "java/io/ByteArrayInputStream", "java/io/Closeable", "java/lang/AutoCloseable"];
const OUTS = ["java/io/OutputStream", "java/io/FileOutputStream", "java/io/BufferedOutputStream", "java/io/ByteArrayOutputStream", "java/io/Closeable", "java/io/Flushable", "java/lang/AutoCloseable"];

/** FileSystems.getDefault(): the virtual mod storage as a FileSystem (getPath, separator). */
export class JFileSystem {}
export const DEFAULT_FS = new JFileSystem();

export function vfsInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JFileSystem) return cls === "java/nio/file/FileSystem" || cls === "java/io/Closeable" || cls === "java/lang/AutoCloseable";
  if (v instanceof JPath) return ["java/nio/file/Path", "java/lang/Comparable", "java/lang/Iterable", "java/nio/file/Watchable"].includes(cls);
  if (v instanceof JFile) return ["java/io/File", "java/lang/Comparable", "java/io/Serializable"].includes(cls);
  if (v instanceof JReader) return READER.includes(cls);
  if (v instanceof JWriter) return WRITER.includes(cls);
  if (v instanceof JInStream) return INS.includes(cls);
  if (v instanceof JOutStream) return OUTS.includes(cls);
  if (v instanceof JScanner) return ["java/util/Scanner", "java/util/Iterator", "java/io/Closeable", "java/lang/AutoCloseable"].includes(cls);
  if (v instanceof JFileTime) return cls === "java/nio/file/attribute/FileTime" || cls === "java/lang/Comparable";
  if (v instanceof JOpenOption) return [v.cls, "java/nio/file/OpenOption", "java/nio/file/CopyOption", "java/lang/Enum"].includes(cls);
  return undefined;
}

export const isVfsObject = (v: unknown): boolean =>
  v instanceof JFileSystem || v instanceof JPath || v instanceof JFile || v instanceof JReader || v instanceof JWriter || v instanceof JInStream || v instanceof JOutStream || v instanceof JOpenOption || v instanceof JFileTime || v instanceof JScanner;

/** Owners this file answers for (the rest of java/io/File* and java/nio/file stays blocked). */
export function isVfsOwner(owner: string): boolean {
  return (
    owner === GUAVA_FILES ||
    owner === "java/nio/file/Path" ||
    owner === "java/nio/file/Paths" ||
    owner === "java/nio/file/Files" ||
    owner === "java/nio/file/StandardOpenOption" ||
    owner === "java/nio/file/attribute/FileTime" ||
    owner === "java/util/Scanner" ||
    owner === "java/nio/file/LinkOption" ||
    owner === "java/nio/file/StandardCopyOption" ||
    owner === "java/nio/file/NoSuchFileException" ||
    owner === "java/nio/file/FileAlreadyExistsException" ||
    owner === "java/nio/file/FileSystemException" ||
    owner === "java/io/File" ||
    owner === "java/io/FileReader" ||
    owner === "java/io/FileWriter" ||
    owner === "java/io/FileInputStream" ||
    owner === "java/io/FileOutputStream" ||
    owner === "java/io/FileNotFoundException"
  );
}

function vfs(vm: VM): Vfs {
  const v = (vm as { vfs?: Vfs }).vfs;
  if (!v) vm.throwJava("java/io/IOException", "no mod storage in this runtime");
  return v;
}

/** All the bytes left in an InputStream: one of ours directly, any other through its read([BII)I. */
function readAllOf(stream: unknown, vm: VM): Uint8Array {
  if (stream instanceof JInStream) {
    const out = stream.data.slice(stream.pos);
    stream.pos = stream.data.length;
    return out;
  }
  if (stream === null || stream === undefined) vm.throwJava("java/lang/NullPointerException", null);
  const parts: number[] = [];
  const buf = new JArray("[B", new Int8Array(8192));
  for (;;) {
    const n = Number(vm.callVirtual(stream, "read", "([BII)I", [buf, 0, 8192]));
    if (n < 0) break;
    const d = buf.data as Int8Array;
    for (let i = 0; i < n; i++) parts.push(d[i] & 255);
  }
  return Uint8Array.from(parts);
}
const pathOf = (v: unknown, vm: VM): string => {
  if (v instanceof JPath || v instanceof JFile) return v.p;
  if (typeof v === "string") return normPath(v);
  if (v === null || v === undefined) vm.throwJava("java/lang/NullPointerException", null);
  return normPath(vm.str(v));
};
const mkPath = (s: string): JPath => new JPath(normPath(s), !s.replace(/\\/g, "/").startsWith("/"));
const mkFile = (s: string): JFile => new JFile(normPath(s), !s.replace(/\\/g, "/").startsWith("/"));
const join = (a: JPath | JFile, b: string): string => (b.startsWith("/") ? normPath(b) : normPath(`${a.p}/${b}`));
const optNames = (arr: unknown): string[] => (arr instanceof JArray ? (arr.data as unknown[]).filter((o): o is JOpenOption => o instanceof JOpenOption).map((o) => o.name) : []);

export function readFile(p: string, vm: VM): Uint8Array {
  const f = vfs(vm).files.get(p);
  if (!f) {
    if (vfs(vm).isDir(p)) vm.throwJava("java/io/IOException", `${p} is a directory`);
    vm.throwJava("java/nio/file/NoSuchFileException", p);
  }
  return f;
}
export function writeFile(p: string, data: Uint8Array, vm: VM, opts: string[] = []): void {
  const v = vfs(vm);
  const exists = v.files.has(p);
  if (opts.includes("CREATE_NEW") && exists) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
  const par = parent(p);
  if (par && !v.isDir(par)) vm.throwJava("java/nio/file/NoSuchFileException", par);
  let bytes = data;
  if (opts.includes("APPEND") && exists) {
    const old = v.files.get(p)!;
    bytes = new Uint8Array(old.length + data.length);
    bytes.set(old);
    bytes.set(data, old.length);
  }
  const err = v.write(p, bytes);
  if (err) vm.throwJava("java/io/IOException", err);
}
function flushWriter(w: JWriter, vm: VM): void {
  if (w.sink instanceof JOutStream) {
    for (const b of enc.encode(w.buf)) w.sink.chunks.push(b);
    w.buf = "";
    flushOut(w.sink, vm);
  } else if (w.sink instanceof ForeignOut) {
    if (!w.buf) return;
    const bytes = enc.encode(w.buf);
    w.buf = "";
    vm.callVirtual(w.sink.stream, "write", "([BII)V", [new JArray("[B", Int8Array.from(bytes, (b) => (b << 24) >> 24)), 0, bytes.length]);
  } else if (w.sink) {
    writeFile(w.sink.file, enc.encode(w.sink.prefix + w.buf), vm);
  }
}
function flushOut(o: JOutStream, vm: VM): void {
  if (!o.file) return;
  const out = new Uint8Array(o.prefix.length + o.chunks.length);
  out.set(o.prefix);
  out.set(o.chunks, o.prefix.length);
  writeFile(o.file, out, vm);
}
function openWriterFor(p: string, append: boolean, vm: VM): JWriter {
  const v = vfs(vm);
  if (v.isDir(p)) vm.throwJava("java/io/FileNotFoundException", `${p} (Is a directory)`);
  const par = parent(p);
  if (par && !v.isDir(par)) vm.throwJava("java/io/FileNotFoundException", `${p} (No such file or directory)`);
  const prefix = append && v.files.has(p) ? dec.decode(v.files.get(p)) : "";
  const w = new JWriter({ file: p, prefix });
  flushWriter(w, vm); // creates/truncates the file now, like Java
  return w;
}
function openOutFor(p: string, append: boolean, vm: VM): JOutStream {
  const v = vfs(vm);
  if (v.isDir(p)) vm.throwJava("java/io/FileNotFoundException", `${p} (Is a directory)`);
  const par = parent(p);
  if (par && !v.isDir(par)) vm.throwJava("java/io/FileNotFoundException", `${p} (No such file or directory)`);
  const o = new JOutStream(p, append && v.files.has(p) ? v.files.get(p)! : new Uint8Array());
  flushOut(o, vm);
  return o;
}
function readerFile(p: string, vm: VM): JReader {
  const f = vfs(vm).files.get(p);
  if (!f) vm.throwJava("java/io/FileNotFoundException", `${p} (No such file or directory)`);
  return new JReader(dec.decode(f));
}

function mkdirs(p: string, vm: VM): boolean {
  const v = vfs(vm);
  if (v.files.has(p)) return false;
  const made: string[] = [];
  for (let d: string | null = p; d && !v.dirs.has(d); d = parent(d)) {
    if (v.files.has(d)) return false;
    made.push(d);
  }
  for (const d of made) v.dirs.add(d);
  return made.length > 0;
}

// ---------------------------------------------------------------------------------------------
// Static members

export function vfsGetStatic(owner: string, name: string): unknown {
  if (owner === "java/io/File") {
    const v: Record<string, unknown> = { separator: "/", separatorChar: 47, pathSeparator: ":", pathSeparatorChar: 58 };
    if (Object.hasOwn(v, name)) return v[name];
  }
  if (owner === "java/nio/file/StandardOpenOption" || owner === "java/nio/file/LinkOption" || owner === "java/nio/file/StandardCopyOption" || owner === "java/nio/file/StandardWatchEventKinds") return new JOpenOption(owner, name);
  return NOT_VFS;
}

/** Guava's com.google.common.io.Files (JamLib reads a list file with it): over mod storage too. */
const GUAVA_FILES = "com/google/common/io/Files";
/** Guava Files methods served here (the scan counts them as provided). */
export const GUAVA_FILES_PROVIDED = new Set(["readLines", "readFirstLine", "toString", "toByteArray", "write", "append", "createParentDirs", "touch", "getFileExtension", "getNameWithoutExtension"]);
export const guavaFilesProvides = (owner: string, name: string): boolean => owner === GUAVA_FILES && GUAVA_FILES_PROVIDED.has(name);
function guavaFiles(name: string, desc: string, args: unknown[], vm: VM): unknown {
  const file = (x: unknown) => (x instanceof JFile ? x.p : vm.throwJava("java/lang/NullPointerException", null));
  const text = (p: string) => new TextDecoder().decode(readFile(p, vm));
  switch (name + desc) {
    case "readLines(Ljava/io/File;Ljava/nio/charset/Charset;)Ljava/util/List;": {
      const t = text(file(args[0]));
      const lines = t.split(/\r\n|\n|\r/);
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      return vm.newList(lines);
    }
    case "readFirstLine(Ljava/io/File;Ljava/nio/charset/Charset;)Ljava/lang/String;": {
      const t = text(file(args[0]));
      return t ? t.split(/\r\n|\n|\r/)[0] : null;
    }
    case "toString(Ljava/io/File;Ljava/nio/charset/Charset;)Ljava/lang/String;":
      return text(file(args[0]));
    case "toByteArray(Ljava/io/File;)[B": {
      const b = readFile(file(args[0]), vm);
      return new JArray("[B", Int8Array.from(b, (x) => (x << 24) >> 24));
    }
    case "write(Ljava/lang/CharSequence;Ljava/io/File;Ljava/nio/charset/Charset;)V":
      writeFile(file(args[1]), new TextEncoder().encode(vm.str(args[0])), vm);
      return undefined;
    case "append(Ljava/lang/CharSequence;Ljava/io/File;Ljava/nio/charset/Charset;)V":
      writeFile(file(args[1]), new TextEncoder().encode(vm.str(args[0])), vm, ["APPEND"]);
      return undefined;
    case "write([BLjava/io/File;)V":
      writeFile(file(args[1]), Uint8Array.from((args[0] as JArray).data as Int8Array, (x) => x & 0xff), vm);
      return undefined;
    case "createParentDirs(Ljava/io/File;)V": {
      const par = parent(file(args[0]));
      if (par) mkdirs(par, vm);
      return undefined;
    }
    case "touch(Ljava/io/File;)V": {
      const p = file(args[0]);
      if (!vfs(vm).files.has(p)) writeFile(p, new Uint8Array(), vm);
      else vfs(vm).mtimes.set(p, Date.now());
      return undefined;
    }
    case "getFileExtension(Ljava/lang/String;)Ljava/lang/String;": {
      const n = baseName(vm.str(args[0]));
      const i = n.lastIndexOf(".");
      return i < 0 ? "" : n.slice(i + 1);
    }
    case "getNameWithoutExtension(Ljava/lang/String;)Ljava/lang/String;": {
      const n = baseName(vm.str(args[0]));
      const i = n.lastIndexOf(".");
      return i < 0 ? n : n.slice(0, i);
    }
  }
  return NOT_VFS;
}

export function vfsInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (owner === "java/nio/file/attribute/FileTime") {
    if (name === "fromMillis") return new JFileTime(Number(args[0] as bigint));
    return NOT_VFS;
  }
  if (owner === GUAVA_FILES) return guavaFiles(name, desc, args, vm);
  const v = () => vfs(vm);
  if (owner === "java/nio/file/Paths" || owner === "java/nio/file/Path") {
    if (name === "get" || name === "of") {
      if (desc.startsWith("(Ljava/net/URI;")) return NOT_VFS;
      const more = args[1] instanceof JArray ? (args[1].data as unknown[]).map((x) => vm.str(x)) : [];
      return mkPath([vm.str(args[0]), ...more].join("/"));
    }
    return NOT_VFS;
  }
  if (owner !== "java/nio/file/Files") return NOT_VFS;
  // Files.copy(InputStream, Path, CopyOption...): the stream's bytes become the file (NightConfig's
  // FileNotFoundAction.copyData writing a default config: Forge Config API Port and the 7 Fuzs/config mods
  // on it, run lab/bisect-a "WritingException: An I/O error occured").
  if (name === "copy" && desc.startsWith("(Ljava/io/InputStream;Ljava/nio/file/Path;")) {
    if (!(args[1] instanceof JPath)) return NOT_VFS;
    const to = args[1].p;
    if (v().files.has(to) && !optNames(args[2]).includes("REPLACE_EXISTING")) vm.throwJava("java/nio/file/FileAlreadyExistsException", to);
    const bytes = readAllOf(args[0], vm);
    writeFile(to, bytes, vm);
    return BigInt(bytes.length);
  }
  // Files.copy(Path, OutputStream): the file's bytes to the stream.
  if (name === "copy" && desc.startsWith("(Ljava/nio/file/Path;Ljava/io/OutputStream;)")) {
    const bytes = readFile(pathOf(args[0], vm), vm);
    if (args[1] instanceof JOutStream) {
      for (const b of bytes) args[1].chunks.push(b);
      flushOut(args[1], vm);
    } else vm.callVirtual(args[1], "write", "([BII)V", [new JArray("[B", Int8Array.from(bytes, (b) => (b << 24) >> 24)), 0, bytes.length]);
    return BigInt(bytes.length);
  }
  const p = args.length ? pathOf(args[0], vm) : "/";
  const opts = optNames(args[args.length - 1]);
  switch (name) {
    // A folder's entries as Paths (list: one level; walk: the folder and everything under it, depth first).
    case "list":
    case "walk": {
      if (!v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      const rel = args[0] instanceof JPath ? args[0].rel : false;
      const max = name === "walk" && typeof args[1] === "number" ? args[1] : Infinity;
      const out: JPath[] = name === "walk" ? [new JPath(p, rel)] : [];
      const visit = (dir: string, depth: number) => {
        for (const c of v().list(dir)) {
          out.push(new JPath(c, rel));
          if (name === "walk" && depth + 1 < max && v().isDir(c)) visit(c, depth + 1);
        }
      };
      if (max > 0) visit(p, 0);
      return new JStream(out);
    }
    // DirectoryStream: a folder's entries (one level), optionally filtered (runtime/jmore.ts JDirStream).
    case "newDirectoryStream": {
      if (!v().isDir(p)) vm.throwJava(v().files.has(p) ? "java/nio/file/NotDirectoryException" : "java/nio/file/NoSuchFileException", p);
      const rel = args[0] instanceof JPath ? args[0].rel : false;
      let out = v().list(p).map((c) => new JPath(c, rel));
      if (desc.includes("Ljava/lang/String;")) {
        const glob = vm.str(args[1]);
        const re = new RegExp(`^${glob.replace(/[.+^$()|[\]\\]/g, "\\$&").replace(/\*/g, "[^/]*").replace(/\?/g, "[^/]").replace(/\{([^}]*)\}/g, (_, x: string) => `(${x.split(",").join("|")})`)}$`);
        out = out.filter((q) => re.test(q.p.slice(q.p.lastIndexOf("/") + 1)));
      } else if (desc.includes("DirectoryStream$Filter")) {
        out = out.filter((q) => !!vm.callVirtual(args[1], "accept", "(Ljava/lang/Object;)Z", [q]));
      }
      return new JDirStream(out);
    }
    case "readAttributes":
      if (desc.includes("Ljava/lang/Class;")) {
        if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
        return new JFileAttrs(v().isDir(p), BigInt(v().files.get(p)?.length ?? 0), v().mtimes.get(p) ?? 0);
      }
      return NOT_VFS;
    case "getFileAttributeView":
      return null;
    case "isSameFile":
      return p === pathOf(args[1], vm) ? 1 : 0;
    case "readSymbolicLink":
      vm.throwJava("java/nio/file/NotLinkException", p);
      return undefined;
    case "mismatch": {
      const x = readFile(p, vm), y = readFile(pathOf(args[1], vm), vm);
      for (let i = 0; i < Math.min(x.length, y.length); i++) if (x[i] !== y[i]) return BigInt(i);
      return x.length === y.length ? -1n : BigInt(Math.min(x.length, y.length));
    }
    case "find": {
      const rel = args[0] instanceof JPath ? args[0].rel : false;
      const max = args[1] as number;
      const out: JPath[] = [];
      const visit = (q: string, depth: number) => {
        const jp = new JPath(q, rel);
        const attrs = new JFileAttrs(v().isDir(q), BigInt(v().files.get(q)?.length ?? 0), v().mtimes.get(q) ?? 0);
        if (vm.callVirtual(args[2], "test", "(Ljava/lang/Object;Ljava/lang/Object;)Z", [jp, attrs])) out.push(jp);
        if (depth < max && v().isDir(q)) for (const c of v().list(q)) visit(c, depth + 1);
      };
      if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      visit(p, 0);
      return new JStream(out);
    }
    // walkFileTree: the visitor's pre/post/visitFile in Java's order; its answers steer the walk.
    case "walkFileTree": {
      const visitor = args[args.length - 1];
      const max = desc.includes("Ljava/util/Set;I") ? (args[2] as number) : 2147483647;
      const rel = args[0] instanceof JPath ? args[0].rel : false;
      const res = (r: unknown) => (r === null || r === undefined ? "CONTINUE" : typeof r === "string" ? r : vm.str(vm.callVirtual(r, "name", "()Ljava/lang/String;", [])));
      const attrsOf = (q: string) => new JFileAttrs(v().isDir(q), BigInt(v().files.get(q)?.length ?? 0), v().mtimes.get(q) ?? 0);
      let terminated = false;
      const walk = (q: string, depth: number): void => {
        if (terminated) return;
        const jp = new JPath(q, rel);
        if (v().isDir(q) && depth < max) {
          const pre = res(vm.callVirtual(visitor, "preVisitDirectory", "(Ljava/lang/Object;Ljava/nio/file/attribute/BasicFileAttributes;)Ljava/nio/file/FileVisitResult;", [jp, attrsOf(q)]));
          if (pre === "TERMINATE") return void (terminated = true);
          if (pre === "SKIP_SUBTREE" || pre === "SKIP_SIBLINGS") return;
          for (const c of v().list(q)) {
            if (terminated) return;
            walk(c, depth + 1);
          }
          if (res(vm.callVirtual(visitor, "postVisitDirectory", "(Ljava/lang/Object;Ljava/io/IOException;)Ljava/nio/file/FileVisitResult;", [jp, null])) === "TERMINATE") terminated = true;
        } else if (res(vm.callVirtual(visitor, "visitFile", "(Ljava/lang/Object;Ljava/nio/file/attribute/BasicFileAttributes;)Ljava/nio/file/FileVisitResult;", [jp, attrsOf(q)])) === "TERMINATE") terminated = true;
      };
      if (!v().files.has(p) && !v().isDir(p)) vm.callVirtual(visitor, "visitFileFailed", "(Ljava/lang/Object;Ljava/io/IOException;)Ljava/nio/file/FileVisitResult;", [new JPath(p, rel), null]);
      else walk(p, 0);
      return args[0];
    }
    case "exists":
      return v().files.has(p) || v().isDir(p) ? 1 : 0;
    case "notExists":
      return v().files.has(p) || v().isDir(p) ? 0 : 1;
    case "isDirectory":
      return v().isDir(p) ? 1 : 0;
    case "isRegularFile":
      return v().files.has(p) ? 1 : 0;
    case "isReadable":
    case "isWritable":
      return v().files.has(p) || v().isDir(p) ? 1 : 0;
    case "isHidden":
    case "isSymbolicLink":
      return 0;
    case "createDirectories":
      if (v().files.has(p)) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
      mkdirs(p, vm);
      return args[0];
    case "createDirectory": {
      if (v().files.has(p) || v().isDir(p)) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
      const par = parent(p);
      if (par && !v().isDir(par)) vm.throwJava("java/nio/file/NoSuchFileException", par);
      v().dirs.add(p);
      return args[0];
    }
    case "createFile":
      if (v().files.has(p) || v().isDir(p)) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
      writeFile(p, new Uint8Array(), vm);
      return args[0];
    case "createTempFile":
    case "createTempDirectory": {
      // (dir, prefix, suffix, attrs) / (prefix, suffix, attrs) / (dir, prefix, attrs) / (prefix, attrs):
      // a fresh name in that folder (or /tmp) of the mod storage.
      const inDir = args[0] instanceof JPath;
      const dir = inDir ? p : "/tmp";
      const strs = args.slice(inDir ? 1 : 0).filter((x) => typeof x === "string" || x === null) as (string | null)[];
      const prefix = strs[0] ?? "";
      const suffix = name === "createTempFile" ? (strs[1] ?? ".tmp") : "";
      if (!v().isDir(dir)) {
        if (inDir) vm.throwJava("java/nio/file/NoSuchFileException", dir);
        mkdirs(dir, vm);
      }
      let target = "";
      for (let n = 0; !target || v().files.has(target) || v().isDir(target); n++) target = `${dir === "/" ? "" : dir}/${prefix}${(Date.now() + n).toString(36)}${n}${suffix}`;
      if (name === "createTempFile") writeFile(target, new Uint8Array(), vm);
      else v().dirs.add(target);
      return mkPath(target);
    }
    case "readString":
      return dec.decode(readFile(p, vm));
    case "readAllBytes": {
      const f = readFile(p, vm);
      vm.alloc(f.length);
      return new JArray("[B", Int8Array.from(f, (b) => (b << 24) >> 24));
    }
    case "readAllLines": {
      const text = dec.decode(readFile(p, vm));
      const lines = text.split(/\r\n|\n|\r/);
      if (lines.length && lines[lines.length - 1] === "") lines.pop();
      return vm.newList(lines);
    }
    case "writeString":
      writeFile(p, enc.encode(vm.str(args[1])), vm, opts);
      return args[0];
    case "write": {
      if (desc.startsWith("(Ljava/nio/file/Path;[B")) {
        const a = args[1] as JArray;
        writeFile(p, Uint8Array.from(a.data as Int8Array, (b) => b & 0xff), vm, opts);
      } else {
        // write(Path, Iterable<CharSequence>[, Charset], OpenOption...)
        const items: string[] = [];
        const it = vm.callVirtual(args[1], "iterator", "()Ljava/util/Iterator;", []);
        while (vm.callVirtual(it, "hasNext", "()Z", [])) items.push(vm.str(vm.callVirtual(it, "next", "()Ljava/lang/Object;", [])));
        writeFile(p, enc.encode(items.map((l) => `${l}\n`).join("")), vm, opts);
      }
      return args[0];
    }
    case "newBufferedReader":
      return new JReader(dec.decode(readFile(p, vm)));
    case "newBufferedWriter":
      return newFileWriter(p, opts, vm);
    case "newInputStream":
      return new JInStream(readFile(p, vm));
    case "newOutputStream": {
      if (opts.includes("CREATE_NEW") && v().files.has(p)) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
      return openOutFor(p, opts.includes("APPEND"), vm);
    }
    case "delete":
      if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      if (!v().delete(p)) vm.throwJava("java/nio/file/DirectoryNotEmptyException", p);
      return undefined;
    case "deleteIfExists":
      return v().delete(p) ? 1 : 0;
    case "size":
      return BigInt(readFile(p, vm).length);
    case "getLastModifiedTime":
      if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      return new JFileTime(v().mtimes.get(p) ?? 0);
    case "setLastModifiedTime":
      if (args[1] instanceof JFileTime) v().mtimes.set(p, args[1].ms);
      return args[0];
    // Attributes (Puzzle, Fzzy Config: "dos:hidden" on a config folder): the virtual storage keeps none
    // but the modified time; setting one is accepted, as on a file system without that view.
    case "setAttribute": {
      if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      const attr = vm.str(args[1]);
      if ((attr === "lastModifiedTime" || attr === "basic:lastModifiedTime") && args[2] instanceof JFileTime) v().mtimes.set(p, args[2].ms);
      return args[0];
    }
    case "getAttribute": {
      if (!v().files.has(p) && !v().isDir(p)) vm.throwJava("java/nio/file/NoSuchFileException", p);
      const attr = vm.str(args[1]).replace(/^basic:/, "");
      if (attr === "lastModifiedTime" || attr === "lastAccessTime" || attr === "creationTime") return new JFileTime(v().mtimes.get(p) ?? 0);
      if (attr === "size") return box("J", BigInt(v().files.get(p)?.length ?? 0));
      if (attr === "isDirectory") return box("Z", v().isDir(p) ? 1 : 0);
      if (attr === "isRegularFile") return box("Z", v().files.has(p) ? 1 : 0);
      if (attr === "isSymbolicLink" || attr === "isOther" || attr === "dos:hidden" || attr === "dos:readonly") return box("Z", 0);
      vm.throwJava("java/lang/UnsupportedOperationException", `'${vm.str(args[1])}' not recognized`);
    }
    case "copy":
    case "move": {
      if (!(args[1] instanceof JPath)) return NOT_VFS;
      const to = args[1].p;
      if (v().files.has(to) && !opts.includes("REPLACE_EXISTING")) vm.throwJava("java/nio/file/FileAlreadyExistsException", to);
      writeFile(to, readFile(p, vm), vm);
      if (name === "move") v().delete(p);
      return args[1];
    }
  }
  return NOT_VFS;
}

function newFileWriter(p: string, opts: string[], vm: VM): JWriter {
  if (opts.includes("CREATE_NEW") && vfs(vm).files.has(p)) vm.throwJava("java/nio/file/FileAlreadyExistsException", p);
  if (!opts.length || opts.includes("CREATE") || opts.includes("CREATE_NEW") || vfs(vm).files.has(p)) return openWriterFor(p, opts.includes("APPEND"), vm);
  vm.throwJava("java/nio/file/NoSuchFileException", p);
}

// ---------------------------------------------------------------------------------------------
// Constructors

export function vfsConstruct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  const s = (i: number) => vm.str(args[i]);
  switch (`${owner}${desc}`) {
    case "java/io/File(Ljava/lang/String;)V":
      return mkFile(s(0));
    case "java/io/File(Ljava/io/File;Ljava/lang/String;)V":
      return args[0] === null ? mkFile(s(1)) : new JFile(join(args[0] as JFile, s(1)), (args[0] as JFile).rel);
    case "java/io/File(Ljava/lang/String;Ljava/lang/String;)V":
      return args[0] === null ? mkFile(s(1)) : mkFile(`${s(0)}/${s(1)}`);
    case "java/util/Scanner(Ljava/io/File;)V":
    case "java/util/Scanner(Ljava/io/File;Ljava/lang/String;)V":
    case "java/util/Scanner(Ljava/io/File;Ljava/nio/charset/Charset;)V":
    case "java/util/Scanner(Ljava/nio/file/Path;)V":
    case "java/util/Scanner(Ljava/nio/file/Path;Ljava/lang/String;)V":
    case "java/util/Scanner(Ljava/nio/file/Path;Ljava/nio/charset/Charset;)V": {
      const p = pathOf(args[0], vm);
      if (!vfs(vm).files.has(p)) vm.throwJava("java/io/FileNotFoundException", `${p} (No such file or directory)`);
      return new JScanner(dec.decode(readFile(p, vm)));
    }
    case "java/util/Scanner(Ljava/lang/String;)V":
      return new JScanner(vm.str(args[0]));
    case "java/io/FileReader(Ljava/io/File;)V":
    case "java/io/FileReader(Ljava/lang/String;)V":
    case "java/io/FileReader(Ljava/io/File;Ljava/nio/charset/Charset;)V":
    case "java/io/FileReader(Ljava/lang/String;Ljava/nio/charset/Charset;)V":
      return readerFile(pathOf(args[0], vm), vm);
    case "java/io/FileWriter(Ljava/io/File;)V":
    case "java/io/FileWriter(Ljava/lang/String;)V":
    case "java/io/FileWriter(Ljava/io/File;Ljava/nio/charset/Charset;)V":
      return openWriterFor(pathOf(args[0], vm), false, vm);
    case "java/io/FileWriter(Ljava/io/File;Z)V":
    case "java/io/FileWriter(Ljava/lang/String;Z)V":
      return openWriterFor(pathOf(args[0], vm), !!args[1], vm);
    case "java/io/FileInputStream(Ljava/io/File;)V":
    case "java/io/FileInputStream(Ljava/lang/String;)V": {
      const p = pathOf(args[0], vm);
      const f = vfs(vm).files.get(p);
      if (!f) vm.throwJava("java/io/FileNotFoundException", `${p} (No such file or directory)`);
      return new JInStream(f);
    }
    case "java/io/FileOutputStream(Ljava/io/File;)V":
    case "java/io/FileOutputStream(Ljava/lang/String;)V":
      return openOutFor(pathOf(args[0], vm), false, vm);
    case "java/io/FileOutputStream(Ljava/io/File;Z)V":
    case "java/io/FileOutputStream(Ljava/lang/String;Z)V":
      return openOutFor(pathOf(args[0], vm), !!args[1], vm);
    // Wrappers: the wrapped object does the work.
    case "java/io/BufferedReader(Ljava/io/Reader;)V":
    case "java/io/BufferedReader(Ljava/io/Reader;I)V":
      return args[0] instanceof JReader ? args[0] : NOT_VFS;
    case "java/io/BufferedWriter(Ljava/io/Writer;)V":
    case "java/io/BufferedWriter(Ljava/io/Writer;I)V":
      return args[0] instanceof JWriter ? args[0] : NOT_VFS;
    case "java/io/BufferedInputStream(Ljava/io/InputStream;)V":
    case "java/io/BufferedInputStream(Ljava/io/InputStream;I)V":
      return args[0] instanceof JInStream ? args[0] : NOT_VFS;
    case "java/io/BufferedOutputStream(Ljava/io/OutputStream;)V":
    case "java/io/BufferedOutputStream(Ljava/io/OutputStream;I)V":
      return args[0] instanceof JOutStream ? args[0] : NOT_VFS;
    case "java/io/InputStreamReader(Ljava/io/InputStream;)V":
    case "java/io/InputStreamReader(Ljava/io/InputStream;Ljava/nio/charset/Charset;)V":
    case "java/io/InputStreamReader(Ljava/io/InputStream;Ljava/lang/String;)V": {
      if (!(args[0] instanceof JInStream)) return NOT_VFS;
      const r = new JReader(dec.decode(args[0].data.subarray(args[0].pos)));
      args[0].pos = args[0].data.length;
      return r;
    }
    case "java/io/OutputStreamWriter(Ljava/io/OutputStream;)V":
    case "java/io/OutputStreamWriter(Ljava/io/OutputStream;Ljava/nio/charset/Charset;)V":
    case "java/io/OutputStreamWriter(Ljava/io/OutputStream;Ljava/lang/String;)V":
      // Over any other OutputStream too (CristelLib's RuntimePackUtil.serializeJson, run 49198757832).
      return args[0] instanceof JOutStream ? new JWriter(args[0]) : args[0] !== null && args[0] !== undefined ? new JWriter(new ForeignOut(args[0])) : NOT_VFS;
    case "java/io/PrintWriter(Ljava/io/Writer;)V":
    case "java/io/PrintWriter(Ljava/io/Writer;Z)V":
      return args[0] instanceof JWriter ? args[0] : NOT_VFS;
    case "java/io/PrintWriter(Ljava/io/File;)V":
    case "java/io/PrintWriter(Ljava/lang/String;)V":
    // With a charset (Villager Names' Names.setCustomNames, run 47869559074): files are UTF-8 here.
    case "java/io/PrintWriter(Ljava/io/File;Ljava/nio/charset/Charset;)V":
    case "java/io/PrintWriter(Ljava/lang/String;Ljava/nio/charset/Charset;)V":
    case "java/io/PrintWriter(Ljava/io/File;Ljava/lang/String;)V":
    case "java/io/PrintWriter(Ljava/lang/String;Ljava/lang/String;)V":
      return openWriterFor(pathOf(args[0], vm), false, vm);
    case "java/io/PrintWriter(Ljava/io/OutputStream;)V":
    case "java/io/PrintWriter(Ljava/io/OutputStream;Z)V":
      return args[0] instanceof JOutStream ? new JWriter(args[0]) : NOT_VFS;
    case "java/io/StringReader(Ljava/lang/String;)V":
      return new JReader(s(0));
    case "java/io/StringWriter()V":
    case "java/io/StringWriter(I)V":
      return new JWriter(null);
    case "java/io/ByteArrayOutputStream()V":
    case "java/io/ByteArrayOutputStream(I)V":
      return new JOutStream(null);
    case "java/io/ByteArrayInputStream([B)V": {
      const a = args[0] as JArray;
      return new JInStream(Uint8Array.from(a.data as Int8Array, (b) => b & 0xff));
    }
  }
  return NOT_VFS;
}

// ---------------------------------------------------------------------------------------------
// Instance methods

export function vfsInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const key = name + desc;
  if (self instanceof JFileSystem) {
    switch (name) {
      case "getPath": {
        const more = args[1] instanceof JArray ? (args[1].data as unknown[]).map((x) => vm.str(x)) : [];
        return mkPath([vm.str(args[0]), ...more].join("/"));
      }
      case "getSeparator":
        return "/";
      case "newWatchService":
        // Nothing changes mod files behind their back here (Fzzy Config's ThreadingUtils watches its configs).
        return new JWatch("service");
      case "isOpen":
        return 1;
      case "isReadOnly":
        return 0;
      case "close":
        return undefined;
      case "toString":
        return "VirtualModStorage";
      case "hashCode":
        return 1;
      case "equals":
        return args[0] === self ? 1 : 0;
    }
    return NOT_VFS;
  }
  if (self instanceof JScanner) return scannerMethod(self, name, vm, args);
  if (self instanceof JFileTime) {
    switch (name) {
      case "toMillis":
        return BigInt(self.ms);
      case "to":
        return NOT_VFS;
      case "compareTo":
        return args[0] instanceof JFileTime ? Math.sign(self.ms - args[0].ms) : NOT_VFS;
      case "equals":
        return args[0] instanceof JFileTime && args[0].ms === self.ms ? 1 : 0;
      case "hashCode":
        return self.ms | 0;
      case "toString":
        return new Date(self.ms).toISOString().replace(".000Z", "Z");
    }
    return NOT_VFS;
  }
  if (self instanceof JPath) return pathMethod(self, name, desc, args, vm);
  if (self instanceof JFile) return fileMethod(self, key, args, vm);
  if (self instanceof JReader) return readerMethod(self, key, args, vm);
  if (self instanceof JWriter) return writerMethod(self, name, desc, args, vm);
  if (self instanceof JInStream) return inMethod(self, key, args, vm);
  if (self instanceof JOutStream) return outMethod(self, key, args, vm);
  if (self instanceof JOpenOption) {
    if (key === "name()Ljava/lang/String;" || key === "toString()Ljava/lang/String;") return self.name;
    if (key === "equals(Ljava/lang/Object;)Z") return args[0] instanceof JOpenOption && args[0].cls === self.cls && args[0].name === self.name ? 1 : 0;
    if (key === "hashCode()I") return self.name.length;
  }
  return NOT_VFS;
}

const vfsIsDir = (p: string, vm: VM): boolean => {
  try {
    return vfs(vm).isDir(p);
  } catch {
    return false;
  }
};

function pathMethod(self: JPath, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const other = (v: unknown) => (v instanceof JPath ? v.p : normPath(vm.str(v)));
  switch (name + desc) {
    case "resolve(Ljava/lang/String;)Ljava/nio/file/Path;":
      return new JPath(join(self, vm.str(args[0])), self.rel);
    case "resolve(Ljava/nio/file/Path;)Ljava/nio/file/Path;": {
      const o = args[0] as JPath;
      return o.rel ? new JPath(join(self, o.p.slice(1)), self.rel) : o;
    }
    case "toUri()Ljava/net/URI;":
      return new JUri(`file://${self.p}${vfsIsDir(self.p, vm) ? "/" : ""}`);
    case "resolveSibling(Ljava/lang/String;)Ljava/nio/file/Path;":
      return new JPath(normPath(`${parent(self.p) ?? "/"}/${vm.str(args[0])}`), self.rel);
    case "getParent()Ljava/nio/file/Path;": {
      const par = parent(self.p);
      return par === null || (self.rel && par === "/") ? null : new JPath(par, self.rel);
    }
    case "getFileName()Ljava/nio/file/Path;":
      return self.p === "/" ? null : new JPath(`/${baseName(self.p)}`, true);
    case "getRoot()Ljava/nio/file/Path;":
      return self.rel ? null : new JPath("/");
    case "toAbsolutePath()Ljava/nio/file/Path;":
    case "normalize()Ljava/nio/file/Path;":
      return name === "normalize" ? self : new JPath(self.p);
    case "toFile()Ljava/io/File;":
      return new JFile(self.p, self.rel);
    case "getFileSystem()Ljava/nio/file/FileSystem;":
      return new JWatch("fs");
    case "register(Ljava/nio/file/WatchService;[Ljava/nio/file/WatchEvent$Kind;)Ljava/nio/file/WatchKey;":
      return new JWatch("key");
    case "toString()Ljava/lang/String;":
      return self.toString();
    case "isAbsolute()Z":
      return self.rel ? 0 : 1;
    case "getNameCount()I":
      return self.p === "/" ? 0 : self.p.split("/").length - 1;
    case "startsWith(Ljava/lang/String;)Z":
    case "startsWith(Ljava/nio/file/Path;)Z": {
      const o = other(args[0]);
      return self.p === o || self.p.startsWith(o === "/" ? "/" : `${o}/`) ? 1 : 0;
    }
    case "endsWith(Ljava/lang/String;)Z":
    case "endsWith(Ljava/nio/file/Path;)Z": {
      const o = args[0] instanceof JPath ? args[0].toString() : vm.str(args[0]);
      return self.toString() === o || self.p.endsWith(`/${o.replace(/^\/+/, "")}`) ? 1 : 0;
    }
    case "relativize(Ljava/nio/file/Path;)Ljava/nio/file/Path;": {
      const o = args[0] as JPath;
      if (!o.p.startsWith(self.p === "/" ? "/" : `${self.p}/`) && o.p !== self.p) return NOT_VFS;
      return new JPath(normPath(o.p.slice(self.p.length)), true);
    }
    case "equals(Ljava/lang/Object;)Z":
      return args[0] instanceof JPath && args[0].p === self.p && args[0].rel === self.rel ? 1 : 0;
    case "hashCode()I": {
      let h = 0;
      for (const c of self.p) h = (Math.imul(h, 31) + c.charCodeAt(0)) | 0;
      return h;
    }
    case "compareTo(Ljava/nio/file/Path;)I":
    case "compareTo(Ljava/lang/Object;)I": {
      const o = (args[0] as JPath).p;
      return self.p < o ? -1 : self.p > o ? 1 : 0;
    }
  }
  return NOT_VFS;
}

function fileMethod(self: JFile, key: string, args: unknown[], vm: VM): unknown {
  const v = vfs(vm);
  switch (key) {
    case "exists()Z":
      return v.files.has(self.p) || v.isDir(self.p) ? 1 : 0;
    case "isFile()Z":
      return v.files.has(self.p) ? 1 : 0;
    case "isDirectory()Z":
      return v.isDir(self.p) ? 1 : 0;
    case "canRead()Z":
    case "canWrite()Z":
    case "canExecute()Z":
      return v.files.has(self.p) || v.isDir(self.p) ? 1 : 0;
    // Permissions: everything in mod storage is the mod's to read and write.
    case "setWritable(Z)Z":
    case "setWritable(ZZ)Z":
    case "setReadable(Z)Z":
    case "setReadable(ZZ)Z":
    case "setExecutable(Z)Z":
    case "setExecutable(ZZ)Z":
    case "setReadOnly()Z":
      return v.files.has(self.p) || v.isDir(self.p) ? 1 : 0;
    case "mkdirs()Z":
      return mkdirs(self.p, vm) ? 1 : 0;
    case "mkdir()Z": {
      const par = parent(self.p);
      if (v.files.has(self.p) || v.isDir(self.p) || (par && !v.isDir(par))) return 0;
      v.dirs.add(self.p);
      return 1;
    }
    case "createNewFile()Z": {
      if (v.files.has(self.p) || v.isDir(self.p)) return 0;
      writeFile(self.p, new Uint8Array(), vm);
      return 1;
    }
    case "delete()Z":
      return v.delete(self.p) ? 1 : 0;
    case "length()J":
      return BigInt(v.files.get(self.p)?.length ?? 0);
    case "getName()Ljava/lang/String;":
      return baseName(self.p);
    case "getPath()Ljava/lang/String;":
    case "toString()Ljava/lang/String;":
      return self.toString();
    case "getAbsolutePath()Ljava/lang/String;":
    case "getCanonicalPath()Ljava/lang/String;":
      return self.p;
    case "getAbsoluteFile()Ljava/io/File;":
    case "getCanonicalFile()Ljava/io/File;":
      return new JFile(self.p);
    case "getParent()Ljava/lang/String;": {
      const par = parent(self.p);
      return par === null || (self.rel && par === "/") ? null : self.rel ? par.slice(1) : par;
    }
    case "getParentFile()Ljava/io/File;": {
      const par = parent(self.p);
      return par === null || (self.rel && par === "/") ? null : new JFile(par, self.rel);
    }
    case "toPath()Ljava/nio/file/Path;":
      return new JPath(self.p, self.rel);
    case "list()[Ljava/lang/String;":
      return v.isDir(self.p) ? new JArray("[Ljava/lang/String;", v.list(self.p).map(baseName)) : null;
    case "listFiles()[Ljava/io/File;":
      return v.isDir(self.p) ? new JArray("[Ljava/io/File;", v.list(self.p).map((p) => new JFile(p, self.rel))) : null;
    case "listFiles(Ljava/io/FilenameFilter;)[Ljava/io/File;":
    case "listFiles(Ljava/io/FileFilter;)[Ljava/io/File;":
    case "list(Ljava/io/FilenameFilter;)[Ljava/lang/String;": {
      if (!v.isDir(self.p)) return null;
      const byName = !key.includes("FileFilter;)");
      const keep = v.list(self.p).filter((p) =>
        args[0] === null ? true : byName ? vm.callLambda(args[0], [self, baseName(p)]) === 1 : vm.callLambda(args[0], [new JFile(p, self.rel)]) === 1,
      );
      return key.startsWith("list(") ? new JArray("[Ljava/lang/String;", keep.map(baseName)) : new JArray("[Ljava/io/File;", keep.map((p) => new JFile(p, self.rel)));
    }
    case "renameTo(Ljava/io/File;)Z": {
      // Files only (a directory rename would move a subtree): the bytes move, the old name goes.
      const to = args[0] as JFile;
      if (!(to instanceof JFile) || !v.files.has(self.p) || v.files.has(to.p) || v.isDir(to.p)) return 0;
      if (v.write(to.p, v.files.get(self.p)!) !== null) return 0;
      v.delete(self.p);
      return 1;
    }
    case "lastModified()J":
      return BigInt(v.mtimes.get(self.p) ?? (v.files.has(self.p) || v.isDir(self.p) ? 1 : 0));
    case "setLastModified(J)Z":
      if (!v.files.has(self.p)) return 0;
      v.mtimes.set(self.p, Number(args[0] as bigint));
      return 1;
    case "equals(Ljava/lang/Object;)Z":
      return args[0] instanceof JFile && args[0].p === self.p ? 1 : 0;
    case "hashCode()I":
      return self.p.length ^ 1234321;
  }
  return NOT_VFS;
}

function readerMethod(r: JReader, key: string, args: unknown[], vm: VM): unknown {
  switch (key) {
    case "read()I":
      return r.pos < r.text.length ? r.text.charCodeAt(r.pos++) : -1;
    case "read([C)I":
    case "read([CII)I": {
      const a = args[0] as JArray;
      const off = key === "read([C)I" ? 0 : (args[1] as number);
      const len = key === "read([C)I" ? a.length : (args[2] as number);
      if (len === 0) return 0;
      if (r.pos >= r.text.length) return -1;
      const n = Math.min(len, r.text.length - r.pos);
      const d = a.data as Uint16Array;
      for (let i = 0; i < n; i++) d[off + i] = r.text.charCodeAt(r.pos + i);
      r.pos += n;
      return n;
    }
    case "readLine()Ljava/lang/String;": {
      if (r.pos >= r.text.length) return null;
      const m = /\r\n|\n|\r/g;
      m.lastIndex = r.pos;
      const hit = m.exec(r.text);
      const end = hit ? hit.index : r.text.length;
      const line = r.text.slice(r.pos, end);
      r.pos = hit ? hit.index + hit[0].length : r.text.length;
      return line;
    }
    case "ready()Z":
      return r.pos < r.text.length ? 1 : 0;
    // BufferedReader.lines() (Xaero's config loading, run 47869559074): the rest, line by line.
    case "lines()Ljava/util/stream/Stream;": {
      const rest = r.text.slice(r.pos);
      r.pos = r.text.length;
      const ls = rest.split(/\r\n|\n|\r/);
      if (ls.length && ls[ls.length - 1] === "") ls.pop();
      return new JStream(ls);
    }
    case "skip(J)J": {
      const n = Math.min(Number(args[0] as bigint), r.text.length - r.pos);
      r.pos += n;
      return BigInt(n);
    }
    case "close()V":
      return undefined;
  }
  return NOT_VFS;
}

function writerMethod(w: JWriter, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const key = name + desc;
  const self = () => (desc.endsWith(")V") ? undefined : w);
  switch (key) {
    case "write(I)V":
      w.buf += String.fromCharCode((args[0] as number) & 0xffff);
      return undefined;
    case "write(Ljava/lang/String;)V":
      w.buf += vm.str(args[0]);
      return undefined;
    case "write(Ljava/lang/String;II)V":
      w.buf += vm.str(args[0]).substr(args[1] as number, args[2] as number);
      return undefined;
    case "write([C)V":
    case "write([CII)V": {
      const a = args[0] as JArray;
      const d = a.data as Uint16Array;
      const off = key === "write([C)V" ? 0 : (args[1] as number);
      const len = key === "write([C)V" ? a.length : (args[2] as number);
      w.buf += String.fromCharCode(...d.subarray(off, off + len));
      return undefined;
    }
    case "newLine()V":
      w.buf += "\n";
      return undefined;
    case "flush()V":
      flushWriter(w, vm);
      return undefined;
    case "close()V":
      flushWriter(w, vm);
      return undefined;
    case "toString()Ljava/lang/String;":
      return w.sink ? `java.io.Writer@${w.buf.length}` : w.buf;
    case "getBuffer()Ljava/lang/StringBuffer;":
      return NOT_VFS;
    case "checkError()Z":
      return 0;
  }
  if (name === "append") {
    w.buf += args[0] === null ? "null" : typeof args[0] === "number" && desc.startsWith("(C)") ? String.fromCharCode(args[0]) : vm.str(args[0]);
    return w;
  }
  // PrintWriter.printf / format (with or without a Locale): String.format's formatter.
  if ((name === "printf" || name === "format") && desc.endsWith("[Ljava/lang/Object;)Ljava/io/PrintWriter;")) {
    const [f, arr] = desc.startsWith("(Ljava/util/Locale;") ? [args[1], args[2]] : [args[0], args[1]];
    w.buf += javaFormat(vm.str(f), arr === null ? [] : listItems(arr, vm), vm);
    if (w.autoFlush) flushWriter(w, vm);
    return w;
  }
  if (name === "print" || name === "println") {
    const d = desc.slice(1, desc.indexOf(")"));
    const text = d === "" ? "" : d === "C" ? String.fromCharCode(args[0] as number) : d === "Z" ? (args[0] ? "true" : "false") : d.length === 1 ? String(args[0]) : vm.str(args[0]);
    w.buf += text + (name === "println" ? "\n" : "");
    if (w.autoFlush) flushWriter(w, vm);
    return self();
  }
  return NOT_VFS;
}

function inMethod(s: JInStream, key: string, args: unknown[], vm: VM): unknown {
  switch (key) {
    case "read()I":
      return s.pos < s.data.length ? s.data[s.pos++] : -1;
    case "read([B)I":
    case "read([BII)I": {
      const a = args[0] as JArray;
      const off = key === "read([B)I" ? 0 : (args[1] as number);
      const len = key === "read([B)I" ? a.length : (args[2] as number);
      if (len === 0) return 0;
      if (s.pos >= s.data.length) return -1;
      const n = Math.min(len, s.data.length - s.pos);
      const d = a.data as Int8Array;
      for (let i = 0; i < n; i++) d[off + i] = (s.data[s.pos + i] << 24) >> 24;
      s.pos += n;
      return n;
    }
    case "readAllBytes()[B": {
      const rest = s.data.subarray(s.pos);
      s.pos = s.data.length;
      vm.alloc(rest.length);
      return new JArray("[B", Int8Array.from(rest, (b) => (b << 24) >> 24));
    }
    case "available()I":
      return s.data.length - s.pos;
    case "close()V":
      return undefined;
  }
  return NOT_VFS;
}

function outMethod(o: JOutStream, key: string, args: unknown[], vm: VM): unknown {
  switch (key) {
    case "write(I)V":
      o.chunks.push((args[0] as number) & 0xff);
      return undefined;
    case "write([B)V":
    case "write([BII)V": {
      const a = args[0] as JArray;
      const d = a.data as Int8Array;
      const off = key === "write([B)V" ? 0 : (args[1] as number);
      const len = key === "write([B)V" ? a.length : (args[2] as number);
      if (o.chunks.length + len > VFS_LIMITS.fileBytes) vm.throwJava("java/io/IOException", "file too large for mod storage");
      for (let i = 0; i < len; i++) o.chunks.push(d[off + i] & 0xff);
      return undefined;
    }
    case "flush()V":
    case "close()V":
      flushOut(o, vm);
      return undefined;
    case "toByteArray()[B":
      return new JArray("[B", Int8Array.from(o.chunks, (b) => (b << 24) >> 24));
    case "size()I":
      return o.chunks.length;
    case "toString()Ljava/lang/String;":
    case "toString(Ljava/lang/String;)Ljava/lang/String;":
    case "toString(Ljava/nio/charset/Charset;)Ljava/lang/String;":
      return dec.decode(new Uint8Array(o.chunks));
    case "reset()V":
      o.chunks.length = 0;
      return undefined;
  }
  return NOT_VFS;
}


function scannerMethod(sc: JScanner, name: string, vm: VM, args: unknown[] = []): unknown {
  const t = sc.text;
  const token = (peek: boolean): string | null => {
    if (sc.delim === "whole") {
      if (sc.pos >= t.length) return null;
      const rest = t.slice(sc.pos);
      if (!peek) sc.pos = t.length;
      return rest;
    }
    if (sc.delim) {
      const d = new RegExp(sc.delim.source, "gy");
      d.lastIndex = sc.pos;
      let i = sc.pos;
      // skip one delimiter match where the scanner stands (as Scanner does: "a,,b" has an empty token)
      {
        d.lastIndex = i;
        const m = d.exec(t);
        if (m && m[0].length) i = d.lastIndex;
      }
      if (i >= t.length) return null;
      const g = new RegExp(sc.delim.source, "g");
      g.lastIndex = i;
      let m = g.exec(t);
      while (m && !m[0].length) {
        g.lastIndex++;
        m = g.lastIndex <= t.length ? g.exec(t) : null;
      }
      const j = m ? m.index : t.length;
      if (!peek) sc.pos = j;
      return t.slice(i, j);
    }
    let i = sc.pos;
    while (i < t.length && /\s/.test(t[i])) i++;
    if (i >= t.length) return null;
    let j = i;
    while (j < t.length && !/\s/.test(t[j])) j++;
    if (!peek) sc.pos = j;
    return t.slice(i, j);
  };
  const need = (v: string | null) => (v === null ? vm.throwJava("java/util/NoSuchElementException", null) : v);
  switch (name) {
    case "useDelimiter": {
      const a0 = args[0];
      const src = typeof a0 === "string" ? a0 : (a0 as { src?: string })?.src ?? vm.str(a0);
      sc.delim = src === "\\A" || src === "\\z" || src === "\\Z" ? "whole" : new RegExp(src);
      return sc;
    }
    case "delimiter":
      return null;
    case "hasNextLine":
      return sc.pos < t.length ? 1 : 0;
    case "nextLine": {
      if (sc.pos >= t.length) vm.throwJava("java/util/NoSuchElementException", "No line found");
      const nl = t.indexOf("\n", sc.pos);
      const line = nl < 0 ? t.slice(sc.pos) : t.slice(sc.pos, nl);
      sc.pos = nl < 0 ? t.length : nl + 1;
      return line.endsWith("\r") ? line.slice(0, -1) : line;
    }
    case "hasNext":
      return token(true) === null ? 0 : 1;
    case "next":
      return need(token(false));
    case "hasNextInt": {
      const x = token(true);
      return x !== null && /^[+-]?\d+$/.test(x) && Math.abs(Number(x)) <= 2147483648 ? 1 : 0;
    }
    case "nextInt": {
      const x = token(true);
      if (x === null || !/^[+-]?\d+$/.test(x)) vm.throwJava(x === null ? "java/util/NoSuchElementException" : "java/util/InputMismatchException", x);
      token(false);
      return Number(x) | 0;
    }
    case "hasNextDouble": {
      const x = token(true);
      return x !== null && x.trim() !== "" && !Number.isNaN(Number(x)) ? 1 : 0;
    }
    case "nextDouble": {
      const x = token(true);
      if (x === null || Number.isNaN(Number(x))) vm.throwJava(x === null ? "java/util/NoSuchElementException" : "java/util/InputMismatchException", x);
      token(false);
      return Number(x);
    }
    case "hasNextBoolean": {
      const x = token(true)?.toLowerCase();
      return x === "true" || x === "false" ? 1 : 0;
    }
    case "nextBoolean": {
      const x = need(token(false))!.toLowerCase();
      if (x !== "true" && x !== "false") vm.throwJava("java/util/InputMismatchException", x);
      return x === "true" ? 1 : 0;
    }
    case "close":
      return undefined;
  }
  return NOT_VFS;
}
