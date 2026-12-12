/**
 * More of the Java class library, from what real mods call (api-check's "java library calls not found",
 * run 47380750061): plain value classes and helpers that need no threads, files or network.
 *
 *   java.math.BigDecimal                 exact decimals (unscaled BigInt + scale), rounding modes
 *   java.lang.ref.Weak/Soft/PhantomReference   strong holders (no GC hooks here: get() keeps answering)
 *   java.util.concurrent.TimeUnit        conversions
 *   java.util.Date / TimeZone / Calendar / java.text.SimpleDateFormat   wall-clock dates (fixed zones
 *                                        and the browser's zones through Intl)
 *   java.security.MessageDigest          MD5, SHA-1, SHA-256 (synchronous, in TypeScript)
 *   java.nio.ByteBuffer / ByteOrder      heap buffers over a byte[]
 *   java.awt.Color                       the colour value class (no drawing)
 *   java.util.BitSet                     bit sets (Entity Culling's occlusion culling)
 *   java.util.Base64                     basic, URL and MIME encoders/decoders
 *   Runtime.getRuntime()                 processors and memory figures; exec/exit/halt/load stay blocked
 *                                        (classlib.ts BLOCKED_MEMBERS)
 *   CountDownLatch / Semaphore           one thread: a wait that could only end by another thread stops
 *                                        there (InterruptedException), as other waits here
 *
 * Written from the Java SE API documentation (behaviour, formats, constants); no JDK sources.
 */
import { JArray, JBox } from "./values.ts";
import type { VM } from "./classlib.ts";
import { blockForever } from "./threads.ts";

export const NOT_EXTRA = Symbol("not extra");

// ---------------------------------------------------------------------------------------------
// BigDecimal

export class JBigDecimal {
  constructor(
    readonly u: bigint,
    readonly s: number,
  ) {}
}
const BD = "java/math/BigDecimal";
const pow10 = (n: number): bigint => 10n ** BigInt(n);

function bdParse(text: string, vm: VM): JBigDecimal {
  const m = /^([+-]?)(\d*)(?:\.(\d*))?(?:[eE]([+-]?\d+))?$/.exec(text.trim());
  if (!m || (m[2] === "" && (m[3] ?? "") === "")) vm.throwJava("java/lang/NumberFormatException", `Character array is missing "exponent" mark 'e' or 'E'.`);
  const frac = m![3] ?? "";
  const u = BigInt(`${m![1] === "-" ? "-" : ""}${(m![2] || "0") + frac}`);
  return new JBigDecimal(u, frac.length - Number(m![4] ?? 0));
}

/** Java's Double.toString digits (shortest round-trip), as BigDecimal.valueOf(double) uses them. */
function bdOfDouble(d: number, vm: VM): JBigDecimal {
  if (!Number.isFinite(d)) vm.throwJava("java/lang/NumberFormatException", "Infinite or NaN");
  const s = String(d);
  const r = bdParse(s, vm);
  // Double.toString always shows one fractional digit ("1.0", "100.0"): scale at least 1.
  return r.s < 1 && !/[eE]/.test(s) ? new JBigDecimal(r.u * pow10(1 - r.s), 1) : r;
}

function bdRescale(x: JBigDecimal, s: number): bigint {
  return s >= x.s ? x.u * pow10(s - x.s) : x.u / pow10(x.s - s);
}

/** q = n / d rounded by a RoundingMode name. */
function divRound(n: bigint, d: bigint, mode: string, vm: VM): bigint {
  if (d === 0n) vm.throwJava("java/lang/ArithmeticException", "Division by zero");
  if (d < 0n) {
    n = -n;
    d = -d;
  }
  const q = n / d;
  const r = n % d;
  if (r === 0n) return q;
  const sign = n < 0n ? -1n : 1n;
  const twice = (r < 0n ? -r : r) * 2n;
  const away = q + sign;
  switch (mode) {
    case "UP":
      return away;
    case "DOWN":
      return q;
    case "CEILING":
      return sign > 0n ? away : q;
    case "FLOOR":
      return sign < 0n ? away : q;
    case "HALF_UP":
      return twice >= d ? away : q;
    case "HALF_DOWN":
      return twice > d ? away : q;
    case "HALF_EVEN":
      return twice > d || (twice === d && (q & 1n) !== 0n) ? away : q;
    default:
      return vm.throwJava("java/lang/ArithmeticException", "Rounding necessary");
  }
}

function bdSetScale(x: JBigDecimal, s: number, mode: string, vm: VM): JBigDecimal {
  if (s >= x.s) return new JBigDecimal(x.u * pow10(s - x.s), s);
  return new JBigDecimal(divRound(x.u, pow10(x.s - s), mode, vm), s);
}

function bdCompare(a: JBigDecimal, b: JBigDecimal): number {
  const s = Math.max(a.s, b.s);
  const x = bdRescale(a, s), y = bdRescale(b, s);
  return x < y ? -1 : x > y ? 1 : 0;
}

function bdPlain(x: JBigDecimal): string {
  const neg = x.u < 0n;
  let digits = (neg ? -x.u : x.u).toString();
  if (x.s <= 0) return (neg ? "-" : "") + digits + "0".repeat(-x.s);
  if (digits.length <= x.s) digits = "0".repeat(x.s - digits.length + 1) + digits;
  return `${neg ? "-" : ""}${digits.slice(0, digits.length - x.s)}.${digits.slice(digits.length - x.s)}`;
}

/** BigDecimal.toString: plain unless the scale is negative or the exponent is below -6 (scientific). */
function bdString(x: JBigDecimal): string {
  const neg = x.u < 0n;
  const digits = (neg ? -x.u : x.u).toString();
  const adjusted = -x.s + (digits.length - 1);
  if (x.s >= 0 && adjusted >= -6) return bdPlain(x);
  const mant = digits.length > 1 ? `${digits[0]}.${digits.slice(1)}` : digits;
  return `${neg ? "-" : ""}${mant}E${adjusted >= 0 ? "+" : ""}${adjusted}`;
}

function bdStrip(x: JBigDecimal): JBigDecimal {
  if (x.u === 0n) return new JBigDecimal(0n, 0);
  let u = x.u, s = x.s;
  while (u % 10n === 0n) {
    u /= 10n;
    s--;
  }
  return new JBigDecimal(u, s);
}

function bdArg(v: unknown, vm: VM): JBigDecimal {
  if (v instanceof JBigDecimal) return v;
  if (v === null || v === undefined) vm.throwJava("java/lang/NullPointerException", null);
  return vm.throwJava("java/lang/ClassCastException", "not a BigDecimal");
}

function bdMethod(x: JBigDecimal, key: string, a: unknown[], vm: VM): unknown {
  const mode = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? ["UP", "DOWN", "CEILING", "FLOOR", "HALF_UP", "HALF_DOWN", "HALF_EVEN", "UNNECESSARY"][v] ?? "UNNECESSARY" : String(v));
  switch (key) {
    case "setScale(ILjava/math/RoundingMode;)Ljava/math/BigDecimal;":
    case "setScale(II)Ljava/math/BigDecimal;":
      return bdSetScale(x, a[0] as number, mode(a[1]), vm);
    case "setScale(I)Ljava/math/BigDecimal;":
      return bdSetScale(x, a[0] as number, "UNNECESSARY", vm);
    case "add(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;":
    case "subtract(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;": {
      const y = bdArg(a[0], vm);
      const s = Math.max(x.s, y.s);
      const r = key.startsWith("add") ? bdRescale(x, s) + bdRescale(y, s) : bdRescale(x, s) - bdRescale(y, s);
      return new JBigDecimal(r, s);
    }
    case "multiply(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;": {
      const y = bdArg(a[0], vm);
      return new JBigDecimal(x.u * y.u, x.s + y.s);
    }
    case "divide(Ljava/math/BigDecimal;ILjava/math/RoundingMode;)Ljava/math/BigDecimal;":
    case "divide(Ljava/math/BigDecimal;II)Ljava/math/BigDecimal;": {
      const y = bdArg(a[0], vm);
      const s = a[1] as number;
      // x/y at scale s: (x.u * 10^(s - x.s + y.s)) / y.u
      const shift = s - x.s + y.s;
      const n = shift >= 0 ? x.u * pow10(shift) : x.u;
      const d = shift >= 0 ? y.u : y.u * pow10(-shift);
      return new JBigDecimal(divRound(n, d, mode(a[2]), vm), s);
    }
    case "divide(Ljava/math/BigDecimal;Ljava/math/RoundingMode;)Ljava/math/BigDecimal;":
    case "divide(Ljava/math/BigDecimal;I)Ljava/math/BigDecimal;":
      return bdMethod(x, "divide(Ljava/math/BigDecimal;ILjava/math/RoundingMode;)Ljava/math/BigDecimal;", [a[0], x.s, a[1]], vm);
    case "divide(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;": {
      // Exact quotient or ArithmeticException (non-terminating), as the JDK.
      const y = bdArg(a[0], vm);
      if (y.u === 0n) vm.throwJava("java/lang/ArithmeticException", "Division by zero");
      for (let s = Math.max(x.s - y.s, 0); s <= Math.max(x.s - y.s, 0) + 32; s++) {
        const shift = s - x.s + y.s;
        const n = shift >= 0 ? x.u * pow10(shift) : x.u;
        const d = shift >= 0 ? y.u : y.u * pow10(-shift);
        if (n % d === 0n) return new JBigDecimal(n / d, s);
      }
      return vm.throwJava("java/lang/ArithmeticException", "Non-terminating decimal expansion; no exact representable decimal result.");
    }
    case "movePointRight(I)Ljava/math/BigDecimal;":
    case "movePointLeft(I)Ljava/math/BigDecimal;":
    case "scaleByPowerOfTen(I)Ljava/math/BigDecimal;": {
      const n = (a[0] as number) * (key.startsWith("movePointLeft") ? -1 : 1);
      const s = x.s - n;
      // movePoint* keeps a scale of at least 0; scaleByPowerOfTen keeps the exact scale.
      return key.startsWith("movePoint") && s < 0 ? new JBigDecimal(x.u * pow10(-s), 0) : new JBigDecimal(x.u, s);
    }
    case "remainder(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;": {
      const y = bdArg(a[0], vm);
      if (y.u === 0n) vm.throwJava("java/lang/ArithmeticException", "Division by zero");
      const s = Math.max(x.s, y.s);
      return new JBigDecimal(bdRescale(x, s) % bdRescale(y, s), s);
    }
    case "pow(I)Ljava/math/BigDecimal;": {
      const n = a[0] as number;
      if (n < 0 || n > 999999999) vm.throwJava("java/lang/ArithmeticException", "Invalid operation");
      return new JBigDecimal(x.u ** BigInt(n), x.s * n);
    }
    case "negate()Ljava/math/BigDecimal;":
      return new JBigDecimal(-x.u, x.s);
    case "abs()Ljava/math/BigDecimal;":
      return x.u < 0n ? new JBigDecimal(-x.u, x.s) : x;
    case "signum()I":
      return x.u < 0n ? -1 : x.u > 0n ? 1 : 0;
    case "scale()I":
      return x.s;
    case "precision()I":
      return x.u === 0n ? 1 : (x.u < 0n ? -x.u : x.u).toString().length;
    case "unscaledValue()Ljava/math/BigInteger;":
      return NOT_EXTRA;
    case "compareTo(Ljava/math/BigDecimal;)I":
    case "compareTo(Ljava/lang/Object;)I":
      return bdCompare(x, bdArg(a[0], vm));
    case "max(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;":
      return bdCompare(x, bdArg(a[0], vm)) >= 0 ? x : a[0];
    case "min(Ljava/math/BigDecimal;)Ljava/math/BigDecimal;":
      return bdCompare(x, bdArg(a[0], vm)) <= 0 ? x : a[0];
    case "doubleValue()D":
      return Number(bdString(x));
    case "floatValue()F":
      return Math.fround(Number(bdString(x)));
    case "intValue()I":
      return Number(BigInt.asIntN(32, bdRescale(x, 0)));
    case "longValue()J":
      return BigInt.asIntN(64, bdRescale(x, 0));
    case "longValueExact()J":
    case "intValueExact()I": {
      const whole = bdRescale(x, 0);
      if (x.s > 0 && whole * 10n ** BigInt(x.s) !== x.u) vm.throwJava("java/lang/ArithmeticException", "Rounding necessary");
      const lim = key === "longValueExact()J" ? 63n : 31n;
      if (whole >= 1n << lim || whole < -(1n << lim)) vm.throwJava("java/lang/ArithmeticException", "Overflow");
      return key === "longValueExact()J" ? whole : Number(whole);
    }
    case "toString()Ljava/lang/String;":
      return bdString(x);
    case "toPlainString()Ljava/lang/String;":
      return bdPlain(x);
    case "stripTrailingZeros()Ljava/math/BigDecimal;":
      return bdStrip(x);
    case "equals(Ljava/lang/Object;)Z":
      return a[0] instanceof JBigDecimal && a[0].u === x.u && a[0].s === x.s ? 1 : 0;
    case "hashCode()I":
      return (31 * Number(BigInt.asIntN(32, x.u)) + x.s) | 0;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// References, TimeUnit

export class JRef {
  constructor(
    readonly kind: "Weak" | "Soft" | "Phantom",
    public v: unknown,
  ) {}
}

export class JTimeUnit {
  constructor(
    readonly name: string,
    readonly ordinal: number,
    readonly nanos: bigint,
  ) {}
}
const TIME_UNITS: JTimeUnit[] = (
  [
    ["NANOSECONDS", 1n],
    ["MICROSECONDS", 1000n],
    ["MILLISECONDS", 1000000n],
    ["SECONDS", 1000000000n],
    ["MINUTES", 60000000000n],
    ["HOURS", 3600000000000n],
    ["DAYS", 86400000000000n],
  ] as const
).map(([n, v], i) => new JTimeUnit(n, i, v));
const sat = (v: bigint) => (v > 0x7fffffffffffffffn ? 0x7fffffffffffffffn : v < -0x8000000000000000n ? -0x8000000000000000n : v);
function timeUnitMethod(t: JTimeUnit, name: string, a: unknown[]): unknown {
  const to = (target: bigint) => sat((BigInt(a[0] as bigint) * t.nanos) / target);
  switch (name) {
    case "toNanos":
      return to(1n);
    case "toMicros":
      return to(1000n);
    case "toMillis":
      return to(1000000n);
    case "toSeconds":
      return to(1000000000n);
    case "toMinutes":
      return to(60000000000n);
    case "toHours":
      return to(3600000000000n);
    case "toDays":
      return to(86400000000000n);
    case "convert":
      return a[1] instanceof JTimeUnit ? sat((BigInt(a[0] as bigint) * a[1].nanos) / t.nanos) : NOT_EXTRA;
    case "name":
    case "toString":
      return t.name;
    case "ordinal":
      return t.ordinal;
    case "hashCode":
      return t.ordinal + 1;
    case "equals":
      return a[0] === t ? 1 : 0;
    case "compareTo":
      return a[0] instanceof JTimeUnit ? t.ordinal - a[0].ordinal : NOT_EXTRA;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// Date, TimeZone, Calendar, SimpleDateFormat

export class JDate {
  constructor(public ms: number) {}
}
export class JTimeZone {
  /** fixed: a constant offset in minutes (UTC, GMT+2...); null: an IANA zone through Intl (or the browser's own). */
  constructor(
    readonly id: string,
    readonly fixed: number | null,
  ) {}
}
export class JCalendar {
  constructor(
    public ms: number,
    public tz: JTimeZone,
  ) {}
}
export class JSimpleDateFormat {
  constructor(
    readonly pattern: string,
    public tz: JTimeZone,
  ) {}
}

const localZoneId = (): string => {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
};
function zoneOf(id: string): JTimeZone {
  if (id === "UTC" || id === "GMT" || id === "Z") return new JTimeZone(id, 0);
  const m = /^(?:GMT|UTC)([+-])(\d{1,2})(?::?(\d{2}))?$/.exec(id);
  if (m) return new JTimeZone(id, (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3] ?? 0)));
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: id });
    return new JTimeZone(id, null);
  } catch {
    // Java: an unknown ID is GMT.
    return new JTimeZone("GMT", 0);
  }
}
/** Offset from UTC in minutes at an instant. */
function offsetAt(tz: JTimeZone, ms: number): number {
  if (tz.fixed !== null) return tz.fixed;
  try {
    const parts = new Intl.DateTimeFormat("en-US", { timeZone: tz.id, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" }).formatToParts(new Date(ms));
    const g = (t: string) => Number(parts.find((p) => p.type === t)?.value ?? 0);
    const asUtc = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour") % 24, g("minute"), g("second"));
    return Math.round((asUtc - Math.floor(ms / 1000) * 1000) / 60000);
  } catch {
    return -new Date(ms).getTimezoneOffset();
  }
}
/** Wall-clock fields of an instant in a zone. */
function fieldsAt(tz: JTimeZone, ms: number) {
  const d = new Date(ms + offsetAt(tz, ms) * 60000);
  return { y: d.getUTCFullYear(), mo: d.getUTCMonth(), d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds(), dow: d.getUTCDay() };
}
function fromFields(tz: JTimeZone, f: { y: number; mo: number; d: number; h: number; mi: number; s: number; ms: number }): number {
  const guess = Date.UTC(f.y, f.mo, f.d, f.h, f.mi, f.s, f.ms);
  return guess - offsetAt(tz, guess - offsetAt(tz, guess) * 60000) * 60000;
}

const DAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const pad = (n: number, w: number) => String(Math.abs(n)).padStart(w, "0");

/** SimpleDateFormat letters (US English): G y Y M L d E u a H k K h m s S z Z X, 'quoted' text. */
function formatDate(pattern: string, ms: number, tz: JTimeZone): string {
  const f = fieldsAt(tz, ms);
  const off = offsetAt(tz, ms);
  let out = "";
  for (let i = 0; i < pattern.length; ) {
    const c = pattern[i];
    if (c === "'") {
      const j = pattern.indexOf("'", i + 1);
      if (j === i + 1) {
        out += "'";
        i += 2;
        continue;
      }
      out += pattern.slice(i + 1, j < 0 ? pattern.length : j);
      i = j < 0 ? pattern.length : j + 1;
      continue;
    }
    if (!/[A-Za-z]/.test(c)) {
      out += c;
      i++;
      continue;
    }
    let n = 1;
    while (pattern[i + n] === c) n++;
    i += n;
    const h12 = f.h % 12 === 0 ? 12 : f.h % 12;
    const zone = () => {
      const sign = off < 0 ? "-" : "+";
      return `${sign}${pad(Math.floor(Math.abs(off) / 60), 2)}${pad(Math.abs(off) % 60, 2)}`;
    };
    switch (c) {
      case "G":
        out += f.y > 0 ? "AD" : "BC";
        break;
      case "y":
      case "Y":
      case "u":
        if (c === "u") out += pad(f.dow === 0 ? 7 : f.dow, n);
        else out += n === 2 ? pad(f.y % 100, 2) : pad(f.y, n);
        break;
      case "M":
      case "L":
        out += n >= 4 ? MONTHS[f.mo] : n === 3 ? MONTHS[f.mo].slice(0, 3) : pad(f.mo + 1, n);
        break;
      case "d":
        out += pad(f.d, n);
        break;
      case "E":
        out += n >= 4 ? DAYS[f.dow] : DAYS[f.dow].slice(0, 3);
        break;
      case "a":
        out += f.h < 12 ? "AM" : "PM";
        break;
      case "H":
        out += pad(f.h, n);
        break;
      case "k":
        out += pad(f.h === 0 ? 24 : f.h, n);
        break;
      case "K":
        out += pad(f.h % 12, n);
        break;
      case "h":
        out += pad(h12, n);
        break;
      case "m":
        out += pad(f.mi, n);
        break;
      case "s":
        out += pad(f.s, n);
        break;
      case "S":
        out += pad(f.ms, n).slice(0, Math.max(n, 3));
        break;
      case "z":
        out += tz.fixed === 0 ? (tz.id === "UTC" ? "UTC" : "GMT") : `GMT${zone().slice(0, 3)}:${zone().slice(3)}`;
        break;
      case "Z":
        out += zone();
        break;
      case "X":
        out += off === 0 ? "Z" : n === 1 ? zone().slice(0, 3) : n === 2 ? zone() : `${zone().slice(0, 3)}:${zone().slice(3)}`;
        break;
      default:
        out += c.repeat(n);
    }
  }
  return out;
}

const CAL_FIELD: Record<number, string> = { 1: "y", 2: "mo", 5: "d", 11: "h", 12: "mi", 13: "s", 14: "ms" };

function calendarMethod(c: JCalendar, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "getTime()Ljava/util/Date;":
      return new JDate(c.ms);
    case "setTime(Ljava/util/Date;)V":
      c.ms = (a[0] as JDate).ms;
      return undefined;
    case "getTimeInMillis()J":
      return BigInt(c.ms);
    case "setTimeInMillis(J)V":
      c.ms = Number(a[0] as bigint);
      return undefined;
    case "getTimeZone()Ljava/util/TimeZone;":
      return c.tz;
    case "setTimeZone(Ljava/util/TimeZone;)V":
      c.tz = a[0] as JTimeZone;
      return undefined;
    case "get(I)I": {
      const f = fieldsAt(c.tz, c.ms);
      const field = a[0] as number;
      if (field === 7) return f.dow + 1; // DAY_OF_WEEK: SUNDAY = 1
      if (field === 10) return f.h % 12; // HOUR
      if (field === 9) return f.h < 12 ? 0 : 1; // AM_PM
      if (field === 6) return Math.floor((Date.UTC(f.y, f.mo, f.d) - Date.UTC(f.y, 0, 1)) / 86400000) + 1; // DAY_OF_YEAR
      if (field === 0) return f.y > 0 ? 1 : 0; // ERA
      if (field === 15) return offsetAt(c.tz, c.ms) * 60000; // ZONE_OFFSET
      const k = CAL_FIELD[field];
      return k ? (f as Record<string, number>)[k] : vm.throwJava("java/lang/IllegalArgumentException", `Calendar field ${field} isn't supported here`);
    }
    case "set(II)V":
    case "add(II)V": {
      const f = fieldsAt(c.tz, c.ms) as Record<string, number>;
      const field = a[0] as number;
      const k = field === 10 ? "h" : CAL_FIELD[field];
      if (!k) {
        if (field === 7 && key.startsWith("add")) {
          f.d += a[1] as number;
        } else return vm.throwJava("java/lang/IllegalArgumentException", `Calendar field ${field} isn't supported here`);
      } else f[k] = key.startsWith("add") ? f[k] + (a[1] as number) : (a[1] as number);
      c.ms = fromFields(c.tz, f as Parameters<typeof fromFields>[1]);
      return undefined;
    }
    case "set(III)V":
    case "set(IIIII)V":
    case "set(IIIIII)V": {
      const f = fieldsAt(c.tz, c.ms);
      const [y, mo, d, h, mi, s] = a as number[];
      c.ms = fromFields(c.tz, { y, mo, d, h: h ?? f.h, mi: mi ?? f.mi, s: s ?? f.s, ms: f.ms });
      return undefined;
    }
    case "before(Ljava/lang/Object;)Z":
      return a[0] instanceof JCalendar && c.ms < a[0].ms ? 1 : 0;
    case "after(Ljava/lang/Object;)Z":
      return a[0] instanceof JCalendar && c.ms > a[0].ms ? 1 : 0;
    case "clone()Ljava/lang/Object;":
      return new JCalendar(c.ms, c.tz);
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// MessageDigest: MD5, SHA-1, SHA-256

export class JDigest {
  bytes: number[] = [];
  constructor(readonly alg: "MD5" | "SHA-1" | "SHA-256") {}
}

const rotl = (x: number, n: number) => (x << n) | (x >>> (32 - n));
const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));

function md5(msg: number[]): number[] {
  const K = Array.from({ length: 64 }, (_, i) => Math.floor(Math.abs(Math.sin(i + 1)) * 2 ** 32) | 0);
  const R = [7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21];
  const bytes = [...msg, 0x80];
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bits = BigInt(msg.length) * 8n;
  for (let i = 0; i < 8; i++) bytes.push(Number((bits >> BigInt(8 * i)) & 0xffn));
  let [a0, b0, c0, d0] = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476];
  for (let o = 0; o < bytes.length; o += 64) {
    const M = Array.from({ length: 16 }, (_, i) => bytes[o + i * 4] | (bytes[o + i * 4 + 1] << 8) | (bytes[o + i * 4 + 2] << 16) | (bytes[o + i * 4 + 3] << 24));
    let [A, B, C, D] = [a0, b0, c0, d0];
    for (let i = 0; i < 64; i++) {
      let F: number, g: number;
      if (i < 16) [F, g] = [(B & C) | (~B & D), i];
      else if (i < 32) [F, g] = [(D & B) | (~D & C), (5 * i + 1) % 16];
      else if (i < 48) [F, g] = [B ^ C ^ D, (3 * i + 5) % 16];
      else [F, g] = [C ^ (B | ~D), (7 * i) % 16];
      const t = D;
      D = C;
      C = B;
      B = (B + rotl((A + F + K[i] + M[g]) | 0, R[i])) | 0;
      A = t;
    }
    a0 = (a0 + A) | 0;
    b0 = (b0 + B) | 0;
    c0 = (c0 + C) | 0;
    d0 = (d0 + D) | 0;
  }
  return [a0, b0, c0, d0].flatMap((w) => [w & 0xff, (w >>> 8) & 0xff, (w >>> 16) & 0xff, (w >>> 24) & 0xff]);
}

function padBE(msg: number[]): number[] {
  const bytes = [...msg, 0x80];
  while (bytes.length % 64 !== 56) bytes.push(0);
  const bits = BigInt(msg.length) * 8n;
  for (let i = 7; i >= 0; i--) bytes.push(Number((bits >> BigInt(8 * i)) & 0xffn));
  return bytes;
}
const words = (b: number[], o: number, n: number) => Array.from({ length: n }, (_, i) => (b[o + i * 4] << 24) | (b[o + i * 4 + 1] << 16) | (b[o + i * 4 + 2] << 8) | b[o + i * 4 + 3]);
const beBytes = (ws: number[]) => ws.flatMap((w) => [(w >>> 24) & 0xff, (w >>> 16) & 0xff, (w >>> 8) & 0xff, w & 0xff]);

function sha1(msg: number[]): number[] {
  const b = padBE(msg);
  let h = [0x67452301, 0xefcdab89 | 0, 0x98badcfe | 0, 0x10325476, 0xc3d2e1f0 | 0];
  for (let o = 0; o < b.length; o += 64) {
    const w = words(b, o, 16);
    for (let i = 16; i < 80; i++) w[i] = rotl(w[i - 3] ^ w[i - 8] ^ w[i - 14] ^ w[i - 16], 1);
    let [A, B, C, D, E] = h;
    for (let i = 0; i < 80; i++) {
      const [f, k] = i < 20 ? [(B & C) | (~B & D), 0x5a827999] : i < 40 ? [B ^ C ^ D, 0x6ed9eba1] : i < 60 ? [(B & C) | (B & D) | (C & D), 0x8f1bbcdc | 0] : [B ^ C ^ D, 0xca62c1d6 | 0];
      const t = (rotl(A, 5) + f + E + k + w[i]) | 0;
      E = D;
      D = C;
      C = rotl(B, 30);
      B = A;
      A = t;
    }
    h = [h[0] + A, h[1] + B, h[2] + C, h[3] + D, h[4] + E].map((x) => x | 0);
  }
  return beBytes(h);
}

const SHA256_K = [
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174, 0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152,
  0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967, 0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070, 0x19a4c116, 0x1e376c08,
  0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
].map((x) => x | 0);

function sha256(msg: number[]): number[] {
  const b = padBE(msg);
  let h = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19].map((x) => x | 0);
  for (let o = 0; o < b.length; o += 64) {
    const w = words(b, o, 16);
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let [A, B, C, D, E, F, G, H] = h;
    for (let i = 0; i < 64; i++) {
      const t1 = (H + (rotr(E, 6) ^ rotr(E, 11) ^ rotr(E, 25)) + ((E & F) ^ (~E & G)) + SHA256_K[i] + w[i]) | 0;
      const t2 = ((rotr(A, 2) ^ rotr(A, 13) ^ rotr(A, 22)) + ((A & B) ^ (A & C) ^ (B & C))) | 0;
      H = G;
      G = F;
      F = E;
      E = (D + t1) | 0;
      D = C;
      C = B;
      B = A;
      A = (t1 + t2) | 0;
    }
    h = [h[0] + A, h[1] + B, h[2] + C, h[3] + D, h[4] + E, h[5] + F, h[6] + G, h[7] + H].map((x) => x | 0);
  }
  return beBytes(h);
}

const byteArray = (bs: number[]) => new JArray("[B", Int8Array.from(bs, (x) => (x << 24) >> 24));
const bytesOf = (v: unknown, off = 0, len?: number): number[] => {
  const d = (v as JArray).data as Int8Array;
  return Array.from(d.subarray(off, len === undefined ? undefined : off + len), (x) => x & 0xff);
};

function digestMethod(m: JDigest, key: string, a: unknown[]): unknown {
  const finish = () => {
    const out = m.alg === "MD5" ? md5(m.bytes) : m.alg === "SHA-1" ? sha1(m.bytes) : sha256(m.bytes);
    m.bytes = [];
    return byteArray(out);
  };
  switch (key) {
    case "update([B)V":
      m.bytes.push(...bytesOf(a[0]));
      return undefined;
    case "update([BII)V":
      m.bytes.push(...bytesOf(a[0], a[1] as number, a[2] as number));
      return undefined;
    case "update(B)V":
      m.bytes.push((a[0] as number) & 0xff);
      return undefined;
    case "digest()[B":
      return finish();
    case "digest([B)[B":
      m.bytes.push(...bytesOf(a[0]));
      return finish();
    case "reset()V":
      m.bytes = [];
      return undefined;
    case "getAlgorithm()Ljava/lang/String;":
      return m.alg;
    case "getDigestLength()I":
      return m.alg === "MD5" ? 16 : m.alg === "SHA-1" ? 20 : 32;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// ByteBuffer (heap), ByteOrder

export class JByteBuffer {
  pos = 0;
  limit: number;
  mark = -1;
  little = false;
  constructor(readonly arr: JArray) {
    this.limit = (arr.data as Int8Array).length;
  }
  get view(): DataView {
    const d = this.arr.data as Int8Array;
    return new DataView(d.buffer, d.byteOffset, d.byteLength);
  }
}
export class JByteOrder {
  constructor(readonly little: boolean) {}
}
const BIG = new JByteOrder(false);
const LITTLE = new JByteOrder(true);

function byteBufferMethod(b: JByteBuffer, name: string, desc: string, a: unknown[], vm: VM): unknown {
  const cap = (b.arr.data as Int8Array).length;
  const take = (n: number, at?: number) => {
    const p = at ?? b.pos;
    if (p < 0 || p + n > (at === undefined ? b.limit : cap)) vm.throwJava(at === undefined ? "java/nio/BufferUnderflowException" : "java/lang/IndexOutOfBoundsException", null);
    if (at === undefined) b.pos += n;
    return p;
  };
  const putAt = (n: number, at?: number) => {
    const p = at ?? b.pos;
    if (p < 0 || p + n > (at === undefined ? b.limit : cap)) vm.throwJava(at === undefined ? "java/nio/BufferOverflowException" : "java/lang/IndexOutOfBoundsException", null);
    if (at === undefined) b.pos += n;
    return p;
  };
  const abs = desc.startsWith("(I") && name.startsWith("get") ? (a[0] as number) : desc.startsWith("(I") && name.startsWith("put") && desc !== "(I)Ljava/nio/ByteBuffer;" ? (a[0] as number) : undefined;
  const val = abs === undefined ? a[0] : a[1];
  const v = b.view;
  switch (name) {
    case "get":
      if (desc === "()B" || desc === "(I)B") return v.getInt8(take(1, abs));
      if (desc === "([B)Ljava/nio/ByteBuffer;" || desc === "([BII)Ljava/nio/ByteBuffer;") {
        const dst = (a[0] as JArray).data as Int8Array;
        const off = (a[1] as number) ?? 0, len = (a[2] as number) ?? dst.length;
        const p = take(len);
        dst.set((b.arr.data as Int8Array).subarray(p, p + len), off);
        return b;
      }
      break;
    case "put":
      if (desc === "(B)Ljava/nio/ByteBuffer;" || desc === "(IB)Ljava/nio/ByteBuffer;") {
        v.setInt8(putAt(1, abs), val as number);
        return b;
      }
      if (desc === "([B)Ljava/nio/ByteBuffer;" || desc === "([BII)Ljava/nio/ByteBuffer;") {
        const src = (a[0] as JArray).data as Int8Array;
        const off = (a[1] as number) ?? 0, len = (a[2] as number) ?? src.length;
        const p = putAt(len);
        (b.arr.data as Int8Array).set(src.subarray(off, off + len), p);
        return b;
      }
      break;
    case "getShort":
      return v.getInt16(take(2, abs), b.little);
    case "getChar":
      return v.getUint16(take(2, abs), b.little);
    case "getInt":
      return v.getInt32(take(4, abs), b.little);
    case "getLong":
      return v.getBigInt64(take(8, abs), b.little);
    case "getFloat":
      return v.getFloat32(take(4, abs), b.little);
    case "getDouble":
      return v.getFloat64(take(8, abs), b.little);
    case "putShort":
    case "putChar":
      v.setInt16(putAt(2, abs), val as number, b.little);
      return b;
    case "putInt":
      v.setInt32(putAt(4, abs), val as number, b.little);
      return b;
    case "putLong":
      v.setBigInt64(putAt(8, abs), BigInt(val as bigint), b.little);
      return b;
    case "putFloat":
      v.setFloat32(putAt(4, abs), val as number, b.little);
      return b;
    case "putDouble":
      v.setFloat64(putAt(8, abs), val as number, b.little);
      return b;
    case "array":
      return b.arr;
    case "hasArray":
      return 1;
    case "arrayOffset":
      return 0;
    case "capacity":
      return cap;
    case "position":
      if (desc === "()I") return b.pos;
      b.pos = a[0] as number;
      return b;
    case "limit":
      if (desc === "()I") return b.limit;
      b.limit = a[0] as number;
      if (b.pos > b.limit) b.pos = b.limit;
      return b;
    case "remaining":
      return b.limit - b.pos;
    case "hasRemaining":
      return b.pos < b.limit ? 1 : 0;
    case "flip":
      b.limit = b.pos;
      b.pos = 0;
      return b;
    case "clear":
      b.pos = 0;
      b.limit = cap;
      return b;
    case "rewind":
      b.pos = 0;
      return b;
    case "mark":
      b.mark = b.pos;
      return b;
    case "reset":
      b.pos = b.mark < 0 ? b.pos : b.mark;
      return b;
    case "order":
      if (desc.startsWith("()")) return b.little ? LITTLE : BIG;
      b.little = (a[0] as JByteOrder).little;
      return b;
    case "isDirect":
      return 0;
    case "isReadOnly":
      return (b as JByteBuffer & { readOnly?: boolean }).readOnly ? 1 : 0;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// java.awt.Color (the value only)

export class JColor {
  constructor(readonly argb: number) {}
}
const COLORS: Record<string, number> = { white: 0xffffff, WHITE: 0xffffff, lightGray: 0xc0c0c0, LIGHT_GRAY: 0xc0c0c0, gray: 0x808080, GRAY: 0x808080, darkGray: 0x404040, DARK_GRAY: 0x404040, black: 0, BLACK: 0, red: 0xff0000, RED: 0xff0000, pink: 0xffafaf, PINK: 0xffafaf, orange: 0xffc800, ORANGE: 0xffc800, yellow: 0xffff00, YELLOW: 0xffff00, green: 0x00ff00, GREEN: 0x00ff00, magenta: 0xff00ff, MAGENTA: 0xff00ff, cyan: 0x00ffff, CYAN: 0x00ffff, blue: 0x0000ff, BLUE: 0x0000ff };
const clampByte = (x: number, vm: VM) => (x < 0 || x > 255 ? vm.throwJava("java/lang/IllegalArgumentException", "Color parameter outside of expected range") : x);

function colorMethod(c: JColor, name: string, a: unknown[]): unknown {
  switch (name) {
    case "getRed":
      return (c.argb >>> 16) & 0xff;
    case "getGreen":
      return (c.argb >>> 8) & 0xff;
    case "getBlue":
      return c.argb & 0xff;
    case "getAlpha":
      return (c.argb >>> 24) & 0xff;
    case "getRGB":
      return c.argb | 0;
    case "equals":
      return a[0] instanceof JColor && a[0].argb === c.argb ? 1 : 0;
    case "hashCode":
      return c.argb | 0;
    case "brighter":
    case "darker": {
      const f = name === "darker" ? 0.7 : 1 / 0.7;
      const ch = (s: number) => Math.min(255, Math.floor(((c.argb >>> s) & 0xff) * f));
      return new JColor(((c.argb & 0xff000000) | (ch(16) << 16) | (ch(8) << 8) | ch(0)) >>> 0);
    }
    case "toString":
      return `java.awt.Color[r=${(c.argb >>> 16) & 0xff},g=${(c.argb >>> 8) & 0xff},b=${c.argb & 0xff}]`;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// BitSet

export class JBitSet {
  w: number[] = [];
}
const bitWord = (b: JBitSet, i: number) => b.w[i >>> 5] ?? 0;
function bitSet(b: JBitSet, i: number, on: boolean): void {
  const k = i >>> 5;
  while (b.w.length <= k) b.w.push(0);
  b.w[k] = on ? b.w[k] | (1 << (i & 31)) : b.w[k] & ~(1 << (i & 31));
}
const bitGet = (b: JBitSet, i: number) => (bitWord(b, i) >>> (i & 31)) & 1;
function bitLength(b: JBitSet): number {
  for (let k = b.w.length - 1; k >= 0; k--) if (b.w[k]) return k * 32 + (32 - Math.clz32(b.w[k]));
  return 0;
}
const popcount = (x: number) => {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
};
function bitSetMethod(b: JBitSet, key: string, a: unknown[], vm: VM): unknown {
  const idx = (v: unknown) => {
    const i = v as number;
    if (i < 0) vm.throwJava("java/lang/IndexOutOfBoundsException", `bitIndex < 0: ${i}`);
    return i;
  };
  const range = (from: number, to: number, f: (i: number) => void) => {
    if (from < 0 || to < from) vm.throwJava("java/lang/IndexOutOfBoundsException", `fromIndex: ${from}, toIndex: ${to}`);
    for (let i = from; i < to; i++) f(i);
  };
  const other = () => a[0] as JBitSet;
  switch (key) {
    case "set(I)V":
      bitSet(b, idx(a[0]), true);
      return undefined;
    case "set(IZ)V":
      bitSet(b, idx(a[0]), a[1] === 1 || a[1] === true);
      return undefined;
    case "set(II)V":
      range(a[0] as number, a[1] as number, (i) => bitSet(b, i, true));
      return undefined;
    case "set(IIZ)V":
      range(a[0] as number, a[1] as number, (i) => bitSet(b, i, a[2] === 1 || a[2] === true));
      return undefined;
    case "clear(I)V":
      bitSet(b, idx(a[0]), false);
      return undefined;
    case "clear(II)V":
      range(a[0] as number, a[1] as number, (i) => bitSet(b, i, false));
      return undefined;
    case "clear()V":
      b.w = [];
      return undefined;
    case "get(I)Z":
      return bitGet(b, idx(a[0]));
    case "flip(I)V":
      bitSet(b, idx(a[0]), !bitGet(b, a[0] as number));
      return undefined;
    case "flip(II)V":
      range(a[0] as number, a[1] as number, (i) => bitSet(b, i, !bitGet(b, i)));
      return undefined;
    case "cardinality()I":
      return b.w.reduce((n, x) => n + popcount(x), 0);
    case "length()I":
      return bitLength(b);
    case "size()I":
      return Math.max(64, Math.ceil(b.w.length / 2) * 64);
    case "isEmpty()Z":
      return b.w.every((x) => x === 0) ? 1 : 0;
    case "nextSetBit(I)I": {
      const n = b.w.length * 32;
      for (let i = idx(a[0]); i < n; i++) if (bitGet(b, i)) return i;
      return -1;
    }
    case "nextClearBit(I)I": {
      let i = idx(a[0]);
      while (bitGet(b, i)) i++;
      return i;
    }
    case "previousSetBit(I)I":
      for (let i = a[0] as number; i >= 0; i--) if (bitGet(b, i)) return i;
      return -1;
    case "and(Ljava/util/BitSet;)V":
      b.w = b.w.map((x, k) => x & (other().w[k] ?? 0));
      return undefined;
    case "or(Ljava/util/BitSet;)V":
    case "xor(Ljava/util/BitSet;)V": {
      const o = other();
      for (let k = 0; k < o.w.length; k++) {
        while (b.w.length <= k) b.w.push(0);
        b.w[k] = key.startsWith("or") ? b.w[k] | o.w[k] : b.w[k] ^ o.w[k];
      }
      return undefined;
    }
    case "andNot(Ljava/util/BitSet;)V":
      b.w = b.w.map((x, k) => x & ~(other().w[k] ?? 0));
      return undefined;
    case "intersects(Ljava/util/BitSet;)Z":
      return b.w.some((x, k) => (x & (other().w[k] ?? 0)) !== 0) ? 1 : 0;
    case "toLongArray()[J": {
      const n = Math.ceil(bitLength(b) / 64);
      const out = new BigInt64Array(n);
      for (let k = 0; k < n; k++) out[k] = BigInt.asIntN(64, (BigInt(b.w[2 * k + 1] ?? 0) << 32n) | BigInt((b.w[2 * k] ?? 0) >>> 0));
      return new JArray("[J", out);
    }
    case "clone()Ljava/lang/Object;": {
      const c = new JBitSet();
      c.w = [...b.w];
      return c;
    }
    case "equals(Ljava/lang/Object;)Z": {
      if (!(a[0] instanceof JBitSet)) return 0;
      const n = Math.max(b.w.length, a[0].w.length);
      for (let k = 0; k < n; k++) if ((b.w[k] ?? 0) !== (a[0].w[k] ?? 0)) return 0;
      return 1;
    }
    case "hashCode()I": {
      // As BitSet.hashCode over its long words.
      let h = 1234n;
      const words = Math.ceil(bitLength(b) / 64);
      for (let k = words - 1; k >= 0; k--) h ^= ((BigInt(b.w[2 * k + 1] ?? 0) << 32n) | BigInt((b.w[2 * k] ?? 0) >>> 0)) * BigInt(k + 1);
      h = BigInt.asIntN(64, h);
      return Number(BigInt.asIntN(32, (h >> 32n) ^ h));
    }
    case "toString()Ljava/lang/String;": {
      const on: number[] = [];
      for (let i = 0; i < b.w.length * 32; i++) if (bitGet(b, i)) on.push(i);
      return `{${on.join(", ")}}`;
    }
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// Base64

export class JBase64 {
  constructor(
    readonly dir: "enc" | "dec",
    readonly url: boolean,
    readonly mime: boolean,
    readonly pad = true,
  ) {}
}
const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
function b64encode(bytes: Uint8Array, url: boolean, pad: boolean, mime: boolean): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | ((bytes[i + 1] ?? 0) << 8) | (bytes[i + 2] ?? 0);
    const k = Math.min(3, bytes.length - i);
    s += B64[(n >>> 18) & 63] + B64[(n >>> 12) & 63] + (k > 1 ? B64[(n >>> 6) & 63] : pad ? "=" : "") + (k > 2 ? B64[n & 63] : pad ? "=" : "");
  }
  if (url) s = s.replace(/\+/g, "-").replace(/\//g, "_");
  return mime ? (s.match(/.{1,76}/g) ?? []).join("\r\n") : s;
}
function b64decode(text: string, url: boolean, mime: boolean, vm: VM): Uint8Array {
  let s = mime ? text.replace(/[^A-Za-z0-9+/=]/g, "") : text;
  if (url) s = s.replace(/-/g, "+").replace(/_/g, "/");
  const bad = url ? /[^A-Za-z0-9+/=]/ : /[^A-Za-z0-9+/=]/;
  if (bad.test(s) || /=[^=]/.test(s) || s.length % 4 === 1) vm.throwJava("java/lang/IllegalArgumentException", "Illegal base64 character");
  s = s.replace(/=+$/, "");
  const out: number[] = [];
  let acc = 0, bits = 0;
  for (const c of s) {
    acc = (acc << 6) | B64.indexOf(c);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
  }
  return Uint8Array.from(out);
}

// ---------------------------------------------------------------------------------------------
// Atomic{Reference,Integer,Long}Array (one thread: plain arrays; Kotlin coroutines' queues)

export class JAtomicArray {
  constructor(
    readonly kind: "L" | "I" | "J",
    readonly a: unknown[],
  ) {}
}
function atomicArrayMethod(x: JAtomicArray, name: string, a: unknown[], vm: VM): unknown {
  const i = a[0] as number;
  if (typeof i === "number" && (i < 0 || i >= x.a.length) && name !== "length" && name !== "toString") vm.throwJava("java/lang/IndexOutOfBoundsException", `index ${i}`);
  const add = (v: unknown, d: unknown) => (x.kind === "J" ? BigInt.asIntN(64, (v as bigint) + (d as bigint)) : ((v as number) + (d as number)) | 0);
  const one = x.kind === "J" ? 1n : 1;
  const old = x.a[i];
  switch (name) {
    case "length":
      return x.a.length;
    case "get":
    case "getPlain":
    case "getAcquire":
    case "getOpaque":
      return old;
    case "set":
    case "lazySet":
    case "setPlain":
    case "setRelease":
    case "setOpaque":
      x.a[i] = a[1];
      return undefined;
    case "getAndSet":
      x.a[i] = a[1];
      return old;
    case "compareAndSet":
    case "weakCompareAndSet":
    case "weakCompareAndSetPlain":
    case "weakCompareAndSetVolatile":
    case "compareAndExchange": {
      const same = old === a[1];
      if (same) x.a[i] = a[2];
      return name === "compareAndExchange" ? old : same ? 1 : 0;
    }
    case "incrementAndGet":
      return (x.a[i] = add(old, one));
    case "decrementAndGet":
      return (x.a[i] = add(old, x.kind === "J" ? -1n : -1));
    case "getAndIncrement":
      x.a[i] = add(old, one);
      return old;
    case "getAndDecrement":
      x.a[i] = add(old, x.kind === "J" ? -1n : -1);
      return old;
    case "addAndGet":
      return (x.a[i] = add(old, a[1]));
    case "getAndAdd":
      x.a[i] = add(old, a[1]);
      return old;
    case "updateAndGet":
    case "getAndUpdate":
      x.a[i] = vm.callLambda(a[1], [old]);
      return name === "updateAndGet" ? x.a[i] : old;
    case "toString":
      return `[${x.a.map((v) => vm.str(v)).join(", ")}]`;
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// Runtime.getRuntime()

export class JRuntime {}
const RUNTIME = new JRuntime();

// ---------------------------------------------------------------------------------------------
// CountDownLatch, Semaphore (one thread)

export class JLatch {
  constructor(public count: number) {}
}
export class JSemaphore {
  constructor(public permits: number) {}
}
function latchMethod(l: JLatch, key: string, a: unknown[], vm: VM): unknown {
  switch (key) {
    case "countDown()V":
      if (l.count > 0) l.count--;
      return undefined;
    case "getCount()J":
      return BigInt(l.count);
    case "await()V":
      if (l.count > 0) blockForever(vm);
      return undefined;
    case "await(JLjava/util/concurrent/TimeUnit;)Z":
      // Nothing else can count down while this waits: the time runs out at once unless it's open.
      return l.count === 0 ? 1 : 0;
    case "toString()Ljava/lang/String;":
      return `java.util.concurrent.CountDownLatch[Count = ${l.count}]`;
  }
  return NOT_EXTRA;
}
function semaphoreMethod(s: JSemaphore, key: string, a: unknown[], vm: VM): unknown {
  const n = typeof a[0] === "number" ? (a[0] as number) : 1;
  switch (key) {
    case "acquire()V":
    case "acquire(I)V":
    case "acquireUninterruptibly()V":
    case "acquireUninterruptibly(I)V":
      if (s.permits < n) blockForever(vm);
      s.permits -= n;
      return undefined;
    case "tryAcquire()Z":
    case "tryAcquire(I)Z":
    case "tryAcquire(JLjava/util/concurrent/TimeUnit;)Z":
    case "tryAcquire(IJLjava/util/concurrent/TimeUnit;)Z": {
      const want = key.startsWith("tryAcquire(I") ? n : 1;
      if (s.permits < want) return 0;
      s.permits -= want;
      return 1;
    }
    case "release()V":
    case "release(I)V":
      s.permits += n;
      return undefined;
    case "availablePermits()I":
      return s.permits;
    case "drainPermits()I": {
      const p = s.permits;
      s.permits = 0;
      return p;
    }
  }
  return NOT_EXTRA;
}

// ---------------------------------------------------------------------------------------------
// Dispatch

const EXTRA_CLASSES = [JAtomicArray, JBigDecimal, JRef, JTimeUnit, JDate, JTimeZone, JCalendar, JSimpleDateFormat, JDigest, JByteBuffer, JByteOrder, JColor, JLatch, JSemaphore, JBitSet, JBase64, JRuntime];
export const isExtraObject = (v: unknown): boolean => EXTRA_CLASSES.some((c) => v instanceof c);

export function extraClassName(v: unknown): string {
  if (v instanceof JBigDecimal) return BD;
  if (v instanceof JRef) return `java/lang/ref/${v.kind}Reference`;
  if (v instanceof JTimeUnit) return "java/util/concurrent/TimeUnit";
  if (v instanceof JDate) return "java/util/Date";
  if (v instanceof JTimeZone) return "java/util/TimeZone";
  if (v instanceof JCalendar) return "java/util/GregorianCalendar";
  if (v instanceof JSimpleDateFormat) return "java/text/SimpleDateFormat";
  if (v instanceof JDigest) return "java/security/MessageDigest";
  if (v instanceof JByteBuffer) return "java/nio/HeapByteBuffer";
  if (v instanceof JByteOrder) return "java/nio/ByteOrder";
  if (v instanceof JColor) return "java/awt/Color";
  if (v instanceof JLatch) return "java/util/concurrent/CountDownLatch";
  if (v instanceof JSemaphore) return "java/util/concurrent/Semaphore";
  if (v instanceof JBitSet) return "java/util/BitSet";
  if (v instanceof JAtomicArray) return `java/util/concurrent/atomic/Atomic${{ L: "Reference", I: "Integer", J: "Long" }[v.kind]}Array`;
  if (v instanceof JBase64) return v.dir === "enc" ? "java/util/Base64$Encoder" : "java/util/Base64$Decoder";
  if (v instanceof JRuntime) return "java/lang/Runtime";
  return "java/lang/Object";
}

export function extraInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (!isExtraObject(v)) return undefined;
  const own = extraClassName(v);
  if (cls === own || cls === "java/lang/Object") return true;
  if (v instanceof JBigDecimal) return cls === "java/lang/Number" || cls === "java/lang/Comparable";
  if (v instanceof JRef) return cls === "java/lang/ref/Reference";
  if (v instanceof JTimeUnit) return cls === "java/lang/Enum" || cls === "java/lang/Comparable";
  if (v instanceof JDate) return cls === "java/lang/Comparable" || cls === "java/lang/Cloneable";
  if (v instanceof JCalendar) return cls === "java/util/Calendar" || cls === "java/lang/Comparable" || cls === "java/lang/Cloneable";
  if (v instanceof JSimpleDateFormat) return cls === "java/text/DateFormat" || cls === "java/text/Format";
  if (v instanceof JByteBuffer) return cls === "java/nio/ByteBuffer" || cls === "java/nio/Buffer" || cls === "java/lang/Comparable";
  if (v instanceof JColor) return cls === "java/awt/Paint" || cls === "java/io/Serializable";
  if (v instanceof JBitSet) return cls === "java/lang/Cloneable" || cls === "java/io/Serializable";
  return false;
}

export function extraConstruct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  switch (`${owner}${desc}`) {
    case `${BD}(Ljava/lang/String;)V`:
      return bdParse(vm.str(args[0]), vm);
    case `${BD}(I)V`:
      return new JBigDecimal(BigInt(args[0] as number), 0);
    case `${BD}(J)V`:
      return new JBigDecimal(BigInt(args[0] as bigint), 0);
    case `${BD}(D)V`: {
      // The exact binary value of the double, as the JDK (not its shortest decimal): m * 2^e with m's
      // trailing zero bits dropped; e < 0 gives m * 5^-e at scale -e.
      const d = args[0] as number;
      if (!Number.isFinite(d)) vm.throwJava("java/lang/NumberFormatException", "Infinite or NaN");
      if (d === 0) return new JBigDecimal(0n, 0);
      const dv = new DataView(new ArrayBuffer(8));
      dv.setFloat64(0, d);
      const bits = dv.getBigUint64(0);
      const neg = bits >> 63n === 1n;
      const exp = Number((bits >> 52n) & 0x7ffn);
      let m = bits & 0xfffffffffffffn;
      let e = exp === 0 ? -1074 : exp - 1075;
      if (exp !== 0) m |= 1n << 52n;
      while ((m & 1n) === 0n) {
        m >>= 1n;
        e++;
      }
      const u = e >= 0 ? m << BigInt(e) : m * 5n ** BigInt(-e);
      return new JBigDecimal(neg ? -u : u, e >= 0 ? 0 : -e);
    }
    case "java/lang/ref/WeakReference(Ljava/lang/Object;)V":
    case "java/lang/ref/WeakReference(Ljava/lang/Object;Ljava/lang/ref/ReferenceQueue;)V":
      return new JRef("Weak", args[0]);
    case "java/lang/ref/SoftReference(Ljava/lang/Object;)V":
    case "java/lang/ref/SoftReference(Ljava/lang/Object;Ljava/lang/ref/ReferenceQueue;)V":
      return new JRef("Soft", args[0]);
    case "java/lang/ref/PhantomReference(Ljava/lang/Object;Ljava/lang/ref/ReferenceQueue;)V":
      return new JRef("Phantom", args[0]);
    case "java/util/concurrent/atomic/AtomicReferenceArray(I)V":
    case "java/util/concurrent/atomic/AtomicIntegerArray(I)V":
    case "java/util/concurrent/atomic/AtomicLongArray(I)V": {
      const n = args[0] as number;
      if (n < 0) vm.throwJava("java/lang/NegativeArraySizeException", String(n));
      vm.alloc(n * 8);
      const kind = owner.includes("Reference") ? "L" : owner.includes("Integer") ? "I" : "J";
      return new JAtomicArray(kind, new Array(n).fill(kind === "L" ? null : kind === "I" ? 0 : 0n));
    }
    case "java/util/concurrent/atomic/AtomicReferenceArray([Ljava/lang/Object;)V":
    case "java/util/concurrent/atomic/AtomicIntegerArray([I)V":
    case "java/util/concurrent/atomic/AtomicLongArray([J)V": {
      const kind = owner.includes("Reference") ? "L" : owner.includes("Integer") ? "I" : "J";
      return new JAtomicArray(kind, Array.from((args[0] as JArray).data as ArrayLike<unknown>));
    }
    case "java/util/BitSet()V":
    case "java/util/BitSet(I)V":
      if ((args[0] as number) < 0) vm.throwJava("java/lang/NegativeArraySizeException", `nbits < 0: ${args[0]}`);
      return new JBitSet();
    case "java/util/concurrent/CountDownLatch(I)V":
      if ((args[0] as number) < 0) vm.throwJava("java/lang/IllegalArgumentException", "count < 0");
      return new JLatch(args[0] as number);
    case "java/util/concurrent/Semaphore(I)V":
    case "java/util/concurrent/Semaphore(IZ)V":
      return new JSemaphore(args[0] as number);
    case "java/util/Date()V":
      return new JDate(Date.now());
    case "java/util/Date(J)V":
      return new JDate(Number(args[0] as bigint));
    case "java/text/SimpleDateFormat()V":
      return new JSimpleDateFormat("M/d/yy, h:mm a", zoneOf(localZoneId()));
    case "java/text/SimpleDateFormat(Ljava/lang/String;)V":
    case "java/text/SimpleDateFormat(Ljava/lang/String;Ljava/util/Locale;)V":
      return new JSimpleDateFormat(vm.str(args[0]), zoneOf(localZoneId()));
    case "java/util/GregorianCalendar()V":
      return new JCalendar(Date.now(), zoneOf(localZoneId()));
    case "java/awt/Color(III)V":
      return new JColor(((255 << 24) | (clampByte(args[0] as number, vm) << 16) | (clampByte(args[1] as number, vm) << 8) | clampByte(args[2] as number, vm)) >>> 0);
    case "java/awt/Color(IIII)V":
      return new JColor(((clampByte(args[3] as number, vm) << 24) | (clampByte(args[0] as number, vm) << 16) | (clampByte(args[1] as number, vm) << 8) | clampByte(args[2] as number, vm)) >>> 0);
    case "java/awt/Color(I)V":
      return new JColor(((args[0] as number) | 0xff000000) >>> 0);
    case "java/awt/Color(IZ)V":
      return new JColor((args[1] ? (args[0] as number) : (args[0] as number) | 0xff000000) >>> 0);
    case "java/awt/Color(FFF)V":
    case "java/awt/Color(FFFF)V": {
      const ch = (f: unknown) => Math.round((f as number) * 255);
      return new JColor((((args.length > 3 ? ch(args[3]) : 255) << 24) | (ch(args[0]) << 16) | (ch(args[1]) << 8) | ch(args[2])) >>> 0);
    }
  }
  return NOT_EXTRA;
}

export function extraInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const key = `${owner}.${name}${desc}`;
  switch (key) {
    case `${BD}.valueOf(D)L${BD};`:
      return bdOfDouble(args[0] as number, vm);
    case `${BD}.valueOf(J)L${BD};`:
      return new JBigDecimal(BigInt(args[0] as bigint), 0);
    case `${BD}.valueOf(JI)L${BD};`:
      return new JBigDecimal(BigInt(args[0] as bigint), args[1] as number);
    case "java/util/concurrent/TimeUnit.values()[Ljava/util/concurrent/TimeUnit;":
      return new JArray("[Ljava/util/concurrent/TimeUnit;", [...TIME_UNITS]);
    case "java/util/concurrent/TimeUnit.valueOf(Ljava/lang/String;)Ljava/util/concurrent/TimeUnit;": {
      const t = TIME_UNITS.find((u) => u.name === vm.str(args[0]));
      return t ?? vm.throwJava("java/lang/IllegalArgumentException", `No enum constant java.util.concurrent.TimeUnit.${vm.str(args[0])}`);
    }
    case "java/util/TimeZone.getDefault()Ljava/util/TimeZone;":
      return zoneOf(localZoneId());
    case "java/util/TimeZone.getTimeZone(Ljava/lang/String;)Ljava/util/TimeZone;":
      return zoneOf(vm.str(args[0]));
    case "java/util/Calendar.getInstance()Ljava/util/Calendar;":
    case "java/util/Calendar.getInstance(Ljava/util/Locale;)Ljava/util/Calendar;":
      return new JCalendar(Date.now(), zoneOf(localZoneId()));
    case "java/util/Calendar.getInstance(Ljava/util/TimeZone;)Ljava/util/Calendar;":
    case "java/util/Calendar.getInstance(Ljava/util/TimeZone;Ljava/util/Locale;)Ljava/util/Calendar;":
      return new JCalendar(Date.now(), args[0] as JTimeZone);
    case "java/security/MessageDigest.getInstance(Ljava/lang/String;)Ljava/security/MessageDigest;": {
      const alg = vm.str(args[0]).toUpperCase().replace(/^SHA(\d)/, "SHA-$1").replace("SHA-1", "SHA-1");
      const known = alg === "MD5" ? "MD5" : alg === "SHA-1" || alg === "SHA" ? "SHA-1" : alg === "SHA-256" ? "SHA-256" : null;
      if (!known) vm.throwJava("java/security/NoSuchAlgorithmException", `${vm.str(args[0])} MessageDigest not available`);
      return new JDigest(known!);
    }
    case "java/nio/ByteBuffer.allocate(I)Ljava/nio/ByteBuffer;":
    case "java/nio/ByteBuffer.allocateDirect(I)Ljava/nio/ByteBuffer;": {
      const n = args[0] as number;
      if (n < 0) vm.throwJava("java/lang/IllegalArgumentException", `capacity < 0: (${n} < 0)`);
      vm.alloc(n);
      return new JByteBuffer(new JArray("[B", new Int8Array(n)));
    }
    case "java/nio/ByteBuffer.wrap([B)Ljava/nio/ByteBuffer;":
      return new JByteBuffer(args[0] as JArray);
    case "java/nio/ByteBuffer.wrap([BII)Ljava/nio/ByteBuffer;": {
      const b = new JByteBuffer(args[0] as JArray);
      b.pos = args[1] as number;
      b.limit = (args[1] as number) + (args[2] as number);
      return b;
    }
    case "java/util/BitSet.valueOf([J)Ljava/util/BitSet;": {
      const b = new JBitSet();
      for (const [k, v] of Array.from((args[0] as JArray).data as BigInt64Array).entries()) {
        b.w[2 * k] = Number(BigInt.asIntN(32, v));
        b.w[2 * k + 1] = Number(BigInt.asIntN(32, v >> 32n));
      }
      return b;
    }
    case "java/util/Base64.getEncoder()Ljava/util/Base64$Encoder;":
      return new JBase64("enc", false, false);
    case "java/util/Base64.getUrlEncoder()Ljava/util/Base64$Encoder;":
      return new JBase64("enc", true, false);
    case "java/util/Base64.getMimeEncoder()Ljava/util/Base64$Encoder;":
      return new JBase64("enc", false, true);
    case "java/util/Base64.getDecoder()Ljava/util/Base64$Decoder;":
      return new JBase64("dec", false, false);
    case "java/util/Base64.getUrlDecoder()Ljava/util/Base64$Decoder;":
      return new JBase64("dec", true, false);
    case "java/util/Base64.getMimeDecoder()Ljava/util/Base64$Decoder;":
      return new JBase64("dec", false, true);
    case "java/awt/GraphicsEnvironment.isHeadless()Z":
      return 1;
    // A headless JVM's answers (no window is ever shown here; setting a look and feel changes nothing).
    case "javax/swing/UIManager.getSystemLookAndFeelClassName()Ljava/lang/String;":
    case "javax/swing/UIManager.getCrossPlatformLookAndFeelClassName()Ljava/lang/String;":
      return "javax.swing.plaf.metal.MetalLookAndFeel";
    case "javax/swing/UIManager.setLookAndFeel(Ljava/lang/String;)V":
      return undefined;
    case "java/lang/Runtime.getRuntime()Ljava/lang/Runtime;":
      return RUNTIME;
    // No garbage-collector beans to report here (BetterF3's system module sums their counts).
    case "java/lang/management/ManagementFactory.getGarbageCollectorMXBeans()Ljava/util/List;":
      return vm.newList([]);
    case "java/nio/ByteOrder.nativeOrder()Ljava/nio/ByteOrder;":
      return LITTLE;
    case "java/lang/Byte.parseByte(Ljava/lang/String;)B":
    case "java/lang/Byte.parseByte(Ljava/lang/String;I)B":
    case "java/lang/Short.parseShort(Ljava/lang/String;)S":
    case "java/lang/Short.parseShort(Ljava/lang/String;I)S": {
      const s = vm.str(args[0]);
      const radix = (args[1] as number) ?? 10;
      const ok = /^[+-]?[0-9a-zA-Z]+$/.test(s);
      const v = ok ? parseInt(s, radix) : NaN;
      const [lo, hi] = owner === "java/lang/Byte" ? [-128, 127] : [-32768, 32767];
      if (!Number.isInteger(v) || v < lo || v > hi || !s.replace(/^[+-]/, "").split("").every((c) => parseInt(c, radix) < radix)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s}"${radix !== 10 ? ` under radix ${radix}` : ""}`);
      return v;
    }
    case "java/awt/Color.decode(Ljava/lang/String;)Ljava/awt/Color;": {
      const s = vm.str(args[0]).trim();
      const v = /^(#|0x)/i.test(s) ? parseInt(s.replace(/^(#|0x)/i, ""), 16) : parseInt(s, 10);
      if (!Number.isInteger(v)) vm.throwJava("java/lang/NumberFormatException", `For input string: "${s}"`);
      return new JColor((v | 0xff000000) >>> 0);
    }
    case "java/awt/Color.HSBtoRGB(FFF)I": {
      const [h, sat, bri] = args as number[];
      if (sat === 0) {
        const v = Math.floor(bri * 255 + 0.5);
        return (0xff000000 | (v << 16) | (v << 8) | v) | 0;
      }
      const hh = (h - Math.floor(h)) * 6;
      const f = hh - Math.floor(hh);
      const p = bri * (1 - sat), q = bri * (1 - sat * f), t = bri * (1 - sat * (1 - f));
      const [r, g, b] = [[bri, t, p], [q, bri, p], [p, bri, t], [p, q, bri], [t, p, bri], [bri, p, q]][Math.floor(hh)];
      const c = (x: number) => Math.floor(x * 255 + 0.5);
      return (0xff000000 | (c(r) << 16) | (c(g) << 8) | c(b)) | 0;
    }
  }
  return NOT_EXTRA;
}

export function extraGetStatic(owner: string, name: string): unknown {
  if (owner === BD) {
    if (name === "ZERO") return new JBigDecimal(0n, 0);
    if (name === "ONE") return new JBigDecimal(1n, 0);
    if (name === "TEN") return new JBigDecimal(10n, 0);
  }
  if (owner === "java/util/concurrent/TimeUnit") return TIME_UNITS.find((t) => t.name === name) ?? NOT_EXTRA;
  if (owner === "java/nio/ByteOrder") return name === "LITTLE_ENDIAN" ? LITTLE : name === "BIG_ENDIAN" ? BIG : NOT_EXTRA;
  if (owner === "java/awt/Color" && Object.hasOwn(COLORS, name)) return new JColor((COLORS[name] | 0xff000000) >>> 0);
  return NOT_EXTRA;
}

export function extraInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  const key = name + desc;
  if (self instanceof JBigDecimal) return bdMethod(self, key, args, vm);
  if (self instanceof JRef) {
    if (name === "get") return self.kind === "Phantom" ? null : self.v;
    if (name === "clear") {
      self.v = null;
      return undefined;
    }
    if (name === "enqueue" || name === "isEnqueued") return 0;
    if (name === "refersTo") return self.v === args[0] ? 1 : 0;
    return NOT_EXTRA;
  }
  if (self instanceof JTimeUnit) return timeUnitMethod(self, name, args);
  if (self instanceof JDate) {
    switch (key) {
      case "getTime()J":
        return BigInt(self.ms);
      case "setTime(J)V":
        self.ms = Number(args[0] as bigint);
        return undefined;
      case "before(Ljava/util/Date;)Z":
        return self.ms < (args[0] as JDate).ms ? 1 : 0;
      case "after(Ljava/util/Date;)Z":
        return self.ms > (args[0] as JDate).ms ? 1 : 0;
      case "compareTo(Ljava/util/Date;)I":
      case "compareTo(Ljava/lang/Object;)I":
        return Math.sign(self.ms - (args[0] as JDate).ms);
      case "equals(Ljava/lang/Object;)Z":
        return args[0] instanceof JDate && args[0].ms === self.ms ? 1 : 0;
      case "hashCode()I": {
        const v = BigInt(self.ms);
        return Number(BigInt.asIntN(32, v ^ (v >> 32n)));
      }
      case "clone()Ljava/lang/Object;":
        return new JDate(self.ms);
      case "toString()Ljava/lang/String;":
        return formatDate("EEE MMM dd HH:mm:ss z yyyy", self.ms, zoneOf(localZoneId()));
    }
    return NOT_EXTRA;
  }
  if (self instanceof JTimeZone) {
    switch (key) {
      case "getID()Ljava/lang/String;":
        return self.id;
      case "getOffset(J)I":
        return offsetAt(self, Number(args[0] as bigint)) * 60000;
      case "getRawOffset()I":
        return offsetAt(self, Date.UTC(new Date().getUTCFullYear(), 0, 1)) * 60000;
      case "getDisplayName()Ljava/lang/String;":
        return self.id;
      case "useDaylightTime()Z":
      case "observesDaylightTime()Z":
        return offsetAt(self, Date.UTC(2026, 0, 1)) !== offsetAt(self, Date.UTC(2026, 6, 1)) ? 1 : 0;
      case "equals(Ljava/lang/Object;)Z":
        return args[0] instanceof JTimeZone && args[0].id === self.id ? 1 : 0;
      case "hashCode()I":
        return self.id.length;
      case "toString()Ljava/lang/String;":
        return `java.util.TimeZone[id="${self.id}"]`;
    }
    return NOT_EXTRA;
  }
  if (self instanceof JCalendar) return calendarMethod(self, key, args, vm);
  if (self instanceof JSimpleDateFormat) {
    switch (key) {
      case "format(Ljava/util/Date;)Ljava/lang/String;":
        return formatDate(self.pattern, (args[0] as JDate).ms, self.tz);
      case "format(Ljava/lang/Object;)Ljava/lang/String;": {
        const o = args[0];
        const ms = o instanceof JDate ? o.ms : o instanceof JBox ? Number(o.v) : NaN;
        if (Number.isNaN(ms)) vm.throwJava("java/lang/IllegalArgumentException", "Cannot format given Object as a Date");
        return formatDate(self.pattern, ms, self.tz);
      }
      case "setTimeZone(Ljava/util/TimeZone;)V":
        self.tz = args[0] as JTimeZone;
        return undefined;
      case "getTimeZone()Ljava/util/TimeZone;":
        return self.tz;
      case "toPattern()Ljava/lang/String;":
        return self.pattern;
      case "setLenient(Z)V":
        return undefined;
    }
    return NOT_EXTRA;
  }
  if (self instanceof JDigest) return digestMethod(self, key, args);
  if (self instanceof JByteBuffer) return byteBufferMethod(self, name, desc, args, vm);
  if (self instanceof JByteOrder) return name === "toString" ? (self.little ? "LITTLE_ENDIAN" : "BIG_ENDIAN") : name === "hashCode" ? (self.little ? 1 : 2) : name === "equals" ? (args[0] === self ? 1 : 0) : NOT_EXTRA;
  if (self instanceof JColor) return colorMethod(self, name, args);
  if (self instanceof JBitSet) return bitSetMethod(self, key, args, vm);
  if (self instanceof JAtomicArray) return atomicArrayMethod(self, name, args, vm);
  if (self instanceof JBase64) {
    const bytesIn = (v: unknown) => Uint8Array.from((v as JArray).data as Int8Array, (x) => x & 0xff);
    const toArr = (u: Uint8Array) => new JArray("[B", Int8Array.from(u, (x) => (x << 24) >> 24));
    switch (key) {
      case "encodeToString([B)Ljava/lang/String;":
        return b64encode(bytesIn(args[0]), self.url, self.pad, self.mime);
      case "encode([B)[B":
        return toArr(new TextEncoder().encode(b64encode(bytesIn(args[0]), self.url, self.pad, self.mime)));
      case "withoutPadding()Ljava/util/Base64$Encoder;":
        return new JBase64("enc", self.url, self.mime, false);
      case "decode(Ljava/lang/String;)[B":
        return toArr(b64decode(vm.str(args[0]), self.url, self.mime, vm));
      case "decode([B)[B":
        return toArr(b64decode(new TextDecoder("latin1").decode(bytesIn(args[0])), self.url, self.mime, vm));
    }
    return NOT_EXTRA;
  }
  if (self instanceof JRuntime) {
    // Plausible figures for a browser tab (the game's own memory isn't measured here).
    switch (key) {
      case "availableProcessors()I":
        return 1;
      case "maxMemory()J":
        return 2048n * 1024n * 1024n;
      case "totalMemory()J":
        return 1024n * 1024n * 1024n;
      case "freeMemory()J":
        return 512n * 1024n * 1024n;
      case "gc()V":
      case "runFinalization()V":
        return undefined;
      case "addShutdownHook(Ljava/lang/Thread;)V":
        return undefined;
      case "removeShutdownHook(Ljava/lang/Thread;)Z":
        return 1;
    }
    return NOT_EXTRA;
  }
  if (self instanceof JLatch) return latchMethod(self, key, args, vm);
  if (self instanceof JSemaphore) return semaphoreMethod(self, key, args, vm);
  return NOT_EXTRA;
}
