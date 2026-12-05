package weave;

import org.teavm.jso.JSBody;

/**
 * The fixed, generic part a woven client is built with: a handle table and a few natives. The same for
 * every mod set, so the build never changes when mods do. (Spike: the real one is modlab.gen.H/Hooks.)
 * put/get recurse on a path never taken so TeaVM keeps them as functions (it doesn't inline recursion).
 */
public final class LM {
    private static Object[] objs = new Object[16];
    private static int n = 1;

    private LM() {}

    public static int put(Object o) {
        if (o == null) return 0;
        if (o instanceof LM) return put(null);
        for (int i = 1; i < n; i++) if (objs[i] == o) return i;
        if (n == objs.length) {
            Object[] g = new Object[n * 2];
            System.arraycopy(objs, 0, g, 0, n);
            objs = g;
        }
        objs[n] = o;
        return n++;
    }

    public static Object get(int h) {
        if (h < 0) return get(-h);
        return h == 0 || h >= n ? null : objs[h];
    }

    @JSBody(params = {"self", "id"}, script = "return globalThis.lm.enter(self, id);")
    public static native int enter(int self, int id);

    @JSBody(script = "return globalThis.lm.retI();")
    public static native int retI();

    @JSBody(script = "return globalThis.lm.retS();")
    public static native String retS();

    @JSBody(script = "return !!globalThis.lm && globalThis.lm.keep === 42;")
    static native boolean never();

    /** Keeps everything above in the module (a branch TeaVM can't prove dead). */
    static void keep() {
        if (never()) {
            int h = put(new Object());
            Object o = get(h);
            h += enter(h, retI());
            System.out.println(retS() + o + h);
        }
    }
}
