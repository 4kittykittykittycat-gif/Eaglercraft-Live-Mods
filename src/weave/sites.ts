/**
 * Live weaving B3 (docs/TASKS-90.md): hook sites made in a game method's bytecode at run time. Each site
 * is a WEAVE action calling the same runtime entry points the build's compiled hooks call
 * (ModRuntime.fire...), so every injector's semantics (priorities, cancels, @Local, @Share, wraps) come
 * from the runtime as they do for compiled hooks: the weaver only places the sites.
 */
import type { ExceptionHandler, Member } from "../classfile.ts";
import { parseMethodDesc } from "../runtime/values.ts";
import { CodeEditor, decode, weaveInsn, type WeaveAction } from "./code.ts";

export interface FireApi {
  fire(hookId: number, self: unknown, args: unknown[], ret?: unknown): { cancel: boolean; value: unknown };
}

export interface HeadReturnSite {
  id: number;
  at: "HEAD" | "RETURN" | "TAIL";
}

const RETURNS = new Set([0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1]);
const wide = (d: string) => d === "J" || d === "D";

/** The method's arguments from its locals (longs and doubles take two slots). */
export function argsOf(locals: unknown[], desc: string, isStatic: boolean): unknown[] {
  const out: unknown[] = [];
  let slot = isStatic ? 0 : 1;
  for (const p of parseMethodDesc(desc).params) {
    out.push(locals[slot]);
    slot += wide(p) ? 2 : 1;
  }
  return out;
}

/**
 * Weaves HEAD / RETURN / TAIL sites into a method. HEAD runs before the first instruction (a cancel
 * returns the cancel value); RETURN before every return, TAIL before the last one (the handlers see the
 * return value and may change it: CallbackInfoReturnable.setReturnValue, @ModifyReturnValue).
 */
export function weaveHeadReturn(m: Member, isStatic: boolean, sites: HeadReturnSite[], api: FireApi): { bytes: Uint8Array; handlers: ExceptionHandler[]; actions: WeaveAction[] } {
  if (!m.code) throw new Error(`weave: ${m.name} has no code`);
  const ret = parseMethodDesc(m.desc).ret;
  const ed = new CodeEditor(m.code.bytes, m.code.handlers);
  const actions: WeaveAction[] = [];
  const insns = decode(m.code.bytes);
  const returns = insns.filter((x) => RETURNS.has(x.op));
  for (const s of sites) {
    if (s.at === "HEAD") {
      actions.push((f) => {
        const r = api.fire(s.id, isStatic ? null : f.locals[0], argsOf(f.locals, m.desc, isStatic));
        if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.value };
      });
      ed.insertBefore(0, weaveInsn(actions.length - 1));
      continue;
    }
    for (const x of s.at === "TAIL" ? returns.slice(-1) : returns) {
      actions.push((f) => {
        const top = ret === "V" ? -1 : f.stack.length - (wide(ret) ? 2 : 1);
        const value = top < 0 ? undefined : f.stack[top];
        const r = api.fire(s.id, isStatic ? null : f.locals[0], argsOf(f.locals, m.desc, isStatic), value);
        if (top >= 0 && r.value !== undefined) f.stack[top] = r.value;
        if (r.cancel) return { ret: true, value: ret === "V" ? undefined : r.value };
      });
      ed.insertBefore(x.pc, weaveInsn(actions.length - 1));
    }
  }
  const out = ed.build();
  return { bytes: out.bytes, handlers: out.handlers, actions };
}
