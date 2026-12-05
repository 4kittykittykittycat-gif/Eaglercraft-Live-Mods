package weave;

/**
 * What a weavable build adds, once, to every game method mods are known to target (the census list):
 * a block that never runs and puts the method over TeaVM's inlining limits (FULL: 20 instructions;
 * ADVANCED: 100 for a method used once), so it stays a function the weaver can find by name.
 * Runtime cost: one static field read and a branch. (Spike: added by hand to three methods; the real
 * build step is a bytecode pass over the target list.)
 */
public final class Keep {
    public static boolean off;
    public static int sink;

    private Keep() {}

    static void init() {
        off = LM.never();
    }
}
