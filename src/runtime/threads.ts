/**
 * Threads, locks and class loaders, the single-threaded way (like the executors in jutil.ts):
 *
 *   Thread.currentThread()      the game thread (name "Render thread"); harmless queries answer
 *   new Thread(task).start()    runs the task right away, on the game thread, within the mod's budget
 *   ReentrantLock / ReadWriteLock  always free (one thread): lock/unlock do nothing
 *   ClassLoader                 getResourceAsStream reads the mod's own jar resources (read only,
 *                               preloaded at load: JSON, properties, text); loadClass = Class.forName
 *                               without initialization. Nothing reaches the device or the game.
 */
import { HostError, JArray, JClassRef, JObject } from "./values.ts";
import { JIterator, type VM } from "./classlib.ts";
import { JInStream } from "./vfs.ts";

export const NOT_THREAD = Symbol("not thread");

export class JThread {
  started = false;
  constructor(
    public name: string,
    readonly task: unknown,
    readonly current = false,
  ) {}
}
export class JLock {
  holds = 0;
  /** ReadWriteLock: its two locks (the same objects every time, as in Java). */
  read: JLock | null = null;
  write: JLock | null = null;
  constructor(readonly kind: "lock" | "rw" | "condition") {}
}
export class JClassLoader {}
/** java.lang.ThreadGroup: a name and a parent; nothing runs in it (Night Config, Advancement Plaques). */
export class JThreadGroup {
  constructor(
    readonly name: string,
    readonly parent: JThreadGroup | null,
  ) {}
}
export const MAIN_GROUP = new JThreadGroup("main", null);
/** Thread.ofVirtual() / ofPlatform(): a builder whose threads run as tasks here (Fzzy Config, Particle Core). */
export class JThreadBuilder {
  name = "Thread-0";
  counter = -1;
  constructor(readonly virtual: boolean) {}
  nextName(): string {
    return this.counter < 0 ? this.name : `${this.name}${this.counter++}`;
  }
}
/** ThreadLocal: one thread, so one value. */
export class JThreadLocal {
  set = false;
  value: unknown = null;
  constructor(readonly initial: unknown) {}
}
/** A stack frame for getStackTrace() (Kotlin's null-check messages read the caller's names). */
export class JStackFrame {
  constructor(
    readonly cls: string,
    readonly method: string,
  ) {}
}

const GAME_THREAD = new JThread("Render thread", null, true);
const LOADER = new JClassLoader();

export const isThreadObject = (v: unknown): boolean => v instanceof JThreadGroup || v instanceof JThreadBuilder || v instanceof JThread || v instanceof JLock || v instanceof JClassLoader || v instanceof JThreadLocal || v instanceof JStackFrame;

/**
 * Thread.getStackTrace: getStackTrace itself, then the interpreted methods running (innermost first), as
 * Java gives them (Kotlin's null-check messages skip its own Intrinsics frames to name the caller).
 * Padded with placeholder frames so code that indexes a fixed depth still finds one.
 */
export function stackTrace(vm?: unknown): JArray {
  const live = (vm as { callStack?(): { cls: string; method: string }[] } | undefined)?.callStack?.() ?? [];
  const frames = [new JStackFrame("java.lang.Thread", "getStackTrace"), ...live.map((f) => new JStackFrame(f.cls, f.method))];
  while (frames.length < 8) frames.push(new JStackFrame("mod.Caller", "call"));
  return new JArray("[Ljava/lang/StackTraceElement;", frames);
}

export function threadInstanceOf(v: unknown, cls: string): boolean | undefined {
  if (v instanceof JThread) return cls === "java/lang/Thread" || cls === "java/lang/Runnable";
  if (v instanceof JLock)
    return v.kind === "rw" ? cls === "java/util/concurrent/locks/ReentrantReadWriteLock" || cls === "java/util/concurrent/locks/ReadWriteLock" : v.kind === "condition" ? cls === "java/util/concurrent/locks/Condition" : cls === "java/util/concurrent/locks/ReentrantLock" || cls === "java/util/concurrent/locks/Lock";
  if (v instanceof JClassLoader) return cls === "java/lang/ClassLoader";
  if (v instanceof JThreadGroup) return cls === "java/lang/ThreadGroup" || cls === "java/lang/Thread$UncaughtExceptionHandler";
  if (v instanceof JThreadBuilder) return cls === "java/lang/Thread$Builder" || cls === (v.virtual ? "java/lang/Thread$Builder$OfVirtual" : "java/lang/Thread$Builder$OfPlatform");
  if (v instanceof JThreadLocal) return cls === "java/lang/ThreadLocal";
  if (v instanceof JStackFrame) return cls === "java/lang/StackTraceElement";
  return undefined;
}

/** Resources and class lookups a mod's class loader needs from the interpreter. */
interface LoaderVM extends VM {
  resource?(name: string): Uint8Array | null;
  forNameNoInit?(name: string): unknown;
}

/**
 * A started thread's task runs at once on the game thread. When it would block a second time (sleep,
 * LockSupport.park: a watcher loop waiting for work that can't come), it ends there: one pass of
 * the loop runs, a one-off delayed task still runs, and the game never spins.
 */
class ThreadParked extends Error {}
const running: { blocks: number }[] = [];
function blockPoint(): void {
  const t = running[running.length - 1];
  if (t && ++t.blocks > 1) throw new ThreadParked("background thread stopped where it would wait");
}
/**
 * A call that would block until something happens that never will here (WatchService.take): a
 * background thread ends there; on the game thread it's an InterruptedException (never a hang).
 */
export function blockForever(vm: VM): never {
  if (running.length) throw new ThreadParked("background thread stopped where it would wait forever");
  vm.throwJava("java/lang/InterruptedException", "would wait forever (nothing changes mod files here)");
}
/**
 * A task the page's clock runs later (java.util.Timer, CompletableFuture.delayedExecutor): as a background
 * thread, and nothing it throws or overruns reaches the page. Run 49134420851: Euphoria Patcher's logging
 * timer ran past the instruction budget, the page error stopped the game and shard 8 never got a world.
 * Returns false when the task failed (the caller stops repeating it).
 */
export function runLater(vm: VM, what: string, run: () => void): boolean {
  try {
    runInThread(run);
    return true;
  } catch (e) {
    vm.log(`limit: background task ${what} stopped: ${e instanceof Error ? e.message : String(e)}`.slice(0, 400));
    return false;
  }
}

function runInThread(run: () => void): void {
  running.push({ blocks: 0 });
  try {
    run();
  } catch (e) {
    if (!(e instanceof ThreadParked)) throw e;
  } finally {
    running.pop();
  }
}

function runTask(t: JThread, vm: VM): void {
  if (t.started) vm.throwJava("java/lang/IllegalThreadStateException", null);
  t.started = true;
  if (t.task !== null && t.task !== undefined) runInThread(() => vm.callVirtual(t.task, "run", "()V", []));
}

export function threadConstruct(owner: string, desc: string, args: unknown[], vm: VM): unknown {
  switch (`${owner}${desc}`) {
    case "java/lang/Thread()V":
      return new JThread("Thread-0", null);
    case "java/lang/Thread(Ljava/lang/Runnable;)V":
      return new JThread("Thread-0", args[0]);
    case "java/lang/Thread(Ljava/lang/Runnable;Ljava/lang/String;)V":
      return new JThread(vm.str(args[1]), args[0]);
    case "java/lang/Thread(Ljava/lang/String;)V":
      return new JThread(vm.str(args[0]), null);
    case "java/lang/Thread(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;Ljava/lang/String;)V":
      return new JThread(vm.str(args[2]), args[1]);
    case "java/lang/ThreadGroup(Ljava/lang/String;)V":
      return new JThreadGroup(vm.str(args[0]), MAIN_GROUP);
    case "java/lang/ThreadGroup(Ljava/lang/ThreadGroup;Ljava/lang/String;)V":
      return new JThreadGroup(vm.str(args[1]), (args[0] as JThreadGroup | null) ?? MAIN_GROUP);
    case "java/lang/Thread(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;)V":
      return new JThread("Thread-0", args[1]);
    case "java/lang/Thread(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;Ljava/lang/String;J)V":
    case "java/lang/Thread(Ljava/lang/ThreadGroup;Ljava/lang/Runnable;Ljava/lang/String;JZ)V":
      return new JThread(vm.str(args[2]), args[1]);
    case "java/lang/ThreadLocal()V":
    case "java/lang/InheritableThreadLocal()V":
      return new JThreadLocal(null);
    case "java/util/concurrent/locks/ReentrantLock()V":
    case "java/util/concurrent/locks/ReentrantLock(Z)V":
      return new JLock("lock");
    case "java/util/concurrent/locks/ReentrantReadWriteLock()V":
    case "java/util/concurrent/locks/ReentrantReadWriteLock(Z)V":
      return new JLock("rw");
  }
  return NOT_THREAD;
}

export function threadInvokeStatic(owner: string, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (owner === "java/lang/ThreadLocal") return name === "withInitial" ? new JThreadLocal(args[0]) : NOT_THREAD;
  if (owner === "java/util/concurrent/locks/LockSupport") {
    if (name === "unpark" || name === "setCurrentBlocker") return undefined;
    if (name === "getBlocker") return null;
    if (/^park(Nanos|Until)?$/.test(name)) {
      blockPoint(); // on the game thread a park returns at once (Java allows spurious returns)
      return undefined;
    }
    return NOT_THREAD;
  }
  if (owner !== "java/lang/Thread") return NOT_THREAD;
  switch (name) {
    case "ofVirtual":
    case "ofPlatform":
      return new JThreadBuilder(name === "ofVirtual");
    case "startVirtualThread": {
      const t = new JThread("virtual", args[0]);
      runTask(t, vm);
      return t;
    }
    case "currentThread":
      return GAME_THREAD;
    case "sleep":
      blockPoint();
      return undefined; // one thread: nothing to wait for (and the game must not stall)
    case "onSpinWait":
    case "yield":
      return undefined;
    case "interrupted":
      return 0;
    case "holdsLock":
      return 1;
    case "dumpStack":
      return undefined;
  }
  void desc;
  void args;
  void vm;
  return NOT_THREAD;
}

export function threadInvokeVirtual(self: unknown, name: string, desc: string, args: unknown[], vm: VM): unknown {
  if (self instanceof JThreadGroup) {
    switch (name) {
      case "getName":
        return self.name;
      case "getParent":
        return self.parent;
      case "activeCount":
      case "activeGroupCount":
        return 0;
      case "getMaxPriority":
        return 10;
      case "isDaemon":
      case "isDestroyed":
        return 0;
      case "setDaemon":
      case "setMaxPriority":
      case "interrupt":
      case "destroy":
        return undefined;
      case "uncaughtException":
        vm.log(`uncaught in a task of thread group ${self.name}: ${String(args[1])}`);
        return undefined;
      case "toString":
        return `java.lang.ThreadGroup[name=${self.name},maxpri=10]`;
    }
    return NOT_THREAD;
  }
  if (self instanceof JThreadBuilder) {
    switch (name) {
      case "name":
        self.name = vm.str(args[0]);
        if (args.length > 1) self.counter = Number(args[1]);
        return self;
      case "daemon":
      case "priority":
      case "group":
      case "inheritInheritableThreadLocals":
      case "uncaughtExceptionHandler":
      case "stackSize":
        return self;
      case "unstarted":
        return new JThread(self.nextName(), args[0]);
      case "start": {
        const t = new JThread(self.nextName(), args[0]);
        runTask(t, vm);
        return t;
      }
      case "factory":
        // A ThreadFactory: newThread(r) makes an unstarted thread (the caller starts it).
        return new JThreadBuilder(self.virtual);
      case "newThread":
        return new JThread(self.nextName(), args[0]);
    }
    return NOT_THREAD;
  }
  if (self instanceof JThread) {
    switch (name) {
      case "start":
        if (self.current) vm.throwJava("java/lang/IllegalThreadStateException", null);
        runTask(self, vm);
        return undefined;
      case "run":
        if (self.task) vm.callVirtual(self.task, "run", "()V", []);
        return undefined;
      case "getName":
        return self.name;
      case "setName":
        if (!self.current) self.name = vm.str(args[0]);
        return undefined;
      case "getId":
      case "threadId":
        return self.current ? 1n : 2n;
      case "isAlive":
        return self.current ? 1 : 0;
      case "isDaemon":
      case "isInterrupted":
      case "isVirtual":
        return 0;
      case "setDaemon":
      case "setPriority":
      case "interrupt":
      case "setUncaughtExceptionHandler":
      case "setContextClassLoader":
      case "join":
        return undefined;
      case "getPriority":
        return 5;
      case "getContextClassLoader":
        return LOADER;
      case "getStackTrace":
        return stackTrace(vm);
      case "getThreadGroup":
        return MAIN_GROUP;
      case "toString":
        return `Thread[#${self.current ? 1 : 2},${self.name},5,main]`;
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
    }
    return NOT_THREAD;
  }
  if (self instanceof JLock) {
    switch (name) {
      case "lock":
      case "lockInterruptibly":
        self.holds++;
        return undefined;
      case "unlock":
        if (self.holds === 0) vm.throwJava("java/lang/IllegalMonitorStateException", null);
        self.holds--;
        return undefined;
      case "tryLock":
        self.holds++;
        return 1;
      case "isLocked":
      case "isHeldByCurrentThread":
        return self.holds > 0 ? 1 : 0;
      case "isWriteLocked":
      case "isWriteLockedByCurrentThread":
        return (self.write?.holds ?? 0) > 0 ? 1 : 0;
      case "getHoldCount":
        return self.holds;
      case "getReadLockCount":
        return self.read?.holds ?? 0;
      case "readLock":
        return (self.read ??= new JLock("lock"));
      case "writeLock":
        return (self.write ??= new JLock("lock"));
      case "newCondition":
        return new JLock("condition");
      case "await":
      case "awaitUninterruptibly":
        return desc.endsWith(")Z") ? 1 : desc.endsWith(")J") ? 0n : undefined; // nothing else can signal: return at once
      case "signal":
      case "signalAll":
        return undefined;
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
      case "toString":
        return "java.util.concurrent.locks.ReentrantLock";
    }
    return NOT_THREAD;
  }
  if (self instanceof JThreadLocal) {
    switch (name) {
      case "get":
        if (!self.set) {
          self.value = self.initial !== null ? vm.callVirtual(self.initial, "get", "()Ljava/lang/Object;", []) : null;
          self.set = true;
        }
        return self.value;
      case "set":
        self.value = args[0];
        self.set = true;
        return undefined;
      case "remove":
        self.set = false;
        self.value = null;
        return undefined;
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
    }
    return NOT_THREAD;
  }
  if (self instanceof JStackFrame) {
    switch (name) {
      case "getClassName":
        return self.cls;
      case "getMethodName":
        return self.method;
      case "getFileName":
        return null;
      case "getLineNumber":
        return -1;
      case "isNativeMethod":
        return 0;
      case "toString":
        return `${self.cls}.${self.method}(Unknown Source)`;
    }
    return NOT_THREAD;
  }
  if (self instanceof JClassLoader) {
    const lvm = vm as LoaderVM;
    switch (name) {
      case "getResourceAsStream": {
        const bytes = lvm.resource?.(vm.str(args[0]).replace(/^\//, "")) ?? null;
        return bytes ? new JInStream(bytes) : null;
      }
      case "getResource":
        return null; // URLs aren't supported; getResourceAsStream is
      case "getResources":
        return emptyEnumeration();
      case "loadClass": {
        if (!lvm.forNameNoInit) throw new HostError("UNSUPPORTED", "ClassLoader.loadClass outside a mod runtime");
        return lvm.forNameNoInit(vm.str(args[0]));
      }
      case "getParent":
        return null;
      case "getName":
        return "app";
      case "hashCode":
        return vm.identityHash(self);
      case "equals":
        return args[0] === self ? 1 : 0;
      case "toString":
        return "ClassLoader[mod]";
    }
    return NOT_THREAD;
  }
  return NOT_THREAD;
}

function emptyEnumeration(): unknown {
  return new JIterator([]); // an Enumeration too (hasMoreElements / nextElement)
}

/** Class methods the class loader story needs: getClassLoader, getResourceAsStream (relative to the class's package). */
export function classLoaderMethod(c: JClassRef, name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "getClassLoader":
      return LOADER;
    case "getResourceAsStream": {
      const n = vm.str(args[0]);
      const pkg = c.name.includes("/") ? c.name.slice(0, c.name.lastIndexOf("/") + 1) : "";
      const path = n.startsWith("/") ? n.slice(1) : pkg + n;
      const bytes = (vm as LoaderVM).resource?.(path) ?? null;
      return bytes ? new JInStream(bytes) : null;
    }
    case "getResource":
      return null;
  }
  return NOT_THREAD;
}

/** Whether a mod object's class extends `cls` (a Java class). */
export function extendsClass(self: JObject, vm: VM, cls: string): boolean {
  const v = vm as { modClass?(n: string): { superName: string | null } | null };
  let sup = self.cls.superName;
  for (let i = 0; sup && i < 32; i++) {
    if (sup === cls) return true;
    sup = v.modClass?.(sup)?.superName ?? null;
  }
  return false;
}

/** ThreadLocal's own methods on a mod subclass (it overrides initialValue()). */
export function threadLocalSubclassMethod(self: JObject, name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "get":
      if (!self.fields.has("@tlSet")) {
        self.fields.set("@tlValue", vm.callVirtual(self, "initialValue", "()Ljava/lang/Object;", []));
        self.fields.set("@tlSet", true);
      }
      return self.fields.get("@tlValue") ?? null;
    case "set":
      self.fields.set("@tlValue", args[0]);
      self.fields.set("@tlSet", true);
      return undefined;
    case "remove":
      self.fields.delete("@tlSet");
      self.fields.delete("@tlValue");
      return undefined;
    case "initialValue":
      return null;
  }
  return NOT_THREAD;
}

/** Whether a mod object's class extends java.lang.Thread. */
export function extendsThread(self: JObject, vm: VM): boolean {
  const v = vm as { modClass?(n: string): { superName: string | null } | null };
  let sup = self.cls.superName;
  for (let i = 0; sup && i < 32; i++) {
    if (sup === "java/lang/Thread") return true;
    sup = v.modClass?.(sup)?.superName ?? null;
  }
  return false;
}

/** Thread's own methods on a mod class extending Thread: start() runs its run() at once. */
export function threadSubclassMethod(self: JObject, name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "start":
      if (self.fields.get("@started")) vm.throwJava("java/lang/IllegalThreadStateException", null);
      self.fields.set("@started", true);
      runInThread(() => vm.callVirtual(self, "run", "()V", []));
      return undefined;
    case "getName":
      return self.fields.get("@threadName") ?? "Thread-0";
    case "setName":
      self.fields.set("@threadName", vm.str(args[0]));
      return undefined;
    case "setDaemon":
    case "setPriority":
    case "interrupt":
    case "join":
    case "setUncaughtExceptionHandler":
    // Kotlin coroutines' scheduler workers (Veinminer): one loader here, setting it changes nothing.
    case "setContextClassLoader":
      return undefined;
    case "getId":
    case "threadId":
      return 1n;
    case "getPriority":
      return 5;
    case "isAlive":
    case "isDaemon":
    case "isInterrupted":
      return 0;
    case "getContextClassLoader":
      return LOADER;
  }
  return NOT_THREAD;
}
