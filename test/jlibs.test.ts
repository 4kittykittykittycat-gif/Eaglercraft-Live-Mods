import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseClass } from "../src/classfile.ts";
import { Interp } from "../src/runtime/interp.ts";
import { Vfs } from "../src/runtime/vfs.ts";
import { HostError } from "../src/runtime/values.ts";
import { javaAvailable } from "./helpers.ts";

const java = javaAvailable();
const files = (d: string, ext: string): string[] => readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? files(join(d, n), ext) : n.endsWith(ext) ? [join(d, n)] : []));
const put = (p: string, d: string) => (mkdirSync(dirname(p), { recursive: true }), writeFileSync(p, d));
const no = () => {
  throw new HostError("UNSUPPORTED", "no game");
};

// Stand-ins for the libraries (compile-time only; the interpreter's class library answers at run time).
const STUBS: Record<string, string> = {
  "org/apache/commons/lang3/mutable/MutableInt.java": `package org.apache.commons.lang3.mutable; public class MutableInt extends Number { public MutableInt() {} public MutableInt(int v) {} public int intValue() { return 0; } public long longValue() { return 0; } public float floatValue() { return 0; } public double doubleValue() { return 0; } public void increment() {} public int incrementAndGet() { return 0; } public int getAndAdd(int d) { return 0; } public void add(int d) {} public Integer getValue() { return 0; } public void setValue(Number v) {} }`,
  "org/apache/commons/lang3/mutable/MutableLong.java": `package org.apache.commons.lang3.mutable; public class MutableLong extends Number { public MutableLong(long v) {} public int intValue() { return 0; } public long longValue() { return 0; } public float floatValue() { return 0; } public double doubleValue() { return 0; } public void add(long d) {} public long addAndGet(long d) { return 0; } }`,
  "org/apache/commons/lang3/mutable/MutableFloat.java": `package org.apache.commons.lang3.mutable; public class MutableFloat extends Number { public MutableFloat() {} public int intValue() { return 0; } public long longValue() { return 0; } public float floatValue() { return 0; } public double doubleValue() { return 0; } public void setValue(float v) {} public void add(float d) {} }`,
  "org/apache/commons/lang3/mutable/MutableBoolean.java": `package org.apache.commons.lang3.mutable; public class MutableBoolean { public MutableBoolean(boolean b) {} public boolean isTrue() { return false; } public void setFalse() {} public boolean booleanValue() { return false; } }`,
  "org/apache/commons/lang3/tuple/MutablePair.java": `package org.apache.commons.lang3.tuple; public class MutablePair<L, R> { public MutablePair(L l, R r) {} public L getLeft() { return null; } public R getRight() { return null; } public void setLeft(L l) {} public void setRight(R r) {} }`,
  "org/apache/commons/io/IOUtils.java": `package org.apache.commons.io; public class IOUtils { public static void closeQuietly(java.io.OutputStream o) {} public static void closeQuietly(java.io.Closeable c) {} }`,
  "org/apache/commons/io/FileUtils.java": `package org.apache.commons.io; public class FileUtils { public static void write(java.io.File f, CharSequence s, java.nio.charset.Charset c) throws java.io.IOException {} public static String readFileToString(java.io.File f, java.nio.charset.Charset c) throws java.io.IOException { return null; } }`,
  "org/spongepowered/asm/service/IGlobalPropertyService.java": `package org.spongepowered.asm.service; public interface IGlobalPropertyService { IPropertyKey resolveKey(String name); <T> T getProperty(IPropertyKey key, T def); void setProperty(IPropertyKey key, Object v); }`,
  "org/spongepowered/asm/service/IPropertyKey.java": `package org.spongepowered.asm.service; public interface IPropertyKey {}`,
  "org/spongepowered/asm/service/IMixinService.java": `package org.spongepowered.asm.service; public interface IMixinService { String getName(); }`,
  "org/spongepowered/asm/service/MixinService.java": `package org.spongepowered.asm.service; public class MixinService { public static IMixinService getService() { return null; } public static IGlobalPropertyService getGlobalPropertyService() { return null; } }`,
  "org/spongepowered/asm/mixin/injection/selectors/TargetSelector.java": `package org.spongepowered.asm.mixin.injection.selectors; public class TargetSelector { public static void register(Class<?> c, String ns) {} }`,
  "org/spongepowered/asm/mixin/Mixins.java": `package org.spongepowered.asm.mixin; public class Mixins { public static void addConfiguration(String c) {} }`,
  "org/lwjgl/system/Platform.java": `package org.lwjgl.system; public enum Platform { LINUX, MACOSX, WINDOWS; public static Platform get() { return null; } }`,
};

test("commons-lang mutables, commons-io, Mixin service calls and LWJGL Platform from mod code (near-working mods, run 49045084209)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jlibs-"));
  for (const [p, t] of Object.entries(STUBS)) put(join(dir, "stubs", p), t);
  put(join(dir, "src/mod/L.java"), `package mod;
import org.apache.commons.lang3.mutable.*;
public class L {
  public static String go() throws Exception {
    StringBuilder o = new StringBuilder();
    MutableInt i = new MutableInt(); i.increment(); i.add(5); o.append(i.incrementAndGet()).append(i.getAndAdd(3)).append(i.intValue()).append(i.getValue()).append(';');
    MutableLong l = new MutableLong(1L << 40); l.add(2L); o.append(l.addAndGet(1L)).append(';');
    MutableFloat f = new MutableFloat(); f.setValue(1.5f); f.add(0.25f); o.append(f.floatValue()).append(';');
    MutableBoolean b = new MutableBoolean(true); o.append(b.isTrue()); b.setFalse(); o.append(b.booleanValue()).append(';');
    org.apache.commons.lang3.tuple.MutablePair<String, Integer> p = new org.apache.commons.lang3.tuple.MutablePair<>("a", 1); p.setRight(2); o.append(p.getLeft()).append(p.getRight()).append(';');
    java.io.ByteArrayOutputStream bo = new java.io.ByteArrayOutputStream(); org.apache.commons.io.IOUtils.closeQuietly(bo); org.apache.commons.io.IOUtils.closeQuietly((java.io.Closeable) null);
    java.io.File file = new java.io.File("config/x/y.txt");
    org.apache.commons.io.FileUtils.write(file, "hi there", java.nio.charset.StandardCharsets.UTF_8);
    o.append(org.apache.commons.io.FileUtils.readFileToString(file, java.nio.charset.StandardCharsets.UTF_8)).append(';');
    org.spongepowered.asm.service.IGlobalPropertyService props = org.spongepowered.asm.service.MixinService.getGlobalPropertyService();
    org.spongepowered.asm.service.IPropertyKey k = props.resolveKey("mixin.initialised");
    o.append((Object) props.getProperty(k, "dflt")); props.setProperty(k, "set"); o.append((Object) props.getProperty(k, "dflt")).append(';');
    org.spongepowered.asm.mixin.injection.selectors.TargetSelector.register(L.class, "x");
    org.spongepowered.asm.mixin.Mixins.addConfiguration("x.mixins.json");
    o.append(org.spongepowered.asm.service.MixinService.getService() != null).append(';');
    o.append(org.lwjgl.system.Platform.get() == org.lwjgl.system.Platform.WINDOWS).append(org.lwjgl.system.Platform.get() == org.lwjgl.system.Platform.LINUX);
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), ...files(join(dir, "stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/L.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: Vfs }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/L", "go", "()Ljava/lang/String;", undefined, []), "771010;1099511627779;1.75;truefalse;a2;hi there;dfltset;true;falsetrue");
});

const STUBS2: Record<string, string> = {
  "com/google/common/util/concurrent/AtomicDouble.java": `package com.google.common.util.concurrent; public class AtomicDouble extends Number { public AtomicDouble() {} public double get() { return 0; } public double addAndGet(double d) { return 0; } public boolean compareAndSet(double e, double u) { return false; } public int intValue() { return 0; } public long longValue() { return 0; } public float floatValue() { return 0; } public double doubleValue() { return 0; } }`,
  "org/apache/commons/lang3/tuple/MutableTriple.java": `package org.apache.commons.lang3.tuple; public class MutableTriple<L, M, R> { public static <L, M, R> MutableTriple<L, M, R> of(L l, M m, R r) { return null; } public L getLeft() { return null; } public M getMiddle() { return null; } public R getRight() { return null; } public void setMiddle(M m) {} }`,
  "io/netty/util/concurrent/DefaultThreadFactory.java": `package io.netty.util.concurrent; public class DefaultThreadFactory implements java.util.concurrent.ThreadFactory { public DefaultThreadFactory(String n, boolean d) {} public Thread newThread(Runnable r) { return null; } }`,
  "org/objectweb/asm/Type.java": `package org.objectweb.asm; public class Type { public static String getDescriptor(Class<?> c) { return null; } public static String getInternalName(Class<?> c) { return null; } }`,
};

test("Guava AtomicDouble, commons-lang3 MutableTriple, Netty DefaultThreadFactory, ASM Type descriptors, OutputStreamWriter over any stream, Cipher (run 49198757832)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jlibs2-"));
  for (const [p, t] of Object.entries(STUBS2)) put(join(dir, "stubs", p), t);
  put(join(dir, "src/mod/M.java"), `package mod;
public class M {
  static class Sink extends java.io.OutputStream {
    final StringBuilder got = new StringBuilder();
    public void write(int b) { got.append((char) b); }
  }
  public static String go() throws Exception {
    StringBuilder o = new StringBuilder();
    com.google.common.util.concurrent.AtomicDouble d = new com.google.common.util.concurrent.AtomicDouble();
    o.append(d.addAndGet(1.5)).append(d.compareAndSet(1.5, 4.0)).append(d.compareAndSet(1.5, 9.0)).append(d.get()).append(d.intValue()).append(';');
    org.apache.commons.lang3.tuple.MutableTriple<String, Integer, String> t = org.apache.commons.lang3.tuple.MutableTriple.of("a", 1, "c");
    t.setMiddle(2); o.append(t.getLeft()).append(t.getMiddle()).append(t.getRight()).append(';');
    Thread th = new io.netty.util.concurrent.DefaultThreadFactory("bobby", true).newThread(() -> {});
    o.append(th.getName()).append(';');
    o.append(org.objectweb.asm.Type.getDescriptor(String.class)).append(org.objectweb.asm.Type.getDescriptor(int.class)).append(org.objectweb.asm.Type.getDescriptor(String[].class)).append(org.objectweb.asm.Type.getInternalName(String.class)).append(';');
    Sink sink = new Sink();
    try (java.io.Writer w = new java.io.OutputStreamWriter(sink, java.nio.charset.StandardCharsets.UTF_8)) { w.write("{a:1}"); }
    o.append(sink.got).append(';');
    try { javax.crypto.Cipher.getInstance("AES"); o.append("cipher"); } catch (java.security.GeneralSecurityException e) { o.append("nocipher"); }
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), ...files(join(dir, "stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/M.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: Vfs }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/M", "go", "()Ljava/lang/String;", undefined, []), '1.5truefalse4.04;a2c;bobby-1-1;Ljava/lang/String;I[Ljava/lang/String;java/lang/String;{a:1};nocipher');
});

test("log levels: System.Logger.Level constants and log4j Level comparisons (LibJF, REI; run 49198757832)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jlibs3-"));
  put(join(dir, "stubs/org/apache/logging/log4j/Level.java"), `package org.apache.logging.log4j; public final class Level { public static final Level ERROR = null, INFO = null, DEBUG = null; public boolean isLessSpecificThan(Level l) { return false; } public boolean isMoreSpecificThan(Level l) { return false; } public int intLevel() { return 0; } }`);
  put(join(dir, "src/mod/G.java"), `package mod;
import org.apache.logging.log4j.Level;
public class G {
  public static String go() {
    System.Logger.Level e = System.Logger.Level.ERROR;
    StringBuilder o = new StringBuilder().append(e.name()).append(e.getSeverity()).append(e == System.Logger.Level.ERROR).append(';');
    o.append(Level.DEBUG.isLessSpecificThan(Level.INFO)).append(Level.ERROR.isLessSpecificThan(Level.INFO)).append(Level.ERROR.isMoreSpecificThan(Level.INFO)).append(Level.INFO.intLevel());
    return o.toString();
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "stubout"), ...files(join(dir, "stubs"), ".java")], { stdio: "ignore" });
  execFileSync("javac", ["--release", "21", "-nowarn", "-cp", join(dir, "stubout"), "-d", join(dir, "out"), join(dir, "src/mod/G.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/G", "go", "()Ljava/lang/String;", undefined, []), "ERROR1000true;truefalsetrue400");
});

test("Files.copy from an InputStream to a Path and from a Path to an OutputStream (NightConfig default configs)", { skip: !java && "no java on PATH" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "jlibs4-"));
  put(join(dir, "src/mod/C.java"), `package mod;
import java.nio.file.*;
public class C {
  public static String go() throws Exception {
    Path a = Paths.get("config/a.toml"), b = Paths.get("config/b.toml");
    Files.createDirectories(a.getParent());
    Files.write(a, "x = 1".getBytes(java.nio.charset.StandardCharsets.UTF_8));
    long n;
    try (java.io.InputStream in = Files.newInputStream(a)) { n = Files.copy(in, b); }
    String got = new String(Files.readAllBytes(b), java.nio.charset.StandardCharsets.UTF_8);
    String again;
    try (java.io.InputStream in = Files.newInputStream(a)) { Files.copy(in, b); again = "no"; } catch (FileAlreadyExistsException e) { again = "exists"; }
    try (java.io.InputStream in = Files.newInputStream(a)) { Files.copy(in, b, StandardCopyOption.REPLACE_EXISTING); }
    java.io.ByteArrayOutputStream out = new java.io.ByteArrayOutputStream();
    long m = Files.copy(a, out);
    return n + got + again + m + out.toString("UTF-8");
  }
}`);
  execFileSync("javac", ["--release", "21", "-nowarn", "-d", join(dir, "out"), join(dir, "src/mod/C.java")], { stdio: "ignore" });
  const vm = new Interp({ invoke: no, getField: no, setField: no });
  (vm as unknown as { vfs: Vfs }).vfs = new Vfs();
  for (const f of files(join(dir, "out"), ".class")) vm.addClass(parseClass(new Uint8Array(readFileSync(f))));
  assert.equal(vm.call("mod/C", "go", "()Ljava/lang/String;", undefined, []), "5x = 1exists5x = 1");
});
