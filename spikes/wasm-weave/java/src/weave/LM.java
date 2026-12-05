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

    // What woven code calls: real functions (padded out of TeaVM's inliner, see Keep), since TeaVM
    // turns @JSBody natives into inline calls through its generic JS-function helpers.
    public static int callEnter(int self, int id) {
        if (Keep.off) { Keep.sink = Keep.sink * 3 + 1 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 4 + 2 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 5 + 3 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 6 + 4 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 7 + 5 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 8 + 6 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 9 + 7 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 10 + 8 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 11 + 9 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 12 + 10 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 13 + 11 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 14 + 12 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 15 + 13 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 16 + 14 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 17 + 15 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 18 + 16 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 19 + 17 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 20 + 18 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 21 + 19 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 22 + 20 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 23 + 21 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 24 + 22 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 25 + 23 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 26 + 24 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 27 + 25 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 28 + 26 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 29 + 27 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 30 + 28 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 31 + 29 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 32 + 30 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 33 + 31 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 34 + 32 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 35 + 33 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 36 + 34 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 37 + 35 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 38 + 36 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 39 + 37 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 40 + 38 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 41 + 39 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 42 + 40 ^ (Keep.sink >>> 5); }
        return enter(self, id);
    }

    public static int callRetI() {
        if (Keep.off) { Keep.sink = Keep.sink * 3 + 1 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 4 + 2 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 5 + 3 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 6 + 4 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 7 + 5 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 8 + 6 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 9 + 7 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 10 + 8 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 11 + 9 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 12 + 10 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 13 + 11 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 14 + 12 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 15 + 13 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 16 + 14 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 17 + 15 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 18 + 16 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 19 + 17 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 20 + 18 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 21 + 19 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 22 + 20 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 23 + 21 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 24 + 22 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 25 + 23 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 26 + 24 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 27 + 25 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 28 + 26 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 29 + 27 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 30 + 28 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 31 + 29 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 32 + 30 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 33 + 31 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 34 + 32 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 35 + 33 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 36 + 34 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 37 + 35 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 38 + 36 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 39 + 37 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 40 + 38 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 41 + 39 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 42 + 40 ^ (Keep.sink >>> 5); }
        return retI();
    }

    public static String callRetS() {
        if (Keep.off) { Keep.sink = Keep.sink * 3 + 1 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 4 + 2 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 5 + 3 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 6 + 4 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 7 + 5 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 8 + 6 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 9 + 7 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 10 + 8 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 11 + 9 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 12 + 10 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 13 + 11 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 14 + 12 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 15 + 13 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 16 + 14 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 17 + 15 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 18 + 16 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 19 + 17 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 20 + 18 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 21 + 19 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 22 + 20 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 23 + 21 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 24 + 22 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 25 + 23 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 26 + 24 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 27 + 25 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 28 + 26 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 29 + 27 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 30 + 28 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 31 + 29 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 32 + 30 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 33 + 31 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 34 + 32 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 35 + 33 ^ (Keep.sink >>> 5); Keep.sink = Keep.sink * 36 + 34 ^ (Keep.sink >>> 6); Keep.sink = Keep.sink * 37 + 35 ^ (Keep.sink >>> 7); Keep.sink = Keep.sink * 38 + 36 ^ (Keep.sink >>> 1); Keep.sink = Keep.sink * 39 + 37 ^ (Keep.sink >>> 2); Keep.sink = Keep.sink * 40 + 38 ^ (Keep.sink >>> 3); Keep.sink = Keep.sink * 41 + 39 ^ (Keep.sink >>> 4); Keep.sink = Keep.sink * 42 + 40 ^ (Keep.sink >>> 5); }
        return retS();
    }

    /** Keeps everything above in the module (a branch TeaVM can't prove dead). */
    static void keep() {
        if (never()) {
            int h = put(new Object());
            Object o = get(h);
            h += callEnter(h, callRetI());
            System.out.println(callRetS() + o + h);
        }
    }
}
