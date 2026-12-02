package spike;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;

/**
 * Test harness for the toy game. Plain Java against the vanilla game; the generated modlab.gen.Exports
 * re-exports these public static methods to JS (TeaVM exports only from the main class).
 */
public final class Main {
    private static final Gui GUI = new Gui();
    private static final GuiGraphics GFX = new GuiGraphics();

    private Main() {}

    public static void main(String[] args) {}

    public static int frame(float partialTick) {
        GUI.render(GFX, partialTick);
        return GUI.rendered;
    }

    public static void title(int x) {
        GUI.renderTitle(GFX, x);
    }

    public static String version() {
        return Minecraft.getInstance().getLaunchedVersion();
    }

    public static int getFps() {
        return Minecraft.getInstance().getFps();
    }

    public static int ticks() {
        return Minecraft.getInstance().ticks;
    }

    public static String drainDraws() {
        String s = GuiGraphics.DRAWS.toString();
        GuiGraphics.DRAWS.setLength(0);
        return s;
    }

    public static int bench(int mode, int n) {
        return Minecraft.bench(mode, n);
    }
}
