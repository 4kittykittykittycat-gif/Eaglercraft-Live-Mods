package weave;

import org.teavm.jso.JSExport;

/** Harness exports for the toy game (vanilla: no hooks compiled in). */
public final class Exports {
    private Exports() {}

    public static void main(String[] args) {
        Keep.init();
        LM.keep();
    }

    @JSExport
    public static int frame(float pt) { return spike.Main.frame(pt); }

    @JSExport
    public static void title(int x) { spike.Main.title(x); }

    @JSExport
    public static int getFps() { return spike.Main.getFps(); }

    @JSExport
    public static String version() { return spike.Main.version(); }

    @JSExport
    public static String drainDraws() { return spike.Main.drainDraws(); }

    @JSExport
    public static int bench(int mode, int n) { return spike.Main.bench(mode, n); }
}
