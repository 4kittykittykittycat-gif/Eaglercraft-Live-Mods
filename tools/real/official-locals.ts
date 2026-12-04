/**
 * The official (Mojang) bytecode's local variables at a hook site, from its LocalVariableTable.
 *
 * Mods name locals as the official classes have them (@Local(index/ordinal), @ModifyVariable index,
 * locals capture). This client compiles Eaglercraft's patched sources instead, where a method can have
 * extra locals (eaglerPerfEnabled...) and different slots. decl-from-refs records the official locals in
 * scope at each site (by name) so the build and the runtime can line the two up by name.
 */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { RawClass } from "../../src/hookgen/rawclass.ts";
import { frameLocals, instructions, insnLength, localAccess, localVariables, readCode, slotsOf, type LocalVar } from "../../src/hookgen/code.ts";

export interface OfficialLocal {
  slot: number;
  /** "" for a compiler-made local with no name (a for-each loop's iterator), typed from the stack map frame. */
  name: string;
  desc: string;
  /** Which local of its type it is, in slot order (Mixin's @ModifyVariable/@Local ordinal). */
  ordinal?: number;
}

const cache = new Map<string, RawClass | null>();
function classOf(dir: string, name: string): RawClass | null {
  if (!cache.has(name)) {
    const f = join(dir, `${name}.class`);
    cache.set(name, existsSync(f) ? RawClass.read(new Uint8Array(readFileSync(f))) : null);
  }
  return cache.get(name)!;
}

/**
 * Locals in scope at the site, in slot order (method arguments excluded), or null when the official
 * class, method or site isn't found or has no local variable table.
 *   at: INVOKE/FIELD/NEW (target, ordinal) or STORE/LOAD (slot, ordinal of that store/load).
 */
export function officialLocalsAt(dir: string, owner: string, method: string, site: { at: string; target?: string; ordinal?: number; slot?: number; fieldOp?: "get" | "put" }): OfficialLocal[] | null {
  const c = classOf(dir, owner);
  if (!c) return null;
  const paren = method.indexOf("(");
  const name = paren < 0 ? method : method.slice(0, paren);
  const desc = paren < 0 ? null : method.slice(paren);
  const ms = c.methods.filter((m) => c.memberName(m) === name && (!desc || c.memberDesc(m) === desc));
  if (ms.length !== 1) return null;
  const m = ms[0];
  const codeAttr = m.attrs.find((a) => a.name === "Code");
  if (!codeAttr) return null;
  const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
  const lvt: LocalVar[] = localVariables(code, (i) => c.cp.utf8(i));
  if (!lvt.length) return null;
  const bytes = code.code;
  const u2 = (pc: number) => (bytes[pc] << 8) | bytes[pc + 1];
  const pcs = instructions(bytes);
  let pc = -1;
  let seen = 0;
  const want = site.ordinal ?? 0;
  for (const p of pcs) {
    const op = bytes[p];
    let hit = false;
    if (site.at === "INVOKE" && op >= 0xb6 && op <= 0xb9 && site.target) {
      const r = c.cp.memberRef(u2(p + 1));
      hit = site.target === `L${r.owner};${r.name}${r.desc}`;
    } else if (site.at === "FIELD" && op >= 0xb2 && op <= 0xb5 && site.target) {
      const r = c.cp.memberRef(u2(p + 1));
      const get = op === 0xb2 || op === 0xb4;
      hit = site.target === `L${r.owner};${r.name}:${r.desc}` && (!site.fieldOp || (site.fieldOp === "get") === get);
    } else if (site.at === "NEW" && op === 0xbb && site.target) {
      const cls = c.cp.className(u2(p + 1));
      hit = site.target.startsWith(`L${cls};`);
    } else if ((site.at === "STORE" || site.at === "LOAD") && site.slot !== undefined) {
      const a = localAccess(bytes, p);
      hit = !!a && a.store === (site.at === "STORE") && a.slot === site.slot;
    }
    if (hit && seen++ === want) {
      pc = site.at === "STORE" ? p + insnLength(bytes, p) : p;
      break;
    }
  }
  if (pc < 0) return null;
  const isStatic = (m.access & 0x0008) !== 0;
  let firstLocal = isStatic ? 0 : 1;
  const sig = c.memberDesc(m);
  for (const t of sig.slice(1, sig.indexOf(")")).match(/\[*(?:L[^;]+;|[ZBCSIFJD])/g) ?? []) firstLocal += t === "J" || t === "D" ? 2 : 1;
  const bySlot = new Map<number, OfficialLocal>();
  for (const v of lvt) if (v.slot >= firstLocal && v.start <= pc && pc < v.start + v.length && !bySlot.has(v.slot)) bySlot.set(v.slot, { slot: v.slot, name: v.name, desc: v.desc });
  // Unnamed locals (as the build's hookgen and Mixin see them): from the last stack map frame, when
  // nothing was stored to that slot since.
  const init: (string | null)[] = isStatic ? [] : [`L${owner};`];
  for (const t of sig.slice(1, sig.indexOf(")")).match(/\[*(?:L[^;]+;|[ZBCSIFJD])/g) ?? []) init.push(t === "Z" || t === "B" || t === "C" || t === "S" ? "I" : t);
  const fr = frameLocals(code, (i) => c.cp.className(i), init).filter((f) => f.offset <= pc).at(-1);
  if (fr) {
    const stored = new Set<number>();
    for (const q of pcs) {
      if (q < fr.offset || q >= pc) continue;
      const acc = localAccess(bytes, q);
      if (acc?.store) {
        stored.add(acc.slot);
        if (acc.kind === "J" || acc.kind === "D") stored.add(acc.slot + 1);
      }
    }
    for (const [slot, d] of slotsOf(fr.locals)) {
      if (slot < firstLocal || bySlot.has(slot) || stored.has(slot)) continue;
      if ([...bySlot.values()].some((l) => (l.desc === "J" || l.desc === "D") && l.slot + 1 === slot)) continue;
      bySlot.set(slot, { slot, name: "", desc: d });
    }
  }
  return [...bySlot.values()].sort((a, b) => a.slot - b.slot);
}

/**
 * STORE/LOAD named by type (and @ModifyVariable ordinal) or slot: the official local's name, found as
 * the build does it (hookgen findLocalSite) but on the official method.
 */
export function officialLocalName(dir: string, owner: string, method: string, at: "STORE" | "LOAD", spec: { slot: number; desc: string; name?: string }, lord: number | undefined, ordinal: number): OfficialLocal | null {
  const c = classOf(dir, owner);
  if (!c) return null;
  const paren = method.indexOf("(");
  const name = paren < 0 ? method : method.slice(0, paren);
  const desc = paren < 0 ? null : method.slice(paren);
  const ms = c.methods.filter((m) => c.memberName(m) === name && (!desc || c.memberDesc(m) === desc));
  if (ms.length !== 1) return null;
  const codeAttr = ms[0].attrs.find((a) => a.name === "Code");
  if (!codeAttr) return null;
  const code = readCode(codeAttr.data, (r) => c.readAttrs(r));
  const lvt = localVariables(code, (i) => c.cp.utf8(i));
  if (!lvt.length) return null;
  const kindOf = (d: string) => (d === "J" || d === "F" || d === "D" ? d : d.length === 1 ? "I" : "A");
  const store = at === "STORE";
  let seen = 0;
  for (const pc of instructions(code.code)) {
    const a = localAccess(code.code, pc);
    if (!a || a.store !== store || a.kind !== kindOf(spec.desc)) continue;
    const where = store ? pc + insnLength(code.code, pc) : pc;
    const inScope = lvt.filter((v) => v.start <= where && where < v.start + v.length);
    const v = inScope.find((x) => x.slot === a.slot);
    if (!v) continue;
    const ofType = inScope.filter((x) => x.desc === v.desc).sort((x, y) => x.slot - y.slot);
    if (spec.name) {
      if (v.name !== spec.name) continue;
    } else if (spec.slot >= 0) {
      if (a.slot !== spec.slot) continue;
    } else {
      if (v.desc !== spec.desc) continue;
      if (lord !== undefined ? ofType[lord]?.slot !== a.slot : ofType.length !== 1) continue;
    }
    if (seen++ === ordinal) return { slot: v.slot, name: v.name, desc: v.desc, ordinal: ofType.indexOf(v) };
  }
  return null;
}
