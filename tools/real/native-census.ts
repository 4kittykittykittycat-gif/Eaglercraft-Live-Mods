// (census v1)
// Where mods touch native code, Vulkan or runtime class definition, and whether it is guarded.
//   npx tsx tools/real/native-census.ts <jars dir> <out dir>
// For every jar (nested jars too) and every method: each instruction that reaches JNA / JNR / FFM,
// System.load(Library), org.lwjgl.vulkan, ClassLoader/Lookup.defineClass, plus native method declarations.
// For each hit: is it inside a try block whose handler would catch the failure a browser JVM would raise
// (UnsatisfiedLinkError / NoClassDefFoundError / LinkageError / Error / Throwable)? Is the class a mixin,
// an entrypoint? Which library names does the method mention? Output: census.json and census.txt.
// The jars are untrusted data: parsed only, never run.
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { openJar, type Jar } from "../../src/jar.ts";
import { parseClass, type ClassFile } from "../../src/classfile.ts";
import { instructions } from "../../src/hookgen/code.ts";

type Cat = "jna" | "ffm" | "load" | "vulkan" | "define" | "native-method" | "lwjgl-gl" | "unsafe";
interface Hit {
  cls: string;
  method: string;
  cat: Cat;
  what: string;
  guard: string | null; // the catch type that covers it, or null
  mixin: boolean;
  entry: boolean;
}

const catOfClass = (c: string): Cat | null =>
  c.startsWith("com/sun/jna/") || c.startsWith("jnr/") ? "jna" : c.startsWith("java/lang/foreign/") ? "ffm" : c.startsWith("org/lwjgl/vulkan/") ? "vulkan" : c.startsWith("org/lwjgl/opengl/") ? "lwjgl-gl" : c === "sun/misc/Unsafe" || c === "jdk/internal/misc/Unsafe" ? "unsafe" : null;
const catOfMember = (o: string, n: string): Cat | null =>
  (o === "java/lang/System" || o === "java/lang/Runtime") && (n === "load" || n === "loadLibrary")
    ? "load"
    : (n === "defineClass" || n === "defineHiddenClass" || n === "defineHiddenClassWithClassData") && (o.startsWith("java/lang/") || o.endsWith("ClassLoader"))
      ? "define"
      : catOfClass(o);
const CATCHES = new Set(["java/lang/Throwable", "java/lang/Error", "java/lang/LinkageError", "java/lang/UnsatisfiedLinkError", "java/lang/NoClassDefFoundError", "java/lang/ExceptionInInitializerError"]);

async function census(jar: Jar, mixins: Set<string>, entries: Set<string>, hits: Hit[], libs: Set<string>, resources: string[]): Promise<void> {
  for (const r of jar.resources) if (/\.(so|dll|dylib|jnilib)$/i.test(r)) resources.push(`${jar.fileName}!${r}`);
  for (const e of jar.classEntries) {
    let cf: ClassFile;
    try {
      cf = parseClass(await jar.readEntry(e));
    } catch {
      continue;
    }
    const mixin = mixins.has(cf.name);
    const entry = entries.has(cf.name);
    for (const m of cf.methods) {
      if (m.access & 0x0100) hits.push({ cls: cf.name, method: m.name + m.desc, cat: "native-method", what: "native", guard: null, mixin, entry });
      const code = m.code;
      if (!code) continue;
      const b = code.bytes;
      const strs: string[] = [];
      for (const pc of instructions(b)) {
        const op = b[pc];
        let cat: Cat | null = null;
        let what = "";
        if (op >= 0xb2 && op <= 0xb9) {
          const idx = (b[pc + 1] << 8) | b[pc + 2];
          try {
            const r = cf.cp.memberRef(idx);
            cat = catOfMember(r.owner, r.name);
            what = `${r.owner}.${r.name}`;
          } catch {}
        } else if (op === 0xbb || op === 0xbd || op === 0xc0 || op === 0xc1 || op === 0x13) {
          const idx = (b[pc + 1] << 8) | b[pc + 2];
          try {
            const c = cf.cp.className(idx);
            cat = catOfClass(c);
            what = c;
          } catch {}
        }
        if (op === 0x12 || op === 0x13) {
          const idx = op === 0x12 ? b[pc + 1] : (b[pc + 1] << 8) | b[pc + 2];
          try {
            const en = cf.cp.entry(idx);
            if (en.tag === 8) {
              const v = cf.cp.utf8(en.string);
              if (v.length < 60) strs.push(v);
            }
          } catch {}
        }
        if (!cat) continue;
        const h = code.handlers.find((x) => x.start <= pc && pc < x.end && (x.catchType === null ? false : CATCHES.has(x.catchType)));
        hits.push({ cls: cf.name, method: m.name + m.desc, cat, what, guard: h?.catchType ?? null, mixin, entry });
        if (cat === "load" || cat === "jna") for (const s of strs) if (/^[a-z0-9_.-]{2,40}$/i.test(s)) libs.add(s);
      }
    }
  }
  for (const n of jar.nested) await census(n, mixins, entries, hits, libs, resources);
}

const [dir, out] = process.argv.slice(2);
mkdirSync(out, { recursive: true });
const all: Record<string, unknown> = {};
const lines: string[] = [];
for (const f of readdirSync(dir).filter((x) => x.endsWith(".jar")).sort()) {
  let jar: Jar;
  try {
    jar = await openJar(new Uint8Array(readFileSync(join(dir, f))), f);
  } catch (e) {
    lines.push(`${f}: unreadable (${(e as Error).message})`);
    continue;
  }
  const mixins = new Set<string>();
  const entries = new Set<string>();
  const walk = (j: Jar) => {
    for (const c of j.mixinConfigs) for (const m of [...c.common, ...c.client, ...c.server]) mixins.add(`${c.package.replace(/\./g, "/")}/${m.replace(/\./g, "/")}`);
    for (const list of Object.values(j.mod?.entrypoints ?? {})) for (const ep of list as { value: string }[]) entries.add(ep.value.split("::")[0].replace(/\./g, "/"));
    j.nested.forEach(walk);
  };
  walk(jar);
  const hits: Hit[] = [];
  const libs = new Set<string>();
  const resources: string[] = [];
  await census(jar, mixins, entries, hits, libs, resources);
  if (!hits.length) continue;
  const byCat: Record<string, { hits: number; guarded: number; methods: number; classes: number }> = {};
  for (const c of new Set(hits.map((h) => h.cat))) {
    const hs = hits.filter((h) => h.cat === c);
    byCat[c] = { hits: hs.length, guarded: hs.filter((h) => h.guard).length, methods: new Set(hs.map((h) => `${h.cls}.${h.method}`)).size, classes: new Set(hs.map((h) => h.cls)).size };
  }
  const classes = [...new Set(hits.map((h) => h.cls))];
  all[f] = { id: jar.mod?.id, byCat, libs: [...libs], resources, classes: classes.length, hits: hits.slice(0, 400) };
  lines.push(`== ${f} (${jar.mod?.id ?? "?"}): ${Object.entries(byCat).map(([c, v]) => `${c} ${v.hits} hits in ${v.methods} methods/${v.classes} classes, ${v.guarded} guarded`).join("; ")}`);
  if (libs.size) lines.push(`   library names: ${[...libs].slice(0, 20).join(", ")}`);
  if (resources.length) lines.push(`   native files: ${resources.slice(0, 8).join(", ")}${resources.length > 8 ? ` (+${resources.length - 8})` : ""}`);
  for (const c of classes.slice(0, 25)) {
    const hs = hits.filter((h) => h.cls === c);
    const flags = [hs[0].mixin ? "mixin" : "", hs[0].entry ? "entrypoint" : ""].filter(Boolean).join(",");
    lines.push(`   ${c}${flags ? ` [${flags}]` : ""}: ${[...new Set(hs.map((h) => `${h.method.slice(0, h.method.indexOf("("))}:${h.cat}${h.guard ? `(caught ${h.guard.split("/").pop()})` : ""} ${h.what.split("/").pop()}`))].slice(0, 6).join(" | ")}`);
  }
  if (classes.length > 25) lines.push(`   ... ${classes.length - 25} more classes`);
}
writeFileSync(join(out, "census.json"), JSON.stringify(all, null, 1));
writeFileSync(join(out, "census.txt"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
