/**
 * Small subset of Fabric-style version predicates, enough to check `depends.minecraft`.
 * Supported: "*", exact ("26.2", "26.2.x"), >=, <=, >, <, =, ~ (same minor), ^ (same major),
 * space-separated terms (AND), and arrays of strings (OR).
 * Returns null when a predicate can't be evaluated, so callers can report "unknown" instead of guessing.
 * UNVERIFIED: exact parity with Fabric Loader's own predicate parser on edge cases.
 */

type Cmp = -1 | 0 | 1;

function parts(v: string): { nums: number[]; pre: boolean } | null {
  const [core, pre] = v.split("-", 2);
  const nums = core.split(".").map((x) => (/^\d+$/.test(x) ? Number(x) : NaN));
  if (nums.some(Number.isNaN)) return null;
  return { nums, pre: pre !== undefined };
}

export function compareVersions(a: string, b: string): Cmp | null {
  const pa = parts(a);
  const pb = parts(b);
  if (!pa || !pb) return null;
  const n = Math.max(pa.nums.length, pb.nums.length);
  for (let i = 0; i < n; i++) {
    const x = pa.nums[i] ?? 0;
    const y = pb.nums[i] ?? 0;
    if (x !== y) return x < y ? -1 : 1;
  }
  if (pa.pre !== pb.pre) return pa.pre ? -1 : 1; // 26.2-rc1 < 26.2
  return 0;
}

function term(version: string, t: string): boolean | null {
  if (t === "*" || t === "") return true;
  const m = /^(>=|<=|>|<|=|~|\^)?(.+)$/.exec(t);
  if (!m) return null;
  const [, op = "=", rhs] = m;
  if (/(^|\.)[xX*](\.|$)/.test(rhs)) {
    // wildcard such as 26.2.x : every given numeric component must match
    if (op !== "=") return null;
    const want = rhs.split(".");
    const have = version.split("-")[0].split(".");
    return want.every((w, i) => /^[xX*]$/.test(w) || (have[i] ?? "0") === w);
  }
  const c = compareVersions(version, rhs);
  if (c === null) return null;
  switch (op) {
    case "=":
      return c === 0;
    case ">=":
      return c >= 0;
    case "<=":
      return c <= 0;
    case ">":
      return c > 0;
    case "<":
      return c < 0;
    case "~":
    case "^": {
      if (c < 0) return false;
      const r = parts(rhs)!.nums;
      const v = parts(version)!.nums;
      return op === "^" ? v[0] === r[0] : v[0] === r[0] && (v[1] ?? 0) === (r[1] ?? 0);
    }
  }
  return null;
}

/** OR over the list, AND over space-separated terms in each string. */
export function satisfies(version: string, predicates: string[]): boolean | null {
  if (predicates.length === 0) return true;
  let unknown = false;
  for (const p of predicates) {
    let all = true;
    for (const t of p.trim().split(/\s+/)) {
      const r = term(version, t);
      if (r === null) {
        unknown = true;
        all = false;
        break;
      }
      if (!r) {
        all = false;
        break;
      }
    }
    if (all) return true;
  }
  return unknown ? null : false;
}
