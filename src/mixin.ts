/**
 * Mixin annotation reader. Turns a parsed mixin class into plain records:
 * which game classes it targets, which injectors it uses, where they inject, and what it adds.
 *
 * Annotation names come from the public SpongePowered Mixin API (org.spongepowered.asm.mixin.*).
 * MixinExtras annotations are matched by simple name under com/llamalad7/mixinextras/ because their
 * exact sub-packages are UNVERIFIED here; see specs/scan-rules.md.
 */
import { ACC, constOf, descToInternal, findAnnotation, strings, type Annotation, type ClassFile, type ElementValue } from "./classfile.ts";
import { type ExprDefinition, type ExprLocal, lowerExpression } from "./mixinexpr.ts";

const M = "Lorg/spongepowered/asm/mixin/";
export const T = {
  Mixin: `${M}Mixin;`,
  Pseudo: `${M}Pseudo;`,
  Shadow: `${M}Shadow;`,
  Unique: `${M}Unique;`,
  Overwrite: `${M}Overwrite;`,
  Accessor: `${M}gen/Accessor;`,
  Invoker: `${M}gen/Invoker;`,
  Inject: `${M}injection/Inject;`,
  Redirect: `${M}injection/Redirect;`,
  ModifyArg: `${M}injection/ModifyArg;`,
  ModifyArgs: `${M}injection/ModifyArgs;`,
  ModifyVariable: `${M}injection/ModifyVariable;`,
  ModifyConstant: `${M}injection/ModifyConstant;`,
} as const;
const MIXINEXTRAS_PREFIX = "Lcom/llamalad7/mixinextras/";

export type InjectorKind =
  | "inject"
  | "redirect"
  | "modifyArg"
  | "modifyArgs"
  | "modifyVariable"
  | "modifyConstant"
  | "overwrite"
  | "accessor"
  | "invoker"
  | "modifyExpressionValue"
  | "modifyReturnValue"
  | "modifyReceiver"
  | "wrapWithCondition"
  | "wrapOperation"
  | "wrapMethod"
  | "mixinExtrasOther";

const SPONGE_KINDS: Record<string, InjectorKind> = {
  [T.Inject]: "inject",
  [T.Redirect]: "redirect",
  [T.ModifyArg]: "modifyArg",
  [T.ModifyArgs]: "modifyArgs",
  [T.ModifyVariable]: "modifyVariable",
  [T.ModifyConstant]: "modifyConstant",
};
const EXTRAS_KINDS: Record<string, InjectorKind> = {
  ModifyExpressionValue: "modifyExpressionValue",
  ModifyReturnValue: "modifyReturnValue",
  ModifyReceiver: "modifyReceiver",
  WrapWithCondition: "wrapWithCondition",
  WrapOperation: "wrapOperation",
  WrapMethod: "wrapMethod",
};
/** MixinExtras "sugar" annotations that sit on handler parameters/methods but are not injectors. */
const EXTRAS_NON_INJECTORS = new Set(["Local", "Share", "Cancellable", "Expression", "Expressions", "Definition", "Definitions"]);
const EXPR_PREFIX = "Lcom/llamalad7/mixinextras/expression/";

/** A parsed member selector such as "render", "render(F)V" or "Lnet/minecraft/Foo;bar(I)V". */
export interface Selector {
  raw: string;
  owner?: string;
  name: string;
  desc?: string;
  wildcard: boolean;
  /** "name*": Mixin's quantifier, every method of that name (all overloads; "<init>*": every constructor). */
  multi?: boolean;
}

export interface AtSpec {
  value: string; // HEAD, RETURN, TAIL, INVOKE, FIELD, NEW, CONSTANT, INVOKE_ASSIGN, LOAD, STORE, JUMP, ...
  target?: Selector;
  ordinal?: number;
  shift?: string; // BEFORE, AFTER, BY, NONE
  by?: number;
  opcode?: number;
  args: string[];
  /** @At(id = ...): which @Expression a MIXINEXTRAS:EXPRESSION point uses. */
  id?: string;
  /** Lowered from a MixinExtras expression (mixinexpr.ts): the expression text. */
  expression?: string;
  /** Lowered with context we don't match: only valid where the target method has exactly one such site. */
  unique?: boolean;
  /** LOAD/STORE lowered from an expression: the local (from its @Definition's @Local). */
  local?: ExprLocal;
}

export interface Injector {
  kind: InjectorKind;
  /** The handler method in the mixin class. */
  handler: { name: string; desc: string };
  /** Target method selectors inside the target class(es). For overwrite/accessor/invoker this is derived. */
  methods: Selector[];
  at: AtSpec[];
  cancellable: boolean;
  /** Raw extra values worth keeping (index, ordinal, constant specs, require, ...). */
  extra: Record<string, unknown>;
  /** Annotation simple name, for reports. */
  annotation: string;
  /** Uses features we only detect, not interpret (e.g. slices, @Desc targets). */
  notes: string[];
  /**
   * Local variables the handler asks for: MixinExtras @Local parameters (handler parameter index,
   * type, and how the local is chosen), and @Inject(locals = CAPTURE_*): the handler's parameters
   * after its CallbackInfo are the locals in slot order.
   */
  localParams?: LocalParam[];
  /** MixinExtras @Share parameters: handler parameter index, share name, namespace, LocalRef type. */
  shareParams?: { param: number; name: string; namespace?: string; type: string }[];
  localsCapture?: string;
}

export interface LocalParam {
  /** Handler parameter index. */
  param: number;
  /** The local's type (a LocalRef<T> parameter: the reference's type, unknown when generic). */
  type: string;
  ordinal?: number;
  index?: number;
  name?: string;
  argsOnly?: boolean;
  /** MixinExtras LocalRef: the handler can also write the local (not supported: read only here). */
  ref?: boolean;
}

export interface MixinClass {
  className: string;
  isInterface: boolean;
  pseudo: boolean;
  priority?: number;
  /** Target class internal names (from both @Mixin value and targets). */
  targets: string[];
  injectors: Injector[];
  shadows: { kind: "field" | "method"; name: string; desc: string }[];
  /** Instance or static fields the mixin adds to the target (need side tables / ext slot). */
  addedFields: { name: string; desc: string; isStatic: boolean }[];
  /** Methods merged into the target that are not handlers, shadows or accessors. */
  addedMethods: { name: string; desc: string; isStatic: boolean }[];
  /** Interfaces the mixin makes the target implement. */
  addedInterfaces: string[];
  /** Annotations on members that we did not recognize (reported, not fatal). */
  unknownAnnotations: string[];
}

export function readMixin(cf: ClassFile): MixinClass | null {
  const mixin = findAnnotation(cf.annotations, T.Mixin);
  if (!mixin) return null;

  const targets = [
    ...strings(mixin.values.value).map(descToInternal),
    ...strings(mixin.values.targets).map((s) => s.replace(/\./g, "/")),
  ];
  const priority = constOf(mixin.values.priority);
  const isInterface = (cf.access & ACC.INTERFACE) !== 0;

  const out: MixinClass = {
    className: cf.name,
    isInterface,
    pseudo: !!findAnnotation(cf.annotations, T.Pseudo),
    priority: typeof priority === "number" ? priority : undefined,
    targets: [...new Set(targets)],
    injectors: [],
    shadows: [],
    addedFields: [],
    addedMethods: [],
    addedInterfaces: [...cf.interfaces],
    unknownAnnotations: [],
  };

  for (const f of cf.fields) {
    const isStatic = (f.access & ACC.STATIC) !== 0;
    if (findAnnotation(f.annotations, T.Shadow)) out.shadows.push({ kind: "field", name: f.name, desc: f.desc });
    else if ((f.access & 0x1000) === 0) out.addedFields.push({ name: f.name, desc: f.desc, isStatic }); // skip synthetic
    noteUnknown(out, f.annotations);
  }

  for (const m of cf.methods) {
    const isStatic = (m.access & ACC.STATIC) !== 0;
    const handler = { name: m.name, desc: m.desc };
    const anns = m.annotations;

    if (findAnnotation(anns, T.Shadow)) {
      out.shadows.push({ kind: "method", name: m.name, desc: m.desc });
      continue;
    }
    if (findAnnotation(anns, T.Overwrite)) {
      out.injectors.push(base("overwrite", "Overwrite", handler, [{ raw: m.name + m.desc, name: m.name, desc: m.desc, wildcard: false }]));
      continue;
    }
    const acc = findAnnotation(anns, T.Accessor);
    const inv = findAnnotation(anns, T.Invoker);
    if (acc || inv) {
      const a = (acc ?? inv)!;
      const explicit = constOf(a.values.value);
      const name = typeof explicit === "string" && explicit ? explicit : inferAccessorName(m.name, !!acc);
      out.injectors.push(base(acc ? "accessor" : "invoker", acc ? "Accessor" : "Invoker", handler, [{ raw: name, name, wildcard: false }]));
      continue;
    }

    const inj = injectorFor(anns);
    if (inj) {
      const r = readInjector(inj.kind, inj.ann, handler);
      // MixinExtras @Local on handler parameters (sugar).
      const params = parseDescParams(m.desc);
      const generic = m.signature ? genericParamArgs(m.signature) : null;
      (m.paramAnnotations ?? []).forEach((list, i) => {
        const a = list.find((x) => x.type === "Lcom/llamalad7/mixinextras/sugar/Local;");
        if (!a) return;
        const ref = /^Lcom\/llamalad7\/mixinextras\/sugar\/ref\/Local\w*Ref;$/.test(params[i] ?? "");
        const num = (k: string) => (typeof constOf(a.values[k]) === "number" ? (constOf(a.values[k]) as number) : undefined);
        const names = strings(a.values.name);
        // LocalRef<T>: T from the handler's generic signature (erased), when the compiler kept it.
        const refT = ref ? refType(params[i]) : "";
        const type = ref ? (refT === "Ljava/lang/Object;" && generic?.[i] ? generic[i] : refT) : params[i];
        (r.localParams ??= []).push({ param: i, type, ordinal: num("ordinal"), index: num("index"), name: names[0], argsOnly: constOf(a.values.argsOnly) === true, ref });
      });
      // MixinExtras @Share: a variable the mixin's handlers share within one call of the target.
      (m.paramAnnotations ?? []).forEach((list, i) => {
        const a = list.find((x) => x.type === "Lcom/llamalad7/mixinextras/sugar/Share;");
        if (!a) return;
        const name = strings(a.values.value)[0] ?? "";
        const namespace = strings(a.values.namespace)[0];
        (r.shareParams ??= []).push({ param: i, name, ...(namespace ? { namespace } : {}), type: params[i] ?? "" });
      });
      if (r.localParams?.length) r.notes = r.notes.filter((n) => !n.includes("@Local"));
      if (r.localParams?.some((l) => l.ref)) r.notes.push("takes a LocalRef: reads work, writes don't reach the game's local here");
      lowerExpressions(r, anns);
      out.injectors.push(r);
      continue;
    }

    // Plain method body merged into the target. Skip constructors, static init and compiler-made methods.
    const synthetic = (m.access & 0x1000) !== 0;
    if (!synthetic && m.name !== "<init>" && m.name !== "<clinit>" && !(isInterface && (m.access & ACC.ABSTRACT))) {
      out.addedMethods.push({ name: m.name, desc: m.desc, isStatic });
    }
    noteUnknown(out, anns);
  }
  return out;
}

function base(kind: InjectorKind, annotation: string, handler: Injector["handler"], methods: Selector[]): Injector {
  return { kind, annotation, handler, methods, at: [], cancellable: false, extra: {}, notes: [] };
}

function injectorFor(anns: Annotation[]): { kind: InjectorKind; ann: Annotation } | null {
  for (const a of anns) {
    const sponge = SPONGE_KINDS[a.type];
    if (sponge) return { kind: sponge, ann: a };
    if (a.type.startsWith(MIXINEXTRAS_PREFIX)) {
      const simple = simpleName(a.type);
      if (EXTRAS_NON_INJECTORS.has(simple)) continue;
      return { kind: EXTRAS_KINDS[simple] ?? "mixinExtrasOther", ann: a };
    }
  }
  return null;
}

/** Parameter descriptors of a method descriptor. */
function parseDescParams(desc: string): string[] {
  const out: string[] = [];
  let i = 1;
  while (desc[i] !== ")") {
    const s = i;
    while (desc[i] === "[") i++;
    i = desc[i] === "L" ? desc.indexOf(";", i) + 1 : i + 1;
    out.push(desc.slice(s, i));
  }
  return out;
}

/**
 * A generic method signature's parameters: for each, its first type argument, erased
 * ("Lfoo/LocalRef<Ljava/util/List<Ljava/lang/String;>;>;" -> "Ljava/util/List;"), or null.
 */
export function genericParamArgs(sig: string): (string | null)[] {
  let i = sig.indexOf("(");
  if (i < 0) return [];
  i++;
  const out: (string | null)[] = [];
  // One type at i; returns its end. Erases type arguments into `erased`.
  const skipType = (j: number): number => {
    while (sig[j] === "[") j++;
    if (sig[j] === "L") {
      let depth = 0;
      for (; j < sig.length; j++) {
        if (sig[j] === "<") depth++;
        else if (sig[j] === ">") depth--;
        else if (sig[j] === ";" && depth === 0) return j + 1;
      }
      return j;
    }
    if (sig[j] === "T") return sig.indexOf(";", j) + 1;
    return j + 1;
  };
  const erase = (t: string): string => {
    let s = "", depth = 0;
    for (const c of t) {
      if (c === "<") depth++;
      else if (c === ">") depth--;
      else if (depth === 0) s += c;
    }
    return s.startsWith("T") ? "Ljava/lang/Object;" : s;
  };
  while (i < sig.length && sig[i] !== ")") {
    const end = skipType(i);
    const t = sig.slice(i, end);
    const lt = t.indexOf("<");
    let arg: string | null = null;
    if (lt >= 0) {
      let k = lt + 1;
      if (sig[i + k] === "+" || sig[i + k] === "-") k++;
      if (t[k] !== "*") arg = erase(t.slice(k, skipType(i + k) - i));
    }
    out.push(arg);
    i = end;
  }
  return out;
}

/** LocalIntRef -> I ... (LocalRef<T>: unknown generic type, any reference). */
function refType(desc: string): string {
  const m = /Local(Boolean|Byte|Char|Double|Float|Int|Long|Short)?Ref;$/.exec(desc);
  const map: Record<string, string> = { Boolean: "Z", Byte: "B", Char: "C", Double: "D", Float: "F", Int: "I", Long: "J", Short: "S" };
  return m?.[1] ? map[m[1]] : "Ljava/lang/Object;";
}

function readInjector(kind: InjectorKind, a: Annotation, handler: Injector["handler"]): Injector {
  const inj = base(kind, simpleName(a.type), handler, strings(a.values.method).map(parseSelector));
  inj.cancellable = constOf(a.values.cancellable) === true;
  const lc = a.values.locals;
  if (lc && lc.kind === "enum" && lc.name !== "NO_CAPTURE" && lc.name !== "PRINT") inj.localsCapture = lc.name;
  if (a.values.target) inj.notes.push("uses @Desc target selector (not interpreted)");
  if (a.values.slice) inj.notes.push("uses @Slice (not interpreted)");
  for (const at of annotationList(a.values.at)) inj.at.push(readAt(at));
  for (const key of ["index", "ordinal", "name", "require", "expect", "allow", "remap", "argsOnly", "print"]) {
    const v = constOf(a.values[key]);
    if (v !== undefined) inj.extra[key] = typeof v === "bigint" ? v.toString() : v;
    // @ModifyVariable's name is a String[] (constOf gives nothing for an array): keep the names.
    else if (key === "name" && a.values[key]?.kind === "array") {
      const names = strings(a.values[key]);
      if (names.length) inj.extra[key] = names.length === 1 ? names[0] : names;
    }
  }
  if (a.values.constant) {
    inj.extra.constant = annotationList(a.values.constant).map((c) => {
      const o: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(c.values)) {
        const x = constOf(v);
        o[k] = typeof x === "bigint" ? x.toString() : x ?? strings(v);
      }
      return o;
    });
  }
  return inj;
}

function readAt(a: Annotation): AtSpec {
  const value = String(constOf(a.values.value) ?? "");
  const target = constOf(a.values.target);
  const ordinal = constOf(a.values.ordinal);
  const by = constOf(a.values.by);
  const opcode = constOf(a.values.opcode);
  const shift = a.values.shift && a.values.shift.kind === "enum" ? a.values.shift.name : undefined;
  const id = constOf(a.values.id);
  return {
    ...(typeof id === "string" && id ? { id } : {}),
    value,
    target: typeof target === "string" && target ? parseSelector(target) : undefined,
    ordinal: typeof ordinal === "number" ? ordinal : undefined,
    shift,
    by: typeof by === "number" ? by : undefined,
    opcode: typeof opcode === "number" ? opcode : undefined,
    args: strings(a.values.args),
  };
}

/** The handler's @Definition / @Expression annotations (direct or in their containers). */
function exprAnnotations(anns: Annotation[]): { defs: ExprDefinition[]; exprs: { id: string; value: string[] }[] } {
  const defs: ExprDefinition[] = [];
  const exprs: { id: string; value: string[] }[] = [];
  const classes = (v: ElementValue | undefined): string[] => (!v ? [] : v.kind === "class" ? [v.desc] : v.kind === "array" ? v.values.flatMap((x) => (x.kind === "class" ? [x.desc] : [])) : []);
  for (const a of anns) {
    if (!a.type.startsWith(EXPR_PREFIX)) continue;
    const simple = simpleName(a.type);
    const list = simple === "Definitions" || simple === "Expressions" ? annotationList(a.values.value) : simple === "Definition" || simple === "Expression" ? [a] : [];
    for (const x of list) {
      const id = constOf(x.values.id);
      if (simpleName(x.type) === "Definition") {
        const l = annotationList(x.values.local)[0];
        const num = (k: string) => (l && typeof constOf(l.values[k]) === "number" && (constOf(l.values[k]) as number) >= 0 ? (constOf(l.values[k]) as number) : undefined);
        const local: ExprLocal | undefined = l ? { type: classes(l.values.type)[0] ?? "", ordinal: num("ordinal"), index: num("index"), name: strings(l.values.name)[0], argsOnly: constOf(l.values.argsOnly) === true } : undefined;
        defs.push({ id: typeof id === "string" ? id : "", methods: strings(x.values.method), fields: strings(x.values.field), types: classes(x.values.type), ...(local ? { local } : {}) });
      }
      else if (simpleName(x.type) === "Expression") exprs.push({ id: typeof id === "string" ? id : "", value: strings(x.values.value) });
    }
  }
  return { defs, exprs };
}

/** @At(MIXINEXTRAS:EXPRESSION) points that mixinexpr.ts can lower become plain points; the rest stay and get a note. */
function lowerExpressions(inj: Injector, anns: Annotation[]): void {
  if (!inj.at.some((a) => a.value === "MIXINEXTRAS:EXPRESSION")) return;
  const { defs, exprs } = exprAnnotations(anns);
  inj.at = inj.at.map((a) => {
    if (a.value !== "MIXINEXTRAS:EXPRESSION") return a;
    const texts = exprs.filter((e) => e.id === (a.id ?? "")).flatMap((e) => e.value);
    const l = lowerExpression(a, texts, defs, parseSelector, inj.kind);
    if (!l.at) {
      inj.notes.push(`expression not lowered: ${l.reason} (${texts.join(" | ").slice(0, 160)})`);
      return a;
    }
    if (l.convert) {
      if (inj.at.length > 1) {
        inj.notes.push(`expression not lowered: an argument or return value, with several points (${texts.join(" | ").slice(0, 160)})`);
        return a;
      }
      inj.kind = l.convert.kind;
      if (l.convert.kind === "modifyArg") inj.extra.index = l.convert.index;
    }
    if (l.unique) inj.notes.push(`expression lowered to ${l.at.value} ${l.at.target?.raw ?? l.at.args.join(" ")}: the rest of the expression is not matched, so it is used only where that is the method's one such site (${texts.join(" | ").slice(0, 160)})`);
    return { ...l.at, expression: texts.join(" | "), ...(l.unique ? { unique: true } : {}) };
  });
}

function annotationList(v: ElementValue | undefined): Annotation[] {
  if (!v) return [];
  if (v.kind === "annotation") return [v.value];
  if (v.kind === "array") return v.values.flatMap((x) => (x.kind === "annotation" ? [x.value] : []));
  return [];
}

function noteUnknown(out: MixinClass, anns: Annotation[]): void {
  for (const a of anns) {
    if (a.type.startsWith("Lorg/spongepowered/") && !Object.values(T).includes(a.type as never)) {
      const s = simpleName(a.type);
      if (!["Final", "Mutable", "Intrinsic", "Implements", "Interface"].includes(s)) out.unknownAnnotations.push(s);
    }
  }
}

export function simpleName(desc: string): string {
  const internal = descToInternal(desc);
  return internal.slice(internal.lastIndexOf("/") + 1);
}

/**
 * getFoo / isFoo / setFoo -> foo ; callFoo / invokeFoo -> foo (Mixin's documented naming convention).
 * A name that is all upper case after the prefix keeps its case (Mixin's AccessorInfo: getURL -> URL,
 * getGUI_TEXTURED_SNIPPET -> GUI_TEXTURED_SNIPPET; Puzzle's splash screen, run 47433261755).
 */
export function inferAccessorName(method: string, accessor: boolean): string {
  const prefixes = accessor ? ["get", "is", "set"] : ["call", "invoke", "new", "create"];
  for (const p of prefixes) {
    if (method.startsWith(p) && method.length > p.length) {
      const rest = method.slice(p.length).replace(/_\$md.*$/, "");
      if (rest.length > 1 && rest === rest.toUpperCase()) return rest;
      return rest[0].toLowerCase() + rest.slice(1);
    }
  }
  return method;
}

/**
 * Parses Mixin member selectors:
 *   "render" | "render*" | "render(F)V" | "Lnet/minecraft/Foo;render(F)V" | "Lnet/minecraft/Foo;field:I" | "<init>"
 */
export function parseSelector(raw: string): Selector {
  // Mixin's MemberInfo drops all whitespace ("backupStatus ()L...;" is backupStatus()L...;).
  let s = raw.replace(/\s+/g, "");
  let owner: string | undefined;
  if (s.startsWith("L") && s.includes(";")) {
    const semi = s.indexOf(";");
    owner = s.slice(1, semi).replace(/\./g, "/");
    s = s.slice(semi + 1);
  } else {
    // Mixin also takes "owner.name(desc)" / "owner.name:desc", the owner in dots or slashes
    // (Cherished Worlds, Clumps, Glitchcore write their INVOKE targets so).
    const cut = s.search(/[(:]/);
    const head = cut >= 0 ? s.slice(0, cut) : s;
    const dot = head.lastIndexOf(".");
    if (dot > 0 && !head.includes("*") && /[/.]/.test(head.slice(0, dot)) ) {
      owner = head.slice(0, dot).replace(/\./g, "/");
      s = s.slice(dot + 1);
    }
  }
  let name = s;
  let desc: string | undefined;
  const paren = s.indexOf("(");
  const colon = s.indexOf(":");
  if (paren >= 0) {
    name = s.slice(0, paren);
    desc = s.slice(paren);
  } else if (colon >= 0) {
    name = s.slice(0, colon);
    desc = s.slice(colon + 1);
  }
  // "name*" is the name with Mixin's "any number of matches" quantifier, not a pattern.
  if (name.length > 1 && name.endsWith("*") && !name.slice(0, -1).includes("*") && !desc) return { raw, owner, name: name.slice(0, -1), wildcard: false, multi: true };
  return { raw, owner, name, desc: desc || undefined, wildcard: name.includes("*") };
}

// ---------------------------------------------------------------------------------------------
// Census records: one row per (target class, target method, injector kind, position).
// These feed the hook set-cover (C2) and the protect list (C1).

export interface CensusRecord {
  modId: string;
  mixinClass: string;
  targetClass: string;
  targetMethod: string; // selector raw text, or name for accessors
  kind: InjectorKind;
  position: string; // e.g. "HEAD", "RETURN", "INVOKE Lnet/...;foo()V #0", "METHOD" for overwrite
  cancellable: boolean;
  /** @ModifyVariable: the type of the variable it modifies (its handler's first parameter). */
  argType?: string;
}

const argTypeOf = (desc: string): string => {
  const p = desc.slice(1, desc.indexOf(")"));
  const m = /^(\[*(?:L[^;]+;|[BCDFIJSZ]))/.exec(p);
  return m ? m[1] : "";
};

const VAR_AT = new Set(["INVOKE", "INVOKE_ASSIGN", "FIELD", "RETURN", "TAIL"]);

/**
 * A constant's value from @Constant(intValue = 5) or @At(value = "CONSTANT", args = "intValue=5") as one
 * hook-key word: "int=5", "float=0.5", "double=2.0", "long=7", "string=<uri-encoded>" (null if none).
 */
export function constantSpec(c: Record<string, unknown> | undefined): string | null {
  if (!c) return null;
  for (const [k, name] of [["intValue", "int"], ["floatValue", "float"], ["doubleValue", "double"], ["longValue", "long"], ["stringValue", "string"]] as const) {
    if (c[k] === undefined || c[k] === null) continue;
    const v = Array.isArray(c[k]) ? (c[k] as unknown[])[0] : c[k];
    return `${name}=${name === "string" ? encodeURIComponent(String(v)) : String(v)}`;
  }
  return null;
}

/** @At(value = "CONSTANT", args = {"intValue=5"}) as a constant spec object. */
export function constantOfAt(at: AtSpec): Record<string, unknown> | undefined {
  for (const a of at.args) {
    const eq = a.indexOf("=");
    if (eq < 0) continue;
    const k = a.slice(0, eq).trim(), v = a.slice(eq + 1).trim();
    if (k === "intValue") return { intValue: Number(v) };
    if (k === "floatValue") return { floatValue: Number(v) };
    if (k === "doubleValue") return { doubleValue: Number(v) };
    if (k === "longValue") return { longValue: v };
    if (k === "stringValue") return { stringValue: v };
  }
  return undefined;
}

/** STORE/LOAD @ModifyVariable: which local ("type=I index=3 name=x" parts given). */
/** A local an expression names (its @Definition's @Local) as census words. */
function exprLocalSpec(l: ExprLocal): string {
  const parts = [`type=${l.type}`];
  if (l.index !== undefined) parts.push(`index=${l.index}`);
  if (l.name) parts.push(`name=${l.name}`);
  if (l.ordinal !== undefined) parts.push(`lord=${l.ordinal}`);
  return parts.join(" ");
}

function localSpec(inj: Injector): string {
  const p = parseDescParams(inj.handler.desc)[0] ?? "";
  const parts = [`type=${p}`];
  if (typeof inj.extra.index === "number" && inj.extra.index >= 0) parts.push(`index=${inj.extra.index}`);
  if (typeof inj.extra.name === "string" && inj.extra.name) parts.push(`name=${inj.extra.name}`);
  if (typeof inj.extra.ordinal === "number" && inj.extra.ordinal >= 0) parts.push(`lord=${inj.extra.ordinal}`);
  return parts.join(" ");
}

export function censusRecords(modId: string, mx: MixinClass): CensusRecord[] {
  const rows: CensusRecord[] = [];
  for (const target of mx.targets) {
    for (const inj of mx.injectors) {
      const positions = inj.at.length
        ? inj.at.map((a) =>
            [
              // @ModifyVariable at a call, field access or return: a VAR hook (hooktable.ts), with its local.
              inj.kind === "modifyVariable" && VAR_AT.has(a.value) ? `VAR:${a.value}` : inj.kind === "modifyReturnValue" && a.value === "TAIL" ? "RETURN" : a.value,
              a.target?.raw,
              a.ordinal !== undefined ? `#${a.ordinal}` : "",
              ...(a.value === "INVOKE_STRING" ? a.args.filter((x) => x.startsWith("ldc=")) : []),
              a.value === "FIELD" && a.opcode !== undefined ? `op=${a.opcode}` : "",
              a.local ? exprLocalSpec(a.local) : (a.value === "STORE" || a.value === "LOAD" || VAR_AT.has(a.value)) && inj.kind === "modifyVariable" ? localSpec(inj) : "",
              a.value === "CONSTANT" ? (constantSpec(constantOfAt(a)) ?? "") : "",
              inj.localParams?.length || inj.localsCapture ? "+locals" : "",
              a.unique ? "!unique" : "",
            ]
              .filter(Boolean)
              .join(" "),
          )
        : inj.kind === "modifyConstant"
          ? // One hook per constant the @ModifyConstant names (its ordinal is the occurrence).
            ((inj.extra.constant as Record<string, unknown>[] | undefined) ?? [undefined]).map((c) => ["CONSTANT", constantSpec(c) ?? "", typeof inj.extra.ordinal === "number" && inj.extra.ordinal >= 0 ? `#${inj.extra.ordinal}` : ""].filter(Boolean).join(" "))
          : ["METHOD"];
      const methods = inj.methods.length ? inj.methods.map((m) => m.raw) : ["?"];
      for (const targetMethod of methods) {
        for (const position of positions) {
          rows.push({ modId, mixinClass: mx.className, targetClass: target, targetMethod, kind: inj.kind, position, cancellable: inj.cancellable, ...(inj.kind === "modifyVariable" ? { argType: argTypeOf(inj.handler.desc) } : {}) });
        }
      }
    }
  }
  return rows;
}
