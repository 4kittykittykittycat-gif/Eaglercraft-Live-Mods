/**
 * Small Java library pieces mods use for display and timing:
 *   java.text.DecimalFormat / NumberFormat   patterns like "#.##", "0.0", "#,##0", "0.#%" (US symbols);
 *                                            HALF_EVEN by default, on the double's exact value, as the JVM
 *   java.time.Duration / Instant             durations and the wall clock
 *   java.net.URI                             parsing only (toURL / opening connections stays blocked)
 */
import { JObject } from "./values.ts";
import type { VM } from "./classlib.ts";

export const NOT_TEXT = Symbol("not text");

// ---------------------------------------------------------------------------------------------
// DecimalFormat

export class JDecimalFormat {
  prefix = "";
  suffix = "";
  minInt = 1;
  minFrac = 0;
  maxFrac = 3;
  group = 0; // grouping size, 0 = none
  percent = false;
  rounding = "HALF_EVEN";
  constructor(pattern: string | null) {
    if (pattern !== null) this.apply(pattern);
  }
  apply(pattern: string): void {
    const p = pattern.split(";")[0];
    let i = 0;
    const lit = (): string => {
      let out = "";
      while (i < p.length && !"#0,.".includes(p[i])) {
        if (p[i] === "'") {
          const j = p.indexOf("'", i + 1);
          out += j < 0 ? p.slice(i + 1) : j === i + 1 ? "'" : p.slice(i + 1, j);
          i = j < 0 ? p.length : j + 1;
          continue;
        }
        if (p[i] === "%") this.percent = true;
        out += p[i++];
      }
      return out;
    };
    this.prefix = lit();
    let intPart = "";
    while (i < p.length && "#0,".includes(p[i])) intPart += p[i++];
    let frac = "";
    if (p[i] === ".") {
      i++;
      while (i < p.length && "#0".includes(p[i])) frac += p[i++];
    }
    this.suffix = lit();
    this.minInt = (intPart.match(/0/g) ?? []).length;
    // Java: "#.##" (no zero digits, a decimal point) shows one integer digit, like "0.##".
    if (this.minInt === 0 && !frac.includes("0") && intPart.includes("#") && p.includes(".")) this.minInt = 1;
    const lastComma = intPart.lastIndexOf(",");
    this.group = lastComma >= 0 ? intPart.length - lastComma - 1 : 0;
    this.minFrac = (frac.match(/0/g) ?? []).length;
    this.maxFrac = frac.length;
    if (!intPart && !frac) {
      this.minInt = 1;
      this.maxFrac = 0;
    }
  }
}

/** The exact decimal expansion of a double: [digits, scale] (value = digits / 10^scale). */
function exactDecimal(v: number): [bigint, number] {
  if (v === 0) return [0n, 0];
  const buf = new DataView(new ArrayBuffer(8));
  buf.setFloat64(0, Math.abs(v));
  const bits = buf.getBigUint64(0);
  const expBits = Number((bits >> 52n) & 0x7ffn);
  let mant = bits & ((1n << 52n) - 1n);
  let exp: number;
  if (expBits === 0) exp = -1074;
  else {
    mant |= 1n << 52n;
    exp = expBits - 1075;
  }
  if (exp >= 0) return [mant << BigInt(exp), 0];
  return [mant * 5n ** BigInt(-exp), -exp];
}

function roundDecimal(digits: bigint, scale: number, keep: number, mode: string, negative: boolean): bigint {
  // Round digits/10^scale to `keep` fraction digits: returns the value * 10^keep.
  if (scale <= keep) return digits * 10n ** BigInt(keep - scale);
  const div = 10n ** BigInt(scale - keep);
  const q = digits / div;
  const r = digits % div;
  if (r === 0n) return q;
  const twice = r * 2n;
  const up = (() => {
    switch (mode) {
      case "UP":
        return true;
      case "DOWN":
        return false;
      case "CEILING":
        return !negative;
      case "FLOOR":
        return negative;
      case "HALF_UP":
        return twice >= div;
      case "HALF_DOWN":
        return twice > div;
      default: // HALF_EVEN
        return twice > div || (twice === div && q % 2n === 1n);
    }
  })();
  return up ? q + 1n : q;
}

export function formatDecimal(f: JDecimalFormat, value: number | bigint): string {
  if (typeof value === "number" && Number.isNaN(value)) return "NaN";
  if (typeof value === "number" && !Number.isFinite(value)) return `${value < 0 ? "-" : ""}${f.prefix}∞${f.suffix}`;
  const negative = typeof value === "bigint" ? value < 0n : value < 0 || Object.is(value, -0);
  let [digits, scale] = typeof value === "bigint" ? [value < 0n ? -value : value, 0] : exactDecimal(value);
  if (f.percent) digits *= 100n;
  const scaled = roundDecimal(digits, scale, f.maxFrac, f.rounding, negative);
  let s = scaled.toString().padStart(f.maxFrac + 1, "0");
  let intStr = f.maxFrac ? s.slice(0, s.length - f.maxFrac) : s;
  let fracStr = f.maxFrac ? s.slice(s.length - f.maxFrac) : "";
  while (fracStr.length > f.minFrac && fracStr.endsWith("0")) fracStr = fracStr.slice(0, -1);
  intStr = intStr.replace(/^0+/, "");
  if (intStr.length < f.minInt) intStr = intStr.padStart(f.minInt, "0");
  if (f.group > 0 && intStr.length > f.group) {
    const parts: string[] = [];
    for (let k = intStr.length; k > 0; k -= f.group) parts.unshift(intStr.slice(Math.max(0, k - f.group), k));
    intStr = parts.join(",");
  }
  const zero = scaled === 0n;
  s = (intStr || (fracStr ? "" : "0")) + (fracStr ? `.${fracStr}` : "");
  if (s === "") s = "0";
  return `${negative && !zero ? "-" : ""}${f.prefix}${s}${f.suffix}`;
}

// ---------------------------------------------------------------------------------------------
// java.time

export class JDuration {
  constructor(readonly nanos: bigint) {}
}
export class JInstant {
  constructor(readonly nanos: bigint) {}
}
export class JUri {
  constructor(readonly s: string) {}
}
/** java.net.URL as a value (links, names): opening it stays blocked (mods can't reach the network). */
export class JUrl {
  constructor(readonly s: string) {}
}

const N = (v: unknown): bigint => (typeof v === "bigint" ? v : BigInt(Math.trunc(Number(v))));
const MS = 1_000_000n, SEC = 1_000_000_000n;

function durationString(d: JDuration): string {
  if (d.nanos === 0n) return "PT0S";
  const neg = d.nanos < 0n;
  let n = neg ? -d.nanos : d.nanos;
  const h = n / (3600n * SEC);
  n -= h * 3600n * SEC;
  const m = n / (60n * SEC);
  n -= m * 60n * SEC;
  const sec = n / SEC;
  const frac = n % SEC;
  const sign = neg ? "-" : "";
  let out = "PT";
  if (h) out += `${sign}${h}H`;
  if (m) out += `${sign}${m}M`;
  if (sec || frac) out += `${sign}${sec}${frac ? `.${frac.toString().padStart(9, "0").replace(/0+$/, "")}` : ""}S`;
  return out;
}

export const isTextObject = (v: unknown): boolean => v instanceof JDecimalFormat || v instanceof JDuration || v instanceof JInstant || v instanceof JUri || v instanceof JUrl || v instanceof JDecimalSymbols;

/** java.text.DecimalFormatSymbols: the US symbols DecimalFormat uses here (setters change nothing). */
export class JDecimalSymbols {
  /** setDecimalSeparator('.') & co.: the mod's own symbols over the defaults. */
  own: Record<string, string | number> = {};
}
const SYMBOL_CHARS: Record<string, string> = { getDecimalSeparator: ".", getGroupingSeparator: ",", getMinusSign: "-", getPercent: "%", getZeroDigit: "0", getDigit: "#", getPatternSeparator: ";", getPerMill: "\u2030", getMonetaryDecimalSeparator: "." };
const SYMBOL_STRINGS: Record<string, string> = { getInfinity: "\u221e", getNaN: "NaN", getExponentSeparator: "E", getCurrencySymbol: "$", getInternationalCurrencySymbol: "USD" };

export function textInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JDecimalSymbols) return cls === "java/text/DecimalFormatSymbols" || cls === "java/lang/Cloneable";
  if (v instanceof JDecimalFormat) return cls === "java/text/DecimalFormat" || cls === "java/text/NumberFormat" || cls === "java/text/Format";
  if (v instanceof JDuration) return cls === "java/time/Duration" || cls === "java/time/temporal/TemporalAmount" || cls === "java/lang/Comparable";
  if (v instanceof JInstant) return cls === "java/time/Instant" || cls === "java/time/temporal/Temporal" || cls === "java/lang/Comparable";
  if (v instanceof JUri) return cls === "java/net/URI" || cls === "java/lang/Comparable";
  if (v instanceof JUrl) return cls === "java/net/URL";
  return undefined;
}

export function textConstruct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  if (owner === "java/text/DecimalFormatSymbols" && (desc === "()V" || desc === "(Ljava/util/Locale;)V")) return new JDecimalSymbols();
  if (owner === "java/text/DecimalFormat") {
    if (desc === "()V") return new JDecimalFormat(null);
    if (desc.startsWith("(Ljava/lang/String;")) return new JDecimalFormat(vm.str(args[0]));
  }
  if (owner === "java/net/URI" && desc === "(Ljava/lang/String;)V") return uri(vm.str(args[0]), vm);
  if (owner === "java/net/URL" && desc === "(Ljava/lang/String;)V") {
    try {
      return new JUrl(new URL(vm.str(args[0])).toString());
    } catch {
      vm.throwJava("java/net/MalformedURLException", vm.str(args[0]));
    }
  }
  return NOT_TEXT;
}

function uri(s: string, vm: VM): JUri {
  if (/\s/.test(s.trim()) || s.trim() !== s) vm.throwJava("java/net/URISyntaxException", `Illegal character in: ${s}`);
  return new JUri(s);
}

const parsed = (u: JUri): URL | null => {
  try {
    return new URL(u.s);
  } catch {
    return null;
  }
};

export function textInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  switch (owner) {
    case "java/text/DecimalFormatSymbols":
      if (name === "getInstance") return new JDecimalSymbols();
      break;
    case "java/text/NumberFormat":
    case "java/text/DecimalFormat":
      if (name === "getInstance" || name === "getNumberInstance") return new JDecimalFormat("#,##0.###");
      if (name === "getIntegerInstance") return new JDecimalFormat("#,##0");
      if (name === "getPercentInstance") return new JDecimalFormat("#,##0%");
      break;
    case "java/time/Duration":
      switch (name) {
        case "ofNanos":
          return new JDuration(N(args[0]));
        case "ofMillis":
          return new JDuration(N(args[0]) * MS);
        case "ofSeconds":
          return new JDuration(N(args[0]) * SEC + (args.length > 1 ? N(args[1]) : 0n));
        case "ofMinutes":
          return new JDuration(N(args[0]) * 60n * SEC);
        case "ofHours":
          return new JDuration(N(args[0]) * 3600n * SEC);
        case "ofDays":
          return new JDuration(N(args[0]) * 86400n * SEC);
        case "between":
          return new JDuration((args[1] as JInstant).nanos - (args[0] as JInstant).nanos);
      }
      break;
    case "java/time/Instant":
      switch (name) {
        case "now":
          return new JInstant(BigInt(Math.round((performance.timeOrigin + performance.now()) * 1000)) * 1000n);
        case "ofEpochMilli":
          return new JInstant(N(args[0]) * MS);
        case "ofEpochSecond":
          return new JInstant(N(args[0]) * SEC + (args.length > 1 ? N(args[1]) : 0n));
      }
      break;
    case "java/net/URI":
      if (name === "create") return uri(vm.str(args[0]), vm);
      break;
  }
  void desc;
  return NOT_TEXT;
}

export function textGetStatic(owner: string, name: string): unknown {
  if (owner === "java/time/Duration" && name === "ZERO") return new JDuration(0n);
  if (owner === "java/time/Instant" && name === "EPOCH") return new JInstant(0n);
  return NOT_TEXT;
}

export function textInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (self instanceof JDecimalSymbols) {
    const own = name.startsWith("get") ? self.own[name.slice(3)] : undefined;
    if (own !== undefined) return own;
    if (Object.hasOwn(SYMBOL_CHARS, name)) return SYMBOL_CHARS[name].charCodeAt(0);
    if (Object.hasOwn(SYMBOL_STRINGS, name)) return SYMBOL_STRINGS[name];
    if (name.startsWith("set")) {
      self.own[name.slice(3)] = args[0] as string | number;
      return undefined;
    }
    if (name === "clone") return Object.assign(new JDecimalSymbols(), { own: { ...self.own } });
    if (name === "equals") return args[0] instanceof JDecimalSymbols ? 1 : 0;
    if (name === "hashCode") return 0;
    return NOT_TEXT;
  }
  if (self instanceof JDecimalFormat) {
    switch (name) {
      case "format": {
        const v = args[0];
        if (desc.startsWith("(J")) return formatDecimal(self, N(v));
        if (desc.startsWith("(D")) return formatDecimal(self, v as number);
        // format(Object): a boxed number
        const b = v as { cls?: string; v?: unknown };
        if (b && typeof b === "object" && "v" in b) return typeof b.v === "bigint" ? formatDecimal(self, b.v) : formatDecimal(self, Number(b.v));
        return formatDecimal(self, Number(v));
      }
      case "applyPattern":
        self.apply(vm.str(args[0]));
        return undefined;
      case "setRoundingMode":
        self.rounding = args[0] instanceof JObject ? String(args[0].fields.get("@name")) : vm.str(args[0]);
        return undefined;
      case "setMaximumFractionDigits":
        self.maxFrac = Math.max(0, args[0] as number);
        self.minFrac = Math.min(self.minFrac, self.maxFrac);
        return undefined;
      case "setMinimumFractionDigits":
        self.minFrac = Math.max(0, args[0] as number);
        self.maxFrac = Math.max(self.maxFrac, self.minFrac);
        return undefined;
      case "setMinimumIntegerDigits":
        self.minInt = Math.max(0, args[0] as number);
        return undefined;
      case "setGroupingUsed":
        self.group = args[0] ? self.group || 3 : 0;
        return undefined;
      case "setGroupingSize":
        self.group = args[0] as number;
        return undefined;
      case "setDecimalFormatSymbols":
      case "setParseIntegerOnly":
      case "setMaximumIntegerDigits":
        return undefined;
      case "getMaximumFractionDigits":
        return self.maxFrac;
      case "getMinimumFractionDigits":
        return self.minFrac;
      case "parse": {
        const n = Number(vm.str(args[0]).replace(/,/g, "").replace(self.prefix, "").replace(self.suffix, ""));
        if (Number.isNaN(n)) vm.throwJava("java/text/ParseException", `Unparseable number: "${vm.str(args[0])}"`);
        return box("D", n);
      }
    }
    return NOT_TEXT;
  }
  if (self instanceof JDuration) {
    const d = self.nanos;
    switch (name) {
      case "toNanos":
        return d;
      case "toMillis":
        return d / MS;
      case "getSeconds":
      case "toSeconds":
        return d >= 0n ? d / SEC : -((-d + SEC - 1n) / SEC);
      case "getNano":
        return Number(((d % SEC) + SEC) % SEC);
      case "toMinutes":
        return d / (60n * SEC);
      case "toHours":
        return d / (3600n * SEC);
      case "toDays":
        return d / (86400n * SEC);
      case "isZero":
        return d === 0n ? 1 : 0;
      case "isNegative":
        return d < 0n ? 1 : 0;
      case "isPositive":
        return d > 0n ? 1 : 0;
      case "plus":
        return new JDuration(d + (args[0] as JDuration).nanos);
      case "minus":
        return new JDuration(d - (args[0] as JDuration).nanos);
      case "plusMillis":
        return new JDuration(d + N(args[0]) * MS);
      case "plusSeconds":
        return new JDuration(d + N(args[0]) * SEC);
      case "multipliedBy":
        return new JDuration(d * N(args[0]));
      case "dividedBy":
        return args[0] instanceof JDuration ? d / args[0].nanos : new JDuration(d / N(args[0]));
      case "negated":
        return new JDuration(-d);
      case "abs":
        return new JDuration(d < 0n ? -d : d);
      case "compareTo":
        return d < (args[0] as JDuration).nanos ? -1 : d > (args[0] as JDuration).nanos ? 1 : 0;
      case "equals":
        return args[0] instanceof JDuration && args[0].nanos === d ? 1 : 0;
      case "hashCode":
        return Number(d & 0x7fffffffn);
      case "toString":
        return durationString(self);
    }
    return NOT_TEXT;
  }
  if (self instanceof JInstant) {
    const t = self.nanos;
    switch (name) {
      case "toEpochMilli":
        return t / MS;
      case "getEpochSecond":
        return t / SEC;
      case "getNano":
        return Number(t % SEC);
      case "plus":
        return new JInstant(t + (args[0] as JDuration).nanos);
      case "minus":
        return new JInstant(t - (args[0] as JDuration).nanos);
      case "plusMillis":
        return new JInstant(t + N(args[0]) * MS);
      case "plusSeconds":
        return new JInstant(t + N(args[0]) * SEC);
      case "isAfter":
        return t > (args[0] as JInstant).nanos ? 1 : 0;
      case "isBefore":
        return t < (args[0] as JInstant).nanos ? 1 : 0;
      case "compareTo":
        return t < (args[0] as JInstant).nanos ? -1 : t > (args[0] as JInstant).nanos ? 1 : 0;
      case "equals":
        return args[0] instanceof JInstant && args[0].nanos === t ? 1 : 0;
      case "hashCode":
        return Number(t & 0x7fffffffn);
      case "toString":
        return new Date(Number(t / MS)).toISOString();
    }
    return NOT_TEXT;
  }
  if (self instanceof JUri) {
    const u = parsed(self);
    switch (name) {
      case "toString":
      case "toASCIIString":
        return self.s;
      case "getScheme":
        return u ? u.protocol.replace(/:$/, "") : null;
      case "getHost":
        return u?.hostname || null;
      case "getPort":
        return u?.port ? Number(u.port) : -1;
      case "getPath":
      case "getRawPath":
        return u ? decodeURIComponent(u.pathname) : self.s;
      case "getQuery":
      case "getRawQuery":
        return u?.search ? u.search.slice(1) : null;
      case "getFragment":
        return u?.hash ? u.hash.slice(1) : null;
      case "isAbsolute":
        return u ? 1 : 0;
      case "resolve":
        try {
          return new JUri(new URL(vm.str(args[0]), self.s).toString());
        } catch {
          return new JUri(vm.str(args[0]));
        }
      case "equals":
        return args[0] instanceof JUri && args[0].s === self.s ? 1 : 0;
      case "hashCode":
        return vm.identityHash(self);
      case "compareTo":
        return self.s < (args[0] as JUri).s ? -1 : self.s > (args[0] as JUri).s ? 1 : 0;
      case "toURL":
        return new JUrl(self.s);
    }
    return NOT_TEXT;
  }
  if (self instanceof JUrl) {
    const u = parsed(new JUri(self.s));
    switch (name) {
      case "toString":
      case "toExternalForm":
        return self.s;
      case "getProtocol":
        return u ? u.protocol.replace(/:$/, "") : "";
      case "getHost":
        return u?.hostname ?? "";
      case "getPort":
        return u?.port ? Number(u.port) : -1;
      case "getPath":
        return u?.pathname ?? "";
      case "getFile":
        return u ? u.pathname + u.search : "";
      case "getQuery":
        return u?.search ? u.search.slice(1) : null;
      case "getRef":
        return u?.hash ? u.hash.slice(1) : null;
      case "toURI":
        return new JUri(self.s);
      case "equals":
        return args[0] instanceof JUrl && args[0].s === self.s ? 1 : 0;
      case "hashCode":
        return vm.identityHash(self);
      case "openStream":
      case "openConnection":
      case "getContent":
        // A catchable IOException (update checkers wrap this in try/catch): no network for mods here.
        return vm.throwJava("java/io/IOException", `network access is not available to mods (${self.s})`);
    }
    return NOT_TEXT;
  }
  return NOT_TEXT;
}

function box(d: string, v: unknown): unknown {
  return boxFn ? boxFn(d, v) : v;
}
let boxFn: ((d: string, v: unknown) => unknown) | null = null;
/** classlib's box (set by classlib to avoid an import cycle at load). */
export function setBox(f: (d: string, v: unknown) => unknown): void {
  boxFn = f;
}
