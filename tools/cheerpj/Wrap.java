import java.io.InputStream;
import java.security.CodeSource;
import java.security.SecureClassLoader;
import java.security.cert.Certificate;

public class Wrap {
    static class Fib extends java.util.concurrent.RecursiveTask<Integer> {
        final int n; Fib(int n) { this.n = n; }
        protected Integer compute() { if (n < 2) return n; Fib a = new Fib(n - 1); a.fork(); return new Fib(n - 2).compute() + a.join(); }
    }
    public interface Iface { int v(); }
    public static class Impl implements Iface { public int v() { return 42; } }

    static byte[] bytes(String n) throws Exception {
        try (InputStream in = Wrap.class.getClassLoader().getResourceAsStream(n.replace('.', '/') + ".class")) { return in.readAllBytes(); }
    }
    // Knot-style: child defines Impl itself from the parent's bytes, delegates everything else to the parent.
    static class Child extends SecureClassLoader {
        final boolean withCs;
        Child(boolean withCs) { super(Wrap.class.getClassLoader()); this.withCs = withCs; }
        @Override protected Class<?> loadClass(String name, boolean resolve) throws ClassNotFoundException {
            synchronized (getClassLoadingLock(name)) {
                Class<?> c = findLoadedClass(name);
                if (c == null && name.equals("Wrap$Impl")) {
                    try {
                        byte[] b = bytes(name);
                        c = withCs ? defineClass(name, b, 0, b.length, new CodeSource(Wrap.class.getProtectionDomain().getCodeSource().getLocation(), (Certificate[]) null))
                                   : defineClass(name, b, 0, b.length);
                    } catch (Exception e) { throw new ClassNotFoundException(name, e); }
                }
                if (c == null) c = getParent().loadClass(name);
                if (resolve) resolveClass(c);
                return c;
            }
        }
    }
    static void test(String label, boolean withCs) {
        try {
            Class<?> c = new Child(withCs).loadClass("Wrap$Impl");
            Object o = c.getConstructor().newInstance();
            System.out.println("CJTEST " + label + ": loader=" + c.getClassLoader().getClass().getSimpleName()
                + " ifaceSame=" + (c.getInterfaces()[0] == Iface.class) + " isInstance=" + Iface.class.isInstance(o));
            System.out.println("CJTEST " + label + ": cast ok v=" + ((Iface) o).v());
        } catch (Throwable t) { System.out.println("CJTEST " + label + ": FAIL " + t); }
    }
    public static void main(String[] a) throws Throwable {
        for (String d : new String[]{"/files/mc", "/files/mc/mods", "/files/mc/config", "/files/mc/logs", "/files/tmp"}) {
            java.io.File f = new java.io.File(d);
            System.out.println("CJTEST mkdir " + d + " -> " + (f.isDirectory() || f.mkdirs()) + " isDir=" + f.isDirectory());
        }
        Thread wd = new Thread(() -> {
            for (int n = 0; ; n++) {
                try { Thread.sleep(30000); } catch (InterruptedException e) { return; }
                System.out.println("WD tick " + n + " cpus=" + Runtime.getRuntime().availableProcessors());
                for (var en : Thread.getAllStackTraces().entrySet()) {
                    Thread t = en.getKey(); StackTraceElement[] st = en.getValue();
                    System.out.println("WD  " + t.getName() + " " + t.getState() + (st.length > 0 ? " @ " + st[0] + (st.length > 1 ? " < " + st[1] : "") : ""));
                }
            }
        }, "watchdog");
        wd.setDaemon(true); wd.start();
        long T = System.currentTimeMillis();
        System.out.println("CJT cpus=" + Runtime.getRuntime().availableProcessors() + " commonPool=" + java.util.concurrent.ForkJoinPool.getCommonPoolParallelism());
        Thread th = new Thread(() -> System.out.println("CJT other thread ran"));
        th.start(); th.join(); System.out.println("CJT thread join ok " + (System.currentTimeMillis() - T) + "ms");
        java.util.concurrent.ExecutorService ex = java.util.concurrent.Executors.newFixedThreadPool(2);
        System.out.println("CJT fixedpool " + ex.submit(() -> 7).get() + " " + (System.currentTimeMillis() - T) + "ms"); ex.shutdown();
        System.out.println("CJT cf " + java.util.concurrent.CompletableFuture.supplyAsync(() -> 8).get() + " " + (System.currentTimeMillis() - T) + "ms");
        java.util.concurrent.ForkJoinPool fj = new java.util.concurrent.ForkJoinPool();
        System.out.println("CJT fj submit " + fj.submit(() -> 9).get() + " " + (System.currentTimeMillis() - T) + "ms");
        System.out.println("CJT fj fib " + fj.invoke(new Fib(18)) + " " + (System.currentTimeMillis() - T) + "ms");
        Thread.sleep(200); System.out.println("CJT main sleep ok " + (System.currentTimeMillis() - T) + "ms");
        java.util.concurrent.locks.LockSupport.parkNanos(200_000_000L); System.out.println("CJT parkNanos ok " + (System.currentTimeMillis() - T) + "ms");

        if (Boolean.getBoolean("cjt.fjawait")) { fj.shutdown(); System.out.println("CJT fj await " + fj.awaitTermination(10, java.util.concurrent.TimeUnit.SECONDS) + " " + (System.currentTimeMillis() - T) + "ms"); }
        try { Class.forName("net.fabricmc.loader.impl.discovery.ModDiscoverer"); System.out.println("CJT ModDiscoverer loads OK from system loader"); }
        catch (Throwable t) { for (Throwable c = t; c != null; c = c.getCause()) System.out.println("CJT ModDiscoverer load FAIL " + c); }
        test("plain-define", false);
        test("define-with-codesource", true);
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> System.out.println("WRAP uncaught " + t.getName() + " " + e));
        try {
            Class.forName("net.fabricmc.loader.impl.launch.knot.KnotClient").getMethod("main", String[].class).invoke(null, (Object) a);
        } catch (java.lang.reflect.InvocationTargetException e) { for (Throwable c = e.getCause(); c != null; c = c.getCause()) { System.out.println("WRAP cause " + c); for (Throwable sup : c.getSuppressed()) System.out.println("WRAP suppressed " + sup); } throw e.getCause(); }
    }
}
