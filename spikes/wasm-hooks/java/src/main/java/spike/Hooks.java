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
}
