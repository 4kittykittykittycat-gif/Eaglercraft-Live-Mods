package spike;

import org.teavm.jso.JSBody;

/**
 * Hook sites call into the JS runtime only when their flag is on, so an unused hook costs one
 * array load and a branch. In a real build these sites are generated from hooks.decl.json by a
 * bytecode pass before TeaVM runs; here they are written by hand.
 */
public final class Hooks {
    private Hooks() {}

    public static final boolean[] ON = new boolean[16];

    @JSBody(params = {"id", "self", "g", "pt"}, script = "return globalThis.modlab.fireVoid(id, self, g, pt);")
    public static native int fireRender(int id, int self, int g, float pt);

    @JSBody(params = {"id", "self", "v"}, script = "return globalThis.modlab.fireValue(id, self, v);")
    public static native int fireInt(int id, int self, int v);

    @JSBody(params = {"id", "self"}, script = "return globalThis.modlab.fireVoid(id, self);")
    public static native int fireNoArgs(int id, int self);

    // ---- call-site / constant / argument / whole-method hooks (generated per site in a real build)

    @JSBody(params = {"id", "self", "recv", "s", "x", "y", "c", "g", "x0"},
            script = "globalThis.modlab.fireCall(id, self, recv, [s, x, y, c], [g, x0]); return globalThis.modlab.takeCancel();")
    public static native int callDraw(int id, int self, int recv, String s, int x, int y, int c, int g, int x0);

    @JSBody(params = {"id", "self", "recv", "g", "x0"}, script = "return globalThis.modlab.fireCall(id, self, recv, [], [g, x0]);")
    public static native String callVersion(int id, int self, int recv, int g, int x0);

    @JSBody(params = {}, script = "return globalThis.modlab.takeCancel();")
    public static native int takeCancel();

    @JSBody(params = {"id", "self", "v", "g", "x0"}, script = "return globalThis.modlab.fireConst(id, self, v, [g, x0]);")
    public static native int fireConstInt(int id, int self, int v, int g, int x0);

    @JSBody(params = {"id", "self", "v", "g", "x0"}, script = "return globalThis.modlab.fireArg(id, self, v, [g, x0]);")
    public static native int fireArgInt(int id, int self, int v, int g, int x0);

    @JSBody(params = {"id", "self"}, script = "return globalThis.modlab.fireMethod(id, self, []);")
    public static native String fireMethodString(int id, int self);
}
