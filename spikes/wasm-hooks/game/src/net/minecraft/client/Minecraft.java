package net.minecraft.client;

/** Toy stand-in (not Minecraft code). No hook code here: tools/hookgen.ts adds it. */
public class Minecraft {
    private static final Minecraft INSTANCE = new Minecraft();
    private int fps = 1234;
    public int ticks;

    private Minecraft() {}

    public static Minecraft getInstance() {
        return INSTANCE;
    }

    public int getFps() {
        return fps;
    }

    private void tick() {
        ticks++;
    }

    public void tickNoHook() {
        ticks++;
    }

    public String getLaunchedVersion() {
        return "26.2";
    }

    /** Hook-cost benchmark: n calls of the hooked tick() vs. the identical unhooked tickNoHook(). */
    public static int bench(int mode, int n) {
        Minecraft mc = INSTANCE;
        if (mode == 0) {
            for (int i = 0; i < n; i++) mc.tickNoHook();
        } else {
            for (int i = 0; i < n; i++) mc.tick();
        }
        return mc.ticks;
    }
}
