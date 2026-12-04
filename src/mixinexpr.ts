/**
 * MixinExtras expressions (@Expression + @Definition, @At("MIXINEXTRAS:EXPRESSION")): a subset lowered
 * to the plain injection points we already generate.
 *
 * Built from the public MixinExtras documentation of the expression language (wiki: "Expressions"):
 * `?` matches anything, `@(...)` marks what the injector targets (the whole expression when there is
 * none), identifiers name @Definition entries (method, field, type), plus literals, member access,
 * calls, `new`, casts, operators, assignment, `return` and `throw`.
 *
 * Lowering: the targeted node becomes one point.
 *   call `x.id(...)` / `id(...)`       -> INVOKE <the definition's method>
 *   field `x.id` / `id`                -> FIELD <the definition's field>, a read
 *   assignment `x.id = v` / `id = v`   -> FIELD <the definition's field>, a write
 *   `new id(...)`                      -> NEW <the definition's type>
 *   int/long/float/double/string literal -> CONSTANT
 *   local `id` (a @Local definition)     -> LOAD of that local
 *   local assignment `id = v`          -> STORE to that local
 * Anything else (comparisons, casts, `return`, array access, method references, several targets) is
 * not lowered and stays unsupported.
 *
 * The rest of the expression (its context, e.g. the receiver or the call around the target) is not
 * matched against the bytecode. When there is context, the point is marked "unique": hookgen then
 * only accepts it when the target method has exactly one such site, where the context can't select
 * a different one. When there is none (every other part is `?`), the lowered point is the same match.
 */
import type { AtSpec, Selector } from "./mixin.ts";

export interface ExprDefinition {
  id: string;
  methods: string[];
  fields: string[];
  types: string[]; // class descriptors "Lpkg/X;"
  /** @Definition(local = @Local(type = ..., ordinal/index/name)): a local variable. */
  local?: ExprLocal;
}

export interface ExprLocal {
  type: string;
  ordinal?: number;
  index?: number;
  name?: string;
  argsOnly?: boolean;
}

type Node =
  | { k: "any" }
  | { k: "id"; name: string }
  | { k: "this" }
  | { k: "lit"; type: "int" | "long" | "float" | "double" | "string" | "bool" | "null" | "char"; value: string }
  | { k: "member"; recv: Node; name: string }
  | { k: "call"; recv: Node | null; name: string; args: Node[] }
  | { k: "new"; type: string; args: Node[]; array: boolean }
  | { k: "index"; arr: Node; idx: Node }
  | { k: "unary"; op: string; x: Node }
  | { k: "cast"; type: string; x: Node }
  | { k: "bin"; op: string; a: Node; b: Node }
  | { k: "assign"; to: Node; value: Node }
  | { k: "stmt"; op: "return" | "throw"; x: Node }
  | { k: "ref"; recv: Node | null; name: string }
  | { k: "target"; x: Node };

class ParseError extends Error {}

function tokenize(s: string): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "'") {
      let j = i + 1;
      while (j < s.length && s[j] !== "'") j += s[j] === "\\" ? 2 : 1;
      if (j >= s.length) throw new ParseError("unterminated string");
      out.push(s.slice(i, j + 1));
      i = j + 1;
      continue;
    }
    const num = /^(0[xX][0-9a-fA-F_]+[lL]?|\d[\d_]*(\.\d+)?([eE][+-]?\d+)?[lLfFdD]?|\.\d+([eE][+-]?\d+)?[fFdD]?)/.exec(s.slice(i));
    if (num) {
      out.push(num[0]);
      i += num[0].length;
      continue;
    }
    const id = /^[A-Za-z_$][\w$]*/.exec(s.slice(i));
    if (id) {
      out.push(id[0]);
      i += id[0].length;
      continue;
    }
    const op = /^(>>>=|<<=|>>=|>>>|::|==|!=|<=|>=|&&|\|\||<<|>>|\+=|-=|\*=|\/=|%=|&=|\|=|\^=|[-+*/%<>=!~&|^?@().,\[\]{}:])/.exec(s.slice(i));
    if (!op) throw new ParseError(`unexpected "${c}"`);
    out.push(op[0]);
    i += op[0].length;
  }
  return out;
}

const BIN_PREC: [string[], number][] = [
  [["||"], 1],
  [["&&"], 2],
  [["|"], 3],
  [["^"], 4],
  [["&"], 5],
  [["==", "!="], 6],
  [["<", "<=", ">", ">=", "instanceof"], 7],
  [["<<", ">>", ">>>"], 8],
  [["+", "-"], 9],
  [["*", "/", "%"], 10],
];
const precOf = (t: string) => BIN_PREC.find(([ops]) => ops.includes(t))?.[1] ?? 0;

export function parseExpression(src: string): Node {
  const t = tokenize(src);
  let p = 0;
  const peek = (o = 0) => t[p + o];
  const eat = (x: string) => {
    if (t[p] !== x) throw new ParseError(`expected ${JSON.stringify(x)} at ${JSON.stringify(t[p] ?? "end")}`);
    p++;
  };
  const isId = (x: string | undefined) => !!x && /^[A-Za-z_$][\w$]*$/.test(x);

  function args(): Node[] {
    eat("(");
    const out: Node[] = [];
    if (peek() !== ")") {
      for (;;) {
        out.push(expr());
        if (peek() === ",") {
          p++;
          continue;
        }
        break;
      }
    }
    eat(")");
    return out;
  }

  function primary(): Node {
    const x = peek();
    if (x === undefined) throw new ParseError("unexpected end");
    if (x === "?") {
      p++;
      return { k: "any" };
    }
    if (x === "@") {
      p++;
      eat("(");
      const inner = expr();
      eat(")");
      return { k: "target", x: inner };
    }
    if (x === "(") {
      // A cast "(type) operand" when an identifier in parentheses is followed by an operand start.
      if (isId(peek(1)) && peek(2) === ")" && peek(3) !== undefined && (isId(peek(3)) || /^[?@('0-9.]/.test(peek(3)!) || peek(3) === "!" || peek(3) === "~")) {
        const type = peek(1)!;
        p += 3;
        return { k: "cast", type, x: unary() };
      }
      p++;
      const inner = expr();
      eat(")");
      return inner;
    }
    if (x.startsWith("'")) {
      p++;
      return { k: "lit", type: "string", value: x.slice(1, -1).replace(/\\(.)/g, "$1") };
    }
    if (/^[0-9.]/.test(x)) {
      p++;
      const v = x.replace(/_/g, "");
      if (/[lL]$/.test(v)) return { k: "lit", type: "long", value: String(BigInt(v.slice(0, -1))) };
      if (/^0[xX]/.test(v)) return { k: "lit", type: "int", value: String(Number(v) | 0) };
      if (/[fF]$/.test(v)) return { k: "lit", type: "float", value: String(Number(v.slice(0, -1))) };
      if (/[dD]$/.test(v) || /[.eE]/.test(v)) return { k: "lit", type: "double", value: String(Number(v.replace(/[dD]$/, ""))) };
      return { k: "lit", type: "int", value: String(Number(v)) };
    }
    if (x === "true" || x === "false") {
      p++;
      return { k: "lit", type: "bool", value: x };
    }
    if (x === "null") {
      p++;
      return { k: "lit", type: "null", value: x };
    }
    if (x === "this") {
      p++;
      return { k: "this" };
    }
    if (x === "new") {
      p++;
      const type = peek();
      if (!isId(type) && type !== "?") throw new ParseError(`new without a type at ${JSON.stringify(type ?? "end")}`);
      p++;
      if (peek() === "[") {
        p++;
        if (peek() !== "]") expr();
        eat("]");
        while (peek() === "[") {
          p++;
          if (peek() !== "]") expr();
          eat("]");
        }
        if (peek() === "{") {
          let depth = 0;
          do {
            if (peek() === "{") depth++;
            else if (peek() === "}") depth--;
            p++;
          } while (depth > 0 && p < t.length);
        }
        return { k: "new", type: type!, args: [], array: true };
      }
      return { k: "new", type: type!, args: args(), array: false };
    }
    if (isId(x)) {
      p++;
      if (peek() === "(") return { k: "call", recv: null, name: x, args: args() };
      if (peek() === "::") {
        p++;
        const name = peek();
        if (!isId(name)) throw new ParseError("bad method reference");
        p++;
        return { k: "ref", recv: { k: "id", name: x }, name: name! };
      }
      return { k: "id", name: x };
    }
    if (x === "::") {
      p++;
      const name = peek();
      if (!isId(name)) throw new ParseError("bad method reference");
      p++;
      return { k: "ref", recv: null, name: name! };
    }
    throw new ParseError(`unexpected "${x}"`);
  }

  function postfix(): Node {
    let n = primary();
    for (;;) {
      if (peek() === ".") {
        p++;
        const name = peek();
        // `x.?` / `x.?(...)`: any field or method (context only: it can't be a lowered target).
        if (!isId(name) && name !== "?") throw new ParseError(`expected a name after '.' at ${JSON.stringify(name ?? "end")}`);
        p++;
        n = peek() === "(" ? { k: "call", recv: n, name: name!, args: args() } : { k: "member", recv: n, name: name! };
      } else if (peek() === "[") {
        p++;
        const idx = expr();
        eat("]");
        n = { k: "index", arr: n, idx };
      } else if (peek() === "::") {
        p++;
        const name = peek();
        if (!isId(name)) throw new ParseError("bad method reference");
        p++;
        n = { k: "ref", recv: n, name: name! };
      } else return n;
    }
  }

  function unary(): Node {
    const x = peek();
    if (x === "-" || x === "!" || x === "~") {
      p++;
      const inner = unary();
      // A negative number literal is one constant.
      if (x === "-" && inner.k === "lit" && /^(int|long|float|double)$/.test(inner.type)) return { ...inner, value: inner.value.startsWith("-") ? inner.value.slice(1) : `-${inner.value}` };
      return { k: "unary", op: x, x: inner };
    }
    return postfix();
  }

  function binary(min: number): Node {
    let a = unary();
    for (;;) {
      const op = peek();
      const prec = op ? precOf(op) : 0;
      if (!prec || prec < min) return a;
      p++;
      const b = op === "instanceof" ? (() => {
        const ty = peek();
        if (!isId(ty)) throw new ParseError("instanceof without a type");
        p++;
        return { k: "id", name: ty! } as Node;
      })() : binary(prec + 1);
      a = { k: "bin", op: op!, a, b };
    }
  }

  function expr(): Node {
    const a = binary(1);
    const op = peek();
    if (op === "=" || (op && /^([-+*/%&|^]|<<|>>>?)=$/.test(op))) {
      p++;
      return { k: "assign", to: a, value: expr() };
    }
    return a;
  }

  let root: Node;
  if (peek() === "return" || peek() === "throw") {
    const op = peek() as "return" | "throw";
    p++;
    root = { k: "stmt", op, x: p < t.length ? expr() : { k: "any" } };
  } else root = expr();
  if (p !== t.length) throw new ParseError(`unexpected "${t[p]}"`);
  return root;
}

function children(n: Node): Node[] {
  switch (n.k) {
    case "member":
      return [n.recv];
    case "call":
      return [...(n.recv ? [n.recv] : []), ...n.args];
    case "new":
      return n.args;
    case "index":
      return [n.arr, n.idx];
    case "unary":
    case "cast":
    case "stmt":
    case "target":
      return [n.x];
    case "bin":
      return [n.a, n.b];
    case "assign":
      return [n.to, n.value];
    case "ref":
      return n.recv ? [n.recv] : [];
    default:
      return [];
  }
}

function targets(n: Node, out: Node[] = []): Node[] {
  if (n.k === "target") out.push(n.x);
  for (const c of children(n)) targets(c, out);
  return out;
}

export interface Lowered {
  at?: AtSpec;
  /** The expression has context beyond the target: the lowered point must be the only one of its kind. */
  unique?: boolean;
  /** Why it was not lowered. */
  reason?: string;
  /**
   * @ModifyExpressionValue on a wildcard that is a call's argument is @ModifyArg on that argument;
   * on a returned wildcard (`return @(?)`) it is @ModifyReturnValue.
   */
  convert?: { kind: "modifyArg"; index: number } | { kind: "modifyReturnValue" };
}

const sel = (raw: string, parse: (r: string) => Selector): Selector => parse(raw);

/**
 * Lowers one expression (several strings are alternatives: all must lower to the same point) for an
 * @At(MIXINEXTRAS:EXPRESSION). `parse` is mixin.ts parseSelector (passed in to avoid an import cycle).
 */
export function lowerExpression(at: AtSpec, exprs: string[], defs: ExprDefinition[], parse: (r: string) => Selector, kind = ""): Lowered {
  if (!exprs.length) return { reason: "no @Expression for this point" };
  const results = exprs.map((e) => lowerOne(at, e, defs, parse, kind));
  const bad = results.find((r) => !r.at);
  if (bad) return bad;
  const key = (r: Lowered) => `${r.at!.value} ${r.at!.target?.raw ?? ""} ${r.at!.opcode ?? ""} ${r.at!.args.join(",")}`;
  if (new Set(results.map((r) => `${key(r)} ${JSON.stringify(r.convert ?? null)}`)).size > 1) return { reason: "several @Expression alternatives with different points" };
  return { at: results[0].at, unique: results.some((r) => r.unique), ...(results[0].convert ? { convert: results[0].convert } : {}) };
}

function parentOf(root: Node, child: Node): Node | null {
  for (const c of children(root)) {
    if (c === child) return root;
    const p = parentOf(c, child);
    if (p) return p;
  }
  return null;
}

function lowerOne(at: AtSpec, src: string, defs: ExprDefinition[], parse: (r: string) => Selector, kind: string): Lowered {
  let root: Node;
  try {
    root = parseExpression(src);
  } catch (e) {
    return { reason: `expression not parsed: ${(e as Error).message.replace(/\(/g, "[").replace(/\)/g, "]")}` };
  }
  const ts = targets(root);
  if (ts.length > 1) return { reason: "several @(...) targets in one expression" };
  const target = ts[0] ?? root;
  // Context-free: the target is the whole expression and everything inside it is `?`.
  const whole = ts.length === 0 || root.k === "target";
  const freeInside = children(target).every((c) => c.k === "any");
  const unique = !(whole && freeInside);
  const def = (name: string) => defs.find((d) => d.id === name);
  const base: AtSpec = { value: "", args: [], ...(at.shift ? { shift: at.shift } : {}), ...(at.by !== undefined ? { by: at.by } : {}), ...(at.ordinal !== undefined ? { ordinal: at.ordinal } : {}) };

  switch (target.k) {
    case "call": {
      const d = def(target.name);
      if (!d?.methods.length) return { reason: `${target.name}(...) is not a defined method` };
      if (d.methods.length > 1) return { reason: `${target.name} names several methods` };
      return { at: { ...base, value: "INVOKE", target: sel(d.methods[0], parse) }, unique };
    }
    case "id":
    case "member": {
      const d = def(target.name);
      if (target.k === "id" && d?.local) return { at: { ...base, value: "LOAD", local: d.local }, unique };
      if (!d?.fields.length) return { reason: `${target.name} is not a defined field` };
      if (d.fields.length > 1) return { reason: `${target.name} names several fields` };
      return { at: { ...base, value: "FIELD", target: sel(d.fields[0], parse), opcode: target.k === "member" ? 180 : 178 }, unique };
    }
    case "assign": {
      const to = target.to;
      if (to.k !== "member" && to.k !== "id") return { reason: "assignment to something other than a field" };
      const d = def(to.name);
      if (to.k === "id" && d?.local) return { at: { ...base, value: "STORE", local: d.local }, unique: !(whole && target.value.k === "any") };
      if (!d?.fields.length || d.fields.length > 1) return { reason: `${to.name} is not one defined field` };
      // The assigned value and receiver are context unless they are `?`.
      const free = whole && target.value.k === "any" && (to.k === "id" || to.recv.k === "any");
      return { at: { ...base, value: "FIELD", target: sel(d.fields[0], parse), opcode: to.k === "member" ? 181 : 179 }, unique: !free };
    }
    case "new": {
      if (target.array) return { reason: "array creation" };
      const d = def(target.type);
      if (!d?.types.length || d.types.length > 1) return { reason: `${target.type} is not one defined type` };
      return { at: { ...base, value: "NEW", target: sel(d.types[0], parse) }, unique };
    }
    case "lit": {
      const arg =
        target.type === "int" ? `intValue=${target.value}` : target.type === "long" ? `longValue=${target.value}` : target.type === "float" ? `floatValue=${target.value}` : target.type === "double" ? `doubleValue=${target.value}` : target.type === "string" ? `stringValue=${target.value}` : null;
      if (!arg) return { reason: `${target.type} literal` };
      return { at: { ...base, value: "CONSTANT", args: [arg] }, unique };
    }
    case "any": {
      // The wildcard's parent (past the @(...) marker): a call's argument or a returned value.
      let p = parentOf(root, target);
      let me: Node = target;
      if (p?.k === "target") {
        me = p;
        p = parentOf(root, p);
      }
      if (kind === "modifyExpressionValue" && p?.k === "call") {
        const d = def(p.name);
        if (d?.methods.length === 1) {
          const index = p.args.indexOf(me);
          const free = root === p && children(p).every((c) => c === me || c.k === "any");
          return { at: { ...base, value: "INVOKE", target: sel(d.methods[0], parse) }, unique: !free, convert: { kind: "modifyArg", index } };
        }
      }
      if (kind === "modifyExpressionValue" && p?.k === "stmt" && p.op === "return" && root === p) return { at: { ...base, value: "RETURN" }, unique: false, convert: { kind: "modifyReturnValue" } };
      return { reason: "targets a wildcard" };
    }
    default:
      return { reason: `targets a ${target.k === "bin" ? `"${target.op}" operation` : target.k}` };
  }
}
