/**
 * Jar reader: zip + fabric.mod.json + *.mixins.json + jar-in-jar.
 * All jar content is untrusted data. Nothing here executes or evaluates anything from the jar.
 */
import { parseClass, type ClassFile } from "./classfile.ts";
import { FormatError } from "./errors.ts";
import { DEFAULT_ZIP_LIMITS, ZipArchive, type ZipLimits } from "./zip.ts";

export interface JarLimits extends ZipLimits {
  maxNestingDepth: number;
  maxClasses: number;
  maxClassBytes: number;
}

export const DEFAULT_JAR_LIMITS: JarLimits = {
  ...DEFAULT_ZIP_LIMITS,
  maxEntryBytes: 64 * 1024 * 1024, // nested jars can be large (census: Essential bundles a 54 MB jar)
  maxNestingDepth: 3,
  maxClasses: 10_000,
  maxClassBytes: 4 * 1024 * 1024,
};

export type Loader = "fabric" | "quilt" | "forge" | "neoforge" | "unknown";

export interface EntrypointRef {
  value: string; // "com.example.Mod" or "com.example.Mod::method"
  adapter: string; // "default" unless the mod asks for e.g. "kotlin"
}

export interface FabricModJson {
  schemaVersion: number;
  id: string;
  version: string;
  name?: string;
  description?: string;
  authors: string[];
  environment: "*" | "client" | "server";
  entrypoints: Record<string, EntrypointRef[]>;
  mixins: { config: string; environment: "*" | "client" | "server" }[];
  accessWidener?: string;
  depends: Record<string, string[]>;
  recommends: Record<string, string[]>;
  breaks: Record<string, string[]>;
  jars: string[];
  /** Other mod ids this mod counts as ("provides"): Fabric resolves dependencies on them to it. */
  provides?: string[];
  languageAdapters: Record<string, string>;
  /** The "custom" section (raw JSON values), for ModMetadata.getCustomValue. */
  custom?: Record<string, unknown>;
  /** "contact" (homepage, sources, issues...) and "license", as given. */
  contact?: Record<string, string>;
  license?: string[];
  icon?: string;
}

export interface MixinConfig {
  file: string;
  environment: "*" | "client" | "server";
  package: string;
  /** Class simple names relative to package, by side. */
  common: string[];
  client: string[];
  server: string[];
  refmap?: string;
  plugin?: string;
  required: boolean;
  minVersion?: string;
  compatibilityLevel?: string;
  defaultRequire?: number;
}

export interface Jar {
  fileName: string;
  depth: number;
  zip: ZipArchive;
  loader: Loader;
  mod: FabricModJson | null;
  mixinConfigs: MixinConfig[];
  nested: Jar[];
  /** Entry names ending in .class (excluding META-INF/versions/* multi-release overlays and module-info). */
  classEntries: string[];
  /** Non-class resources (for native-library and service-file checks). */
  resources: string[];
  /** Problems found while reading that are not fatal for the outer jar (e.g. a broken nested jar). */
  problems: { entry: string; code: string; message: string }[];
  loadClass(entry: string): Promise<ClassFile>;
  /** An entry's bytes (inflated, size-checked), e.g. a class to parse later. */
  readEntry(entry: string): Promise<Uint8Array>;
}

export async function openJar(
  bytes: Uint8Array,
  fileName = "mod.jar",
  limits: JarLimits = DEFAULT_JAR_LIMITS,
  depth = 0,
): Promise<Jar> {
  if (depth > limits.maxNestingDepth) throw new FormatError("TOO_DEEP", `jar nesting deeper than ${limits.maxNestingDepth}`);
  const zip = ZipArchive.open(bytes, limits);
  const names = zip.names();
  const problems: Jar["problems"] = [];

  const classEntries = names.filter(
    (n) => n.endsWith(".class") && !n.startsWith("META-INF/versions/") && !n.endsWith("module-info.class"),
  );
  if (classEntries.length > limits.maxClasses) {
    throw new FormatError("TOO_MANY_CLASSES", `${classEntries.length} classes (limit ${limits.maxClasses})`);
  }
  const resources = names.filter((n) => !n.endsWith(".class") && !n.endsWith("/"));

  let loader: Loader = "unknown";
  let mod: FabricModJson | null = null;
  if (zip.has("fabric.mod.json")) {
    loader = "fabric";
    mod = parseFabricModJson(await zip.readText("fabric.mod.json"));
  } else if (zip.has("quilt.mod.json")) loader = "quilt";
  else if (zip.has("META-INF/neoforge.mods.toml")) loader = "neoforge";
  else if (zip.has("META-INF/mods.toml")) loader = "forge";

  const mixinConfigs: MixinConfig[] = [];
  for (const ref of mod?.mixins ?? []) {
    if (!zip.has(ref.config)) {
      problems.push({ entry: ref.config, code: "MISSING_MIXIN_CONFIG", message: "listed in fabric.mod.json but not in jar" });
      continue;
    }
    try {
      mixinConfigs.push(parseMixinConfig(ref.config, ref.environment, await zip.readText(ref.config)));
    } catch (err) {
      problems.push({ entry: ref.config, code: errCode(err), message: (err as Error).message });
    }
  }

  const nested: Jar[] = [];
  for (const path of mod?.jars ?? []) {
    if (!zip.has(path)) {
      problems.push({ entry: path, code: "MISSING_NESTED_JAR", message: "listed in fabric.mod.json but not in jar" });
      continue;
    }
    try {
      nested.push(await openJar(await zip.read(path), path, limits, depth + 1));
    } catch (err) {
      if (errCode(err) === "TOO_DEEP" || errCode(err) === "ZIP_BOMB") throw err; // hostile: fail the whole jar
      problems.push({ entry: path, code: errCode(err), message: (err as Error).message });
    }
  }

  return {
    fileName,
    depth,
    zip,
    loader,
    mod,
    mixinConfigs,
    nested,
    classEntries,
    resources,
    problems,
    loadClass: async (entry) => parseClass(await zip.read(entry), { maxClassBytes: limits.maxClassBytes }),
    readEntry: async (entry) => {
      const b = await zip.read(entry);
      if (b.length > limits.maxClassBytes) throw new FormatError("TOO_LARGE", `${entry} is ${b.length} bytes (limit ${limits.maxClassBytes})`);
      return b;
    },
  };
}

function errCode(err: unknown): string {
  return err instanceof FormatError ? err.code : "ERROR";
}

// ---------------------------------------------------------------------------------------------
// fabric.mod.json

/**
 * Lenient JSON as found in real jars: strips a BOM and escapes raw control characters inside string
 * literals (several top mods ship fabric.mod.json with literal newlines in descriptions, which Fabric
 * Loader accepts; found by the census). Comments are still rejected.
 */
export function parseLenientJson(text: string, what: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;
  for (const ch of text.replace(/^﻿/, "")) {
    const c = ch.charCodeAt(0);
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      else if (c < 0x20) {
        out += ch === "\n" ? "\\n" : ch === "\r" ? "\\r" : ch === "\t" ? "\\t" : `\\u${c.toString(16).padStart(4, "0")}`;
        continue;
      }
    } else if (ch === '"') inString = true;
    out += ch;
  }
  try {
    return JSON.parse(out);
  } catch (err) {
    throw new FormatError("BAD_JSON", `${what}: ${(err as Error).message}`);
  }
}
const parseJson = parseLenientJson;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const env = (v: unknown): "*" | "client" | "server" => (v === "client" || v === "server" ? v : "*");

function versionMap(v: unknown): Record<string, string[]> {
  const out: Record<string, string[]> = {};
  if (!isObj(v)) return out;
  for (const [k, x] of Object.entries(v)) {
    if (typeof x === "string") out[k] = [x];
    else if (Array.isArray(x)) out[k] = x.filter((y): y is string => typeof y === "string");
  }
  return out;
}

export function parseFabricModJson(text: string): FabricModJson {
  const j = parseJson(text, "fabric.mod.json");
  if (!isObj(j)) throw new FormatError("BAD_MOD_JSON", "fabric.mod.json is not an object");
  const id = str(j.id);
  const version = str(j.version);
  if (!id || !version) throw new FormatError("BAD_MOD_JSON", "missing id or version");

  const entrypoints: Record<string, EntrypointRef[]> = {};
  if (isObj(j.entrypoints)) {
    for (const [key, list] of Object.entries(j.entrypoints)) {
      if (!Array.isArray(list)) continue;
      entrypoints[key] = list.flatMap((e): EntrypointRef[] => {
        if (typeof e === "string") return [{ value: e, adapter: "default" }];
        if (isObj(e) && typeof e.value === "string") return [{ value: e.value, adapter: str(e.adapter) ?? "default" }];
        return [];
      });
    }
  }

  const mixins = (Array.isArray(j.mixins) ? j.mixins : []).flatMap((m) => {
    if (typeof m === "string") return [{ config: m, environment: "*" as const }];
    if (isObj(m) && typeof m.config === "string") return [{ config: m.config, environment: env(m.environment) }];
    return [];
  });

  const jars = (Array.isArray(j.jars) ? j.jars : []).flatMap((x) => (isObj(x) && typeof x.file === "string" ? [x.file] : []));

  const languageAdapters: Record<string, string> = {};
  if (isObj(j.languageAdapters)) {
    for (const [k, v] of Object.entries(j.languageAdapters)) if (typeof v === "string") languageAdapters[k] = v;
  }

  return {
    schemaVersion: typeof j.schemaVersion === "number" ? j.schemaVersion : 0,
    id,
    version,
    name: str(j.name),
    description: str(j.description),
    authors: Array.isArray(j.authors) ? j.authors.map((a: unknown) => (typeof a === "string" ? a : typeof (a as { name?: unknown })?.name === "string" ? (a as { name: string }).name : "")).filter(Boolean) : [],
    environment: env(j.environment),
    entrypoints,
    mixins,
    accessWidener: str(j.accessWidener),
    depends: versionMap(j.depends),
    recommends: versionMap(j.recommends),
    breaks: versionMap(j.breaks),
    jars,
    ...(Array.isArray(j.provides) ? { provides: (j.provides as unknown[]).filter((x): x is string => typeof x === "string" && x.length > 0).slice(0, 32) } : {}),
    languageAdapters,
    ...(j.custom && typeof j.custom === "object" && !Array.isArray(j.custom) ? { custom: j.custom as Record<string, unknown> } : {}),
    ...(j.contact && typeof j.contact === "object" ? { contact: Object.fromEntries(Object.entries(j.contact as Record<string, unknown>).filter(([, v]) => typeof v === "string")) as Record<string, string> } : {}),
    ...(typeof j.license === "string" ? { license: [j.license] } : Array.isArray(j.license) ? { license: (j.license as unknown[]).filter((x): x is string => typeof x === "string") } : {}),
    ...(typeof j.icon === "string" ? { icon: j.icon } : {}),
  };
}

// ---------------------------------------------------------------------------------------------
// *.mixins.json

export function parseMixinConfig(file: string, environment: "*" | "client" | "server", text: string): MixinConfig {
  const j = parseJson(text, file);
  if (!isObj(j)) throw new FormatError("BAD_MIXIN_CONFIG", `${file} is not an object`);
  const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);
  const injectors = isObj(j.injectors) ? j.injectors : {};
  return {
    file,
    environment,
    package: str(j.package) ?? "",
    common: list(j.mixins),
    client: list(j.client),
    server: list(j.server),
    refmap: str(j.refmap),
    plugin: str(j.plugin),
    required: j.required === true,
    minVersion: str(j.minVersion),
    compatibilityLevel: str(j.compatibilityLevel),
    defaultRequire: typeof injectors.defaultRequire === "number" ? injectors.defaultRequire : undefined,
  };
}

/** Jar entry path for a mixin class listed in a config, e.g. "com/x/mixin/GuiMixin.class". */
export function mixinClassEntry(cfg: MixinConfig, simple: string): string {
  const fqn = cfg.package ? `${cfg.package}.${simple}` : simple;
  return fqn.replace(/\./g, "/") + ".class";
}

/** Mixin classes that load on the client: common + client lists, if the config itself is not server-only. */
export function clientMixins(cfg: MixinConfig): string[] {
  return cfg.environment === "server" ? [] : [...cfg.common, ...cfg.client];
}
