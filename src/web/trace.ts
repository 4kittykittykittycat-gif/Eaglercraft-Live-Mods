/**
 * The last calls that crossed between the game and the mods (hooks fired, bridge calls, peer calls),
 * kept in a small ring so the first page error (a Wasm trap: `illegal cast`, `unreachable`...) can be
 * pinned on a call (HANDOFF §8.1). Recording stores references to existing strings and numbers only;
 * text is built when the ring is dumped.
 */
export class CallTrace {
  private readonly what: string[];
  private readonly id: unknown[];
  private readonly result: string[];
  private readonly t: number[];
  private n = 0;
  private dumped = false;

  constructor(readonly size = 40) {
    this.what = new Array(size).fill("");
    this.id = new Array(size).fill(0);
    this.result = new Array(size).fill("");
    this.t = new Array(size).fill(0);
  }

  /** Records a call; returns its slot so the result kind can be added when it returns. */
  enter(what: string, id: unknown): number {
    const i = this.n++ % this.size;
    this.what[i] = what;
    this.id[i] = id;
    this.result[i] = "…";
    this.t[i] = typeof performance !== "undefined" ? performance.now() : 0;
    return i;
  }

  /** The kind of value the call gave back to its caller ("number", "object"... or "threw"). */
  leave(slot: number, result: string): void {
    this.result[slot] = result;
  }

  /** Wraps fn so every call is recorded. */
  wrap<A extends unknown[], R>(what: string, id: unknown, fn: (...a: A) => R): (...a: A) => R {
    return (...a: A) => {
      const s = this.enter(what, id);
      try {
        const r = fn(...a);
        this.leave(s, r === null ? "null" : typeof r);
        return r;
      } catch (e) {
        this.leave(s, "threw");
        throw e;
      }
    };
  }

  /** Oldest first: "t=12345.6 fireArg 42 -> number". "…" means the call never returned. */
  lines(): string[] {
    const out: string[] = [];
    const count = Math.min(this.n, this.size);
    for (let k = this.n - count; k < this.n; k++) {
      const i = k % this.size;
      out.push(`t=${this.t[i].toFixed(1)} ${this.what[i]} ${String(this.id[i])} -> ${this.result[i]}`);
    }
    return out;
  }

  /** The lines, once (later errors are the cascade): null after the first dump. */
  dumpOnce(): string[] | null {
    if (this.dumped) return null;
    this.dumped = true;
    return this.lines();
  }
}
