package net.minecraft.client;

import spike.Hooks;

/** Toy stand-in (not Minecraft code). getFps has a RETURN hook (id 2), tick a HEAD hook (id 3). */
public class Minecraft {
    private static final Minecraft INSTANCE = new Minecraft(3);
    public final int handle;
    public int fps = 1234;
    public int ticks;

    private Minecraft(int handle) {
        this.handle = handle;
    }

    public static Minecraft getInstance() {
        return INSTANCE;
    }

    public int getFps() {
        int v = fps;
        if (Hooks.ON[2]) v = Hooks.fireInt(2, handle, v);
        return v;
    }

    public void tick() {
        if (Hooks.ON[3] && Hooks.fireNoArgs(3, handle) != 0) return;
        ticks++;
    }

    /** Same work as tick() without a hook site, for measuring hook cost. */
    public void tickNoHook() {
        ticks++;
    }
}
