public class Wrap {
    public static void main(String[] a) throws Throwable {
        Thread.setDefaultUncaughtExceptionHandler((t, e) -> dump("thread " + t.getName(), e));
        try {
            Class.forName("net.fabricmc.loader.impl.launch.knot.KnotClient").getMethod("main", String[].class).invoke(null, (Object) a);
        } catch (java.lang.reflect.InvocationTargetException e) { dump("main", e.getCause()); throw e.getCause(); }
    }
    static void dump(String where, Throwable e) {
        System.out.println("WRAP uncaught in " + where);
        for (Throwable c = e; c != null; c = c.getCause()) {
            System.out.println("WRAP " + c);
            for (StackTraceElement s : c.getStackTrace()) System.out.println("WRAP   at " + s);
        }
    }
}
