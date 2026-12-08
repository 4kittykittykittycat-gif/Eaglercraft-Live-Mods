/**
 * java.lang.reflect.Proxy for mod code (loosened rules, owner 2026-12-08): Puzzles Lib's and
 * Architectury's event factories build their event invokers as proxies of a callback interface, with an
 * InvocationHandler (often Guava's AbstractInvocationHandler). A proxy here is a JProxy: every call on
 * it goes to the handler's invoke(proxy, method, args), as on the JVM.
 *
 * Account and session classes stay out of reach (classlib checkBlocked), proxies or not.
 */
import { type VM, box, unbox } from "./classlib.ts";
import { JArray, JClassRef, JObject, parseMethodDesc } from "./values.ts";

export const NOT_PROXY = Symbol("not proxy");

/** A proxy instance: the interfaces it implements and its InvocationHandler. */
export class JProxy {
  constructor(
    readonly interfaces: string[],
    readonly handler: unknown,
  ) {}
}

/** The java.lang.reflect.Method handed to the handler: the interface method that was called. */
export class JProxyMethod {
  constructor(
    readonly owner: string,
    readonly name: string,
    readonly desc: string,
  ) {}
}

export const isProxyObject = (v: unknown): boolean => v instanceof JProxy || v instanceof JProxyMethod;

export function proxyInstanceOf(v: unknown, cls: string, isSubtype: (from: string, to: string) => boolean): boolean | undefined {
  if (v instanceof JProxy) return cls === "java/lang/Object" || cls === "java/lang/reflect/Proxy" || v.interfaces.some((i) => i === cls || isSubtype(i, cls));
  if (v instanceof JProxyMethod) return cls === "java/lang/reflect/Method" || cls === "java/lang/reflect/Executable" || cls === "java/lang/reflect/AccessibleObject" || cls === "java/lang/reflect/Member";
  return undefined;
}

const ABSTRACT_HANDLER = "com/google/common/reflect/AbstractInvocationHandler";
const INVOKE = "invoke(Ljava/lang/Object;Ljava/lang/reflect/Method;[Ljava/lang/Object;)Ljava/lang/Object;";

function classOfDesc(d: string): JClassRef {
  if (d.length === 1) return new JClassRef({ Z: "boolean", B: "byte", C: "char", S: "short", I: "int", J: "long", F: "float", D: "double", V: "void" }[d] ?? d);
  return new JClassRef(d.startsWith("L") ? d.slice(1, -1) : d);
}

/** Proxy's static methods. */
export function proxyInvokeStatic(name: string, args: unknown[], vm: VM): unknown {
  switch (name) {
    case "newProxyInstance": {
      const ifaces = args[1] instanceof JArray ? (args[1].data as unknown[]).map((c) => (c instanceof JClassRef ? c.name : String(c))) : [];
      if (args[2] === null || args[2] === undefined) vm.throwJava("java/lang/NullPointerException", "h");
      return new JProxy(ifaces, args[2]);
    }
    case "isProxyClass":
      return 0;
    case "getInvocationHandler":
      if (!(args[0] instanceof JProxy)) vm.throwJava("java/lang/IllegalArgumentException", "not a proxy instance");
      return (args[0] as JProxy).handler;
  }
  return NOT_PROXY;
}

/**
 * A call on a proxy: the handler's invoke(proxy, Method, Object[]) with boxed arguments, the result
 * unboxed to the method's return type. A handler extending Guava's AbstractInvocationHandler (a library
 * class here) gets its equals/hashCode/toString and handleInvocation as Guava does.
 */
export function proxyCall(self: JProxy, owner: string, name: string, desc: string, args: unknown[], vm: VM, modImplements: (o: JObject, n: string, d: string) => boolean): unknown {
  const md = parseMethodDesc(desc);
  const method = new JProxyMethod(owner, name, desc);
  const boxed = md.params.length ? new JArray("[Ljava/lang/Object;", md.params.map((p, i) => box(p, args[i]))) : null;
  const h = self.handler;
  let out: unknown;
  if (h instanceof JObject && !modImplements(h, "invoke", INVOKE.slice("invoke".length)) && extendsAbstractHandler(h, vm)) {
    // Guava: Object methods answered here, the rest to handleInvocation(proxy, method, args).
    if (name === "equals" && desc === "(Ljava/lang/Object;)Z") return args[0] === self ? 1 : 0;
    if (name === "hashCode" && desc === "()I") return vm.identityHash(self);
    if (name === "toString" && desc === "()Ljava/lang/String;") return `${self.interfaces.map((i) => i.replace(/\//g, ".")).join(",")} proxy`;
    out = vm.callVirtual(h, "handleInvocation", "(Ljava/lang/Object;Ljava/lang/reflect/Method;[Ljava/lang/Object;)Ljava/lang/Object;", [self, method, boxed ?? new JArray("[Ljava/lang/Object;", [])]);
  } else {
    out = vm.callVirtual(h, "invoke", INVOKE.slice("invoke".length), [self, method, boxed]);
  }
  return md.ret === "V" ? undefined : unbox(md.ret, out, vm);
}

function extendsAbstractHandler(o: JObject, vm: VM): boolean {
  for (let n: string | null = o.cls.superName, k = 0; n && k < 32; k++) {
    if (n === ABSTRACT_HANDLER) return true;
    n = vm.classInfo?.(n)?.superName ?? null;
  }
  return false;
}

/** Methods of the Method object the handler gets. */
export function proxyMethodCall(self: JProxyMethod, name: string, args: unknown[], vm: VM): unknown {
  const md = parseMethodDesc(self.desc);
  switch (name) {
    case "getName":
      return self.name;
    case "getDeclaringClass":
      return new JClassRef(self.owner);
    case "getParameterCount":
      return md.params.length;
    case "getParameterTypes":
      return new JArray("[Ljava/lang/Class;", md.params.map(classOfDesc));
    case "getReturnType":
      return classOfDesc(md.ret);
    case "isDefault":
    case "isVarArgs":
    case "isSynthetic":
    case "isBridge":
      return 0;
    case "getModifiers":
      return 0x0401; // public abstract
    case "setAccessible":
    case "trySetAccessible":
      return name === "setAccessible" ? undefined : 1;
    case "canAccess":
    case "isAccessible":
      return 1;
    case "invoke": {
      const target = args[0];
      const xs = args[1] instanceof JArray ? (args[1].data as unknown[]).map((v, i) => unbox(md.params[i], v, vm)) : [];
      const r = vm.callVirtual(target, self.name, self.desc, xs);
      return md.ret === "V" ? null : box(md.ret, r);
    }
    case "equals":
      return args[0] instanceof JProxyMethod && args[0].owner === self.owner && args[0].name === self.name && args[0].desc === self.desc ? 1 : 0;
    case "hashCode": {
      let h = 0;
      for (const ch of `${self.owner}.${self.name}`) h = (h * 31 + ch.charCodeAt(0)) | 0;
      return h;
    }
    case "toString":
      return `public abstract ${self.owner.replace(/\//g, ".")}.${self.name}${self.desc}`;
    case "getAnnotation":
    case "getDeclaredAnnotation":
      return null;
    case "isAnnotationPresent":
      return 0;
    case "getAnnotations":
    case "getDeclaredAnnotations":
      return new JArray("[Ljava/lang/annotation/Annotation;", []);
  }
  return NOT_PROXY;
}
