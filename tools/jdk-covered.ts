/**
 * Whether the runtime answers a java library member (`owner.name(desc)`, slashes) — a source scan of the
 * runtime's library files, shared by tools/mod-refs.ts (the build's census) and tools/real/jdk-recheck.ts
 * (re-checks an old run's census against today's runtime).
 */
import { readdirSync, readFileSync } from "node:fs";
import { checkBlocked, hasStatic } from "../src/runtime/classlib.ts";

// Every runtime source file (a library class answered in a file missing here counted as a gap: mhandles.ts).
const RUNTIME_DIR = new URL("../src/runtime/", import.meta.url);
const LIB_SRC = readdirSync(RUNTIME_DIR)
  .filter((f) => f.endsWith(".ts"))
  .map((f) => readFileSync(new URL(f, RUNTIME_DIR), "utf8"))
  .join("\n");
/** Members the runtime answers through a pattern the source scan can't see (a regex over names). */
const GENERIC: RegExp[] = [
  // Answered through patterns the scan can't read (each JVM-compared in test/jdk-gaps2.test.ts):
  /^java\/lang\/StringBuffer\./, // the StringBuilder methods (classlib.ts JStringBuilder.buffer)
  /^java\/nio\/charset\/Charset(De|En)coder\.(onMalformedInput|onUnmappableCharacter|replaceWith|reset)\(/,
  /^java\/util\/concurrent\/locks\/LockSupport\./, // threads.ts
  /^java\/util\/concurrent\/ConcurrentHashMap\.(forEach(Value|Key|Entry)?|keys|elements|mappingCount)\(/,
  /^java\/lang\/ref\/WeakReference\.refersTo\(/,
  /^java\/time\/temporal\/ChronoUnit\./,
  /^java\/util\/zip\/|^java\/util\/jar\/Jar(File|InputStream|OutputStream|Entry)\./, // jzip.ts
  /^java\/text\/(StringCharacterIterator|CharacterIterator|BreakIterator)\./,
  /^java\/util\/prefs\/Preferences\./,
  /^java\/io\/Pushback(InputStream|Reader)\./,
  /^java\/awt\/(image\/(BufferedImage|ColorModel|DirectColorModel|Raster|WritableRaster)|Color|Graphics2?D?|Rectangle|Point|Dimension|Insets|geom\/(Point2D|Rectangle2D)(\$Float|\$Double)?)\./, // jawt.ts
  /^javax\/imageio\/ImageIO\.(read|write|get(Reader|Writer)FormatNames)\(/,
  // Empty JDK bases a mod class extends, and their methods (classlib.ts initSuper, jmore.ts):
  /^java\/util\/(Observable|Spliterators\$Abstract(Int)?Spliterator|concurrent\/locks\/AbstractQueuedSynchronizer|concurrent\/ForkJoinWorkerThread|TimerTask)\./,
  /^java\/io\/Filter(Writer|Reader)\.<init>/,
  /^java\/nio\/file\/SimpleFileVisitor\./,
  // Reached only through something this runtime answers "not here" to (Desktop.getDesktop() throws as
  // on a headless JVM; the watch service never reports events; file attribute views are absent = null):
  /^java\/awt\/Desktop\./,
  /^java\/nio\/file\/(WatchEvent|WatchKey)\./,
  /^java\/nio\/file\/attribute\/(Acl|Dos|Posix)File(AttributeView|Attributes)\./,
  /^java\/io\/InputStreamReader\.getEncoding\(/,
  /^java\/nio\/file\/FileSystem\.getRootDirectories\(/,
  /^java\/lang\/(Module\.getLayer|ModuleLayer\.)/,
  /^java\/lang\/invoke\/MethodHandleProxies\.asInterfaceInstance\(/,
  /^java\/lang\/management\/ThreadMXBean\.dumpAllThreads\(/,
  /^java\/math\/BigDecimal\.toBigInteger(Exact)?\(/,
  /^java\/lang\/Package\.getSpecificationVersion\(/,
  /^java\/text\/DecimalFormatSymbols\.set/,
  /^java\/lang\/invoke\/VarHandle\./, /^java\/lang\/invoke\/MethodHandles(\$Lookup)?\.(find(Static)?VarHandle|arrayElementVarHandle)\(/,
  /^java\/beans\/(Introspector|BeanInfo|PropertyDescriptor)\./,
  /^java\/text\/MessageFormat\./, /^java\/text\/DateFormat\.get(DateTime|Date|Time)Instance\(\)/,
  /^java\/security\/DigestInputStream\./,
  /^java\/lang\/management\/GarbageCollectorMXBean\./, // getGarbageCollectorMXBeans() is an empty list here
  // Signature-polymorphic: any descriptor (mhandles.ts).
  /^java\/lang\/invoke\/MethodHandle\.(invoke|invokeExact)\(/,
  /^java\/math\/BigDecimal\.valueOf\(/,
  /^java\/util\/(NavigableMap|TreeMap|SortedMap|ConcurrentSkipListMap)\.(floor|ceiling|lower|higher)(Entry|Key)\(/,
];

export function jdkCovered(key: string): boolean {
  if (GENERIC.some((r) => r.test(key))) return true;
  const dot = key.indexOf(".");
  const owner = key.slice(0, dot);
  const member = key.slice(dot + 1);
  const name0 = member.slice(0, member.indexOf("("));
  if (hasStatic(key)) return true;
  // Blocked members are the scanner's business (SECURITY rules), not a coverage gap.
  try {
    checkBlocked(owner, name0);
  } catch {
    return true;
  }
  // Generic paths: functional interfaces (lambdas, or mod classes implementing them), exception and
  // base-class constructors, PrintStream printing, StringBuilder by name.
  if (/^java\/util\/function\/|^java\/lang\/Runnable$|^java\/util\/Comparator$|^java\/util\/concurrent\/Callable$/.test(owner) && !member.startsWith("<init>")) return true;
  if (member.startsWith("<init>") && (/(Exception|Error|Throwable)$/.test(owner) || ["java/lang/Object", "java/lang/Enum", "java/lang/Record"].includes(owner))) return true;
  if (owner === "java/io/PrintStream" && /^print(ln)?$/.test(name0)) return true;
  if (owner === "java/lang/StringBuilder" && LIB_SRC.includes(`"${name0}`)) return true;
  if (LIB_SRC.includes(`name === "${name0}"`) && LIB_SRC.includes(`"${owner}"`)) return true;
  if (member.startsWith("<init>")) {
    return LIB_SRC.includes(`"${key.slice(0, dot)}${member.slice(6)}"`) || LIB_SRC.includes(`${key.slice(0, dot)}${member.slice(6)}`);
  }
  const name = member.slice(0, member.indexOf("("));
  return LIB_SRC.includes(`"${member}"`) || LIB_SRC.includes(`${key}`) || LIB_SRC.includes(`case "${name}":`) || (/^(equals|hashCode|toString|getClass)\(/.test(member));
}

