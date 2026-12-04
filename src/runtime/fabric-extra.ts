/**
 * More of Fabric Loader / Fabric API, chosen by the census of the top 200 client mods (parts that
 * blocked the most mods): fabric.mod.json custom values, TriState, SemanticVersion, mod origins and
 * the object share, packet senders (nothing is sent), and Fabric's enums as stand-in objects.
 */
import { JArray, JBox } from "./values.ts";
import { JEntry, JIterator, JMap, type VM } from "./classlib.ts";
import { JOptional } from "./values.ts";

export const NOT_EXTRA = Symbol("not fabric extra");

/** A Java enum constant of a Fabric class (TriState.TRUE, CustomValue.CvType.OBJECT...). */
export class JFabricEnum {
  constructor(
    readonly owner: string,
    readonly name: string,
    readonly ordinal: number,
  ) {}
}
const ENUMS: Record<string, string[]> = {
  "net/fabricmc/fabric/api/util/TriState": ["FALSE", "DEFAULT", "TRUE"],
  "net/fabricmc/loader/api/metadata/CustomValue$CvType": ["OBJECT", "ARRAY", "STRING", "NUMBER", "BOOLEAN", "NULL"],
  "net/fabricmc/loader/api/metadata/ModEnvironment": ["CLIENT", "SERVER", "UNIVERSAL"],
  "net/fabricmc/loader/api/metadata/ModOrigin$Kind": ["PATH", "NESTED", "UNKNOWN"],
  "net/fabricmc/api/EnvType": ["CLIENT", "SERVER"],
  "net/fabricmc/fabric/api/resource/ResourcePackActivationType": ["NORMAL", "DEFAULT_ENABLED", "ALWAYS_ENABLED"],
};
const enumCache = new Map<string, JFabricEnum>();
export function fabricEnum(owner: string, name: string): JFabricEnum {
  const k = `${owner}.${name}`;
  let e = enumCache.get(k);
  if (!e) enumCache.set(k, (e = new JFabricEnum(owner, name, ENUMS[owner]?.indexOf(name) ?? 0)));
  return e;
}
const TRI = "net/fabricmc/fabric/api/util/TriState";
const CV = "net/fabricmc/loader/api/metadata/CustomValue";

/** A value from fabric.mod.json's "custom" section (CustomValue / CvObject / CvArray). */
export class JCustomValue {
  constructor(readonly v: unknown) {}
}
export class JModOrigin {}
export class JObjectShare {
  readonly m = new Map<string, unknown>();
}
const SHARE = new JObjectShare();
export class JPacketSender {}
const SENDER = new JPacketSender();
export class JContact {
  constructor(readonly m: Record<string, string>) {}
}

export const isExtraObject = (v: unknown): boolean => v instanceof JFabricEnum || v instanceof JCustomValue || v instanceof JModOrigin || v instanceof JObjectShare || v instanceof JPacketSender || v instanceof JContact;

export function extraInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JFabricEnum) return cls === v.owner || cls === "java/lang/Enum" || cls === "java/lang/Comparable";
  if (v instanceof JCustomValue) {
    if (cls === CV) return true;
    if (cls === `${CV}$CvObject`) return isObj(v.v);
    if (cls === `${CV}$CvArray`) return Array.isArray(v.v);
    return cls === "java/lang/Iterable" && (isObj(v.v) || Array.isArray(v.v));
  }
  if (v instanceof JModOrigin) return cls === "net/fabricmc/loader/api/metadata/ModOrigin";
  if (v instanceof JObjectShare) return cls === "net/fabricmc/loader/api/ObjectShare";
  if (v instanceof JPacketSender) return cls === "net/fabricmc/fabric/api/networking/v1/PacketSender";
  if (v instanceof JContact) return cls === "net/fabricmc/loader/api/metadata/ContactInformation";
  return undefined;
}

const isObj = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const cvType = (x: unknown) => fabricEnum(`${CV}$CvType`, isObj(x) ? "OBJECT" : Array.isArray(x) ? "ARRAY" : typeof x === "string" ? "STRING" : typeof x === "number" ? "NUMBER" : typeof x === "boolean" ? "BOOLEAN" : "NULL");

export function extraGetStatic(owner: string, name: string): unknown {
  if (ENUMS[owner]?.includes(name)) return fabricEnum(owner, name);
  return NOT_EXTRA;
}

export function extraInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (ENUMS[owner]) {
    if (name === "values") return new JArray(`[L${owner};`, ENUMS[owner].map((n) => fabricEnum(owner, n)));
    if (name === "valueOf") {
      const n = vm.str(args[args.length - 1]);
      if (!ENUMS[owner].includes(n)) vm.throwJava("java/lang/IllegalArgumentException", `No enum constant ${owner.replace(/\//g, ".")}.${n}`);
      return fabricEnum(owner, n);
    }
  }
  if (owner === TRI && name === "of") {
    const b = args[0];
    if (desc.startsWith("(Z)")) return fabricEnum(TRI, b ? "TRUE" : "FALSE");
    if (b === null || b === undefined) return fabricEnum(TRI, "DEFAULT");
    return fabricEnum(TRI, (b as JBox).v ? "TRUE" : "FALSE");
  }
  return NOT_EXTRA;
}

export function extraInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM, services: { mods(): { id: string; custom?: Record<string, unknown> }[] } | null): unknown {
  void services;
  if (self instanceof JFabricEnum) {
    switch (name) {
      case "name":
      case "toString":
        return self.name;
      case "ordinal":
        return self.ordinal;
      case "equals":
        return args[0] === self ? 1 : 0;
      case "hashCode":
        return vm.identityHash(self);
      case "compareTo":
        return self.ordinal - (args[0] as JFabricEnum).ordinal;
      case "getDeclaringClass":
        return null;
    }
    if (self.owner === TRI) {
      const v = self.name === "TRUE" ? true : self.name === "FALSE" ? false : null;
      switch (name) {
        case "get":
          return v ? 1 : 0;
        case "getBoxed":
          return v === null ? null : new JBox("java/lang/Boolean", v ? 1 : 0);
        case "orElse":
          return v === null ? args[0] : v ? 1 : 0;
        case "orElseGet":
          return v === null ? vm.callLambda(args[0], []) : v ? 1 : 0;
        case "map":
          return new JOptional(v === null ? null : vm.callLambda(args[0], [v ? 1 : 0]));
      }
    }
    return NOT_EXTRA;
  }
  if (self instanceof JCustomValue) {
    const v = self.v;
    switch (name) {
      case "getType":
        return cvType(v);
      case "getAsObject":
        if (!isObj(v)) vm.throwJava("java/lang/ClassCastException", "not an object");
        return self;
      case "getAsArray":
        if (!Array.isArray(v)) vm.throwJava("java/lang/ClassCastException", "not an array");
        return self;
      case "getAsString":
        if (typeof v !== "string") vm.throwJava("java/lang/ClassCastException", "not a string");
        return v;
      case "getAsNumber":
        if (typeof v !== "number") vm.throwJava("java/lang/ClassCastException", "not a number");
        return Number.isInteger(v) && Math.abs(v) < 2 ** 31 ? new JBox("java/lang/Integer", v) : new JBox("java/lang/Double", v);
      case "getAsBoolean":
        if (typeof v !== "boolean") vm.throwJava("java/lang/ClassCastException", "not a boolean");
        return v ? 1 : 0;
      case "size":
        return Array.isArray(v) ? v.length : isObj(v) ? Object.keys(v).length : 0;
      case "get":
        if (Array.isArray(v)) {
          const i = args[0] as number;
          if (i < 0 || i >= v.length) vm.throwJava("java/lang/IndexOutOfBoundsException", String(i));
          return new JCustomValue(v[i]);
        }
        return isObj(v) && Object.hasOwn(v, vm.str(args[0])) ? new JCustomValue(v[vm.str(args[0])]) : null;
      case "containsKey":
        return isObj(v) && Object.hasOwn(v, vm.str(args[0])) ? 1 : 0;
      case "iterator":
        return new JIterator(Array.isArray(v) ? v.map((x) => new JCustomValue(x)) : isObj(v) ? Object.entries(v).map(([k, x]) => new JEntry(k, new JCustomValue(x))) : []);
      case "toString":
        return JSON.stringify(v);
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
    }
    return NOT_EXTRA;
  }
  if (self instanceof JModOrigin) {
    if (name === "getKind") return fabricEnum("net/fabricmc/loader/api/metadata/ModOrigin$Kind", "UNKNOWN");
    if (name === "getPaths") return vm.newList([]);
    if (name === "toString") return "live mod (in the page)";
    return NOT_EXTRA;
  }
  if (self instanceof JObjectShare) {
    const k = () => vm.str(args[0]);
    switch (name) {
      case "get":
        return self.m.get(k()) ?? null;
      case "put": {
        const old = self.m.get(k()) ?? null;
        self.m.set(k(), args[1]);
        return old;
      }
      case "putIfAbsent": {
        const old = self.m.get(k());
        if (old === undefined) self.m.set(k(), args[1]);
        return old ?? null;
      }
      case "remove": {
        const old = self.m.get(k()) ?? null;
        self.m.delete(k());
        return old;
      }
      case "whenAvailable": {
        const v = self.m.get(k());
        if (v !== undefined) vm.callLambda(args[1], [k(), v]);
        return undefined;
      }
    }
    return NOT_EXTRA;
  }
  if (self instanceof JPacketSender) {
    // Custom packets have no server to go to here: accepted, nothing is sent.
    if (name.startsWith("send") || name === "disconnect") return undefined;
    if (name === "createPacket") return null;
    return NOT_EXTRA;
  }
  if (self instanceof JContact) {
    if (name === "get") return new JOptional(self.m[vm.str(args[0])] ?? null);
    if (name === "asMap") {
      const m = new JMap(true);
      for (const [k, x] of Object.entries(self.m)) m.m.set("S" + k, [k, x]);
      return m;
    }
    return NOT_EXTRA;
  }
  void desc;
  return NOT_EXTRA;
}

export const objectShare = (): JObjectShare => SHARE;
export const packetSender = (): JPacketSender => SENDER;
