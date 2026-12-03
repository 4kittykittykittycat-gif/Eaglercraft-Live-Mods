/**
 * Value model for the v0 bytecode interpreter.
 *
 *   int/short/byte/char/boolean -> number (int32; boolean is 0/1)
 *   float                       -> number (always Math.fround'ed)
 *   double                      -> number
 *   long                        -> bigint (always BigInt.asIntN(64))
 *   java.lang.String            -> JS string
 *   references                  -> null | JObject | JArray | JBox | HostRef | JLambda | JClassRef | builtin objects
 *
 * long/double take two slots on the operand stack and in locals, exactly like the JVM: the value
 * followed by TOP. That makes dup2/pop2/dup2_x1 etc. correct without type tracking.
 */
import type { ClassFile, Member } from "../classfile.ts";

export const TOP: unique symbol = Symbol("TOP");

export interface RClass {
  name: string;
  superName: string | null;
  interfaces: string[];
  /** null for built-in classes (java.lang.Throwable, java.lang.Enum, ...). */
  cf: ClassFile | null;
  isInterface: boolean;
  methods: Map<string, Member>; // "name(desc)"
  fieldDescs: Map<string, string>; // declared field name -> descriptor
  statics: Map<string, unknown>;
  init: 0 | 1 | 2; // not started, running, done
  cpCache: Map<number, unknown>;
  /** The interpreter that defined the class (a mod's VM). */
  vm?: unknown;
}

/** Instance of a class defined in a mod jar (or of a built-in class such as RuntimeException). */
export class JObject {
  readonly fields = new Map<string, unknown>();
  /** The game object (a peer subclass instance) behind a mod object whose class extends or implements game types. */
  host: HostRef | null = null;
  constructor(readonly cls: RClass) {}
}

/** "The peer has no such member" (runtime/peers.ts). */
export const PEER_NONE: unique symbol = Symbol("no peer member");

export type ArrayData = unknown[] | Int8Array | Int16Array | Uint16Array | Int32Array | Float32Array | Float64Array | BigInt64Array;

export class JArray {
  /** type is the array descriptor, e.g. "[I", "[[Ljava/lang/String;". */
  constructor(
    readonly type: string,
    readonly data: ArrayData,
  ) {}
  get length(): number {
    return this.data.length;
  }
}

/** Boxed primitive (java.lang.Integer etc.). */
export class JBox {
  constructor(
    readonly cls: string,
    readonly v: number | bigint,
  ) {}
}

/**
 * Reference to an object that lives in the game. `key` identifies the object for side tables
 * (fields that mixins add); `handle` is whatever the bridge needs to reach it.
 */
export class HostRef {
  constructor(
    readonly cls: string,
    readonly key: string | number,
    readonly handle: unknown,
  ) {}
}

export interface MethodHandleRef {
  kind: number;
  owner: string;
  name: string;
  desc: string;
  itf: boolean;
}

/** Result of LambdaMetafactory: an object implementing one functional interface method. */
export class JLambda {
  constructor(
    readonly iface: string,
    readonly sam: string,
    readonly samDesc: string,
    readonly impl: MethodHandleRef,
    readonly captured: unknown[],
  ) {}
  /** The interpreter that made it (where the game calls it back). */
  vm?: unknown;
}

/** java.lang.Class constant (ldc Foo.class). Only identity and enum lookup are supported. */
const CLASS_REFS = new Map<string, JClassRef>();
/** java.lang.Class: one object per class name, as on the JVM (mods compare classes with ==). */
export class JClassRef {
  constructor(readonly name: string) {
    const known = CLASS_REFS.get(name);
    if (known) return known;
    CLASS_REFS.set(name, this);
  }
}

/** `new X` for a built-in or game class: the real object is created by <init>. */
export class PendingNew {
  constructor(readonly cls: string) {}
}

/** A Java exception travelling through interpreted code. Mod code can catch these. */
export class JavaThrow extends Error {
  /** Mod methods it unwound through, innermost first (for reports). */
  readonly trace: string[] = [];
  constructor(readonly obj: JObject) {
    super(`java exception ${obj.cls.name}`);
  }
}

/**
 * A Java exception the game threw during a bridge call (class name and message, read through the
 * build's lmLastError export). The interpreter turns it into a Java exception mod code can catch.
 */
export class GameThrow extends Error {
  constructor(
    readonly cls: string,
    readonly msg: string | null,
    /** The game member that threw, for reports ("net.minecraft.client.gui.components.Button$Builder.build"). */
    readonly where: string | null = null,
  ) {
    super(`${cls.replace(/\//g, ".")}${msg ? `: ${msg}` : ""}`);
  }
}

export type HostErrorCode =
  | "BUDGET" // instruction budget exceeded (infinite loop guard)
  | "DEPTH" // call depth exceeded (runaway recursion)
  | "ALLOC" // allocation budget exceeded (memory flood)
  | "UNSUPPORTED" // symbol the engine or bridge doesn't provide
  | "SECURITY" // blocked operation (System.exit, reflection, ...)
  | "MIXIN" // mixin contract violated (e.g. cancel() on a non-cancellable injector)
  | "UNCAUGHT" // Java exception escaped the handler
  | "INTERNAL"; // interpreter bug or malformed bytecode

/**
 * Engine-level failure. Mod code can NEVER catch these (they are not JavaThrow), so a mod cannot
 * swallow the watchdog with catch (Throwable t).
 */
export class HostError extends Error {
  constructor(
    readonly code: HostErrorCode,
    message: string,
    readonly symbol?: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "HostError";
  }
  /** Mod methods it unwound through, innermost first (for reports). */
  trace: string[] = [];
}

// ---------------------------------------------------------------------------------------------
// Descriptors

export interface MethodSig {
  params: string[];
  ret: string;
}

const sigCache = new Map<string, MethodSig>();

export function parseMethodDesc(desc: string): MethodSig {
  const hit = sigCache.get(desc);
  if (hit) return hit;
  if (desc[0] !== "(") throw new HostError("INTERNAL", `bad method descriptor ${desc}`);
  const params: string[] = [];
  let i = 1;
  while (desc[i] !== ")") {
    const start = i;
    while (desc[i] === "[") i++;
    if (desc[i] === "L") i = desc.indexOf(";", i) + 1;
    else i++;
    if (i <= start || i > desc.length) throw new HostError("INTERNAL", `bad method descriptor ${desc}`);
    params.push(desc.slice(start, i));
  }
  const sig = { params, ret: desc.slice(i + 1) };
  sigCache.set(desc, sig);
  return sig;
}

export const isWide = (desc: string): boolean => desc === "J" || desc === "D";

export function defaultValue(desc: string): unknown {
  switch (desc[0]) {
    case "J":
      return 0n;
    case "L":
    case "[":
      return null;
    default:
      return 0;
  }
}

export const dotted = (internal: string): string => internal.replace(/\//g, ".");

/** java.util.Optional (null/undefined = empty). */
export class JOptional {
  constructor(readonly v: unknown) {}
}
