package spike;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.teavm.jso.JSExport;

/**
 * Exports for the JS side: game control (frame, setHook, ...) and the bridge (members mods may use),
 * all with integer handles: 1 = Gui, 2 = GuiGraphics, 3 = Minecraft.
 */
public final class Main {
    private static final Gui GUI = new Gui(1);
    private static final GuiGraphics GFX = new GuiGraphics(2);

    private Main() {}

    public static void main(String[] args) {}

    // ---- game control
    @JSExport
    public static void setHook(int id, int on) {
        Hooks.ON[id] = on != 0;
    }

    @JSExport
    public static int frame(float partialTick) {
        GUI.render(GFX, partialTick);
        return GUI.rendered;
    }

    @JSExport
    public static int getFps() {
        return Minecraft.getInstance().getFps();
    }

    @JSExport
    public static int ticks() {
        return Minecraft.getInstance().ticks;
    }

    @JSExport
    public static String drainDraws() {
        String s = GuiGraphics.DRAWS.toString();
        GuiGraphics.DRAWS.setLength(0);
        return s;
    }

    @JSExport
    public static int bench(int mode, int n) {
        Minecraft mc = Minecraft.getInstance();
        if (mode == 0) {
            for (int i = 0; i < n; i++) mc.tickNoHook();
        } else {
            for (int i = 0; i < n; i++) mc.tick();
        }
        return mc.ticks;
    }

    @JSExport
    public static void title(int x) {
        GUI.renderTitle(GFX, x);
    }

    @JSExport
    public static String version() {
        return Minecraft.getInstance().getLaunchedVersion();
    }

    // ---- originals behind INVOKE / METHOD hooks
    @JSExport
    public static void Hook4_original(int recv, String s, int x, int y, int color) {
        GFX.drawString(s, x, y, color);
    }

    @JSExport
    public static String Hook6_original(int recv) {
        return Minecraft.getInstance().getLaunchedVersion();
    }

    @JSExport
    public static String Hook8_original(int self) {
        return Minecraft.getInstance().getLaunchedVersionOriginal();
    }

    // ---- bridge: what mod code may call
    @JSExport
    public static void GuiGraphics_drawString(int self, String s, int x, int y, int color) {
        GFX.drawString(s, x, y, color);
    }

    @JSExport
    public static int Minecraft_getInstance() {
        return Minecraft.getInstance().handle;
    }

    @JSExport
    public static int Minecraft_getFps(int self) {
        return Minecraft.getInstance().getFps();
    }

    @JSExport
    public static void Minecraft_tick(int self) {
        Minecraft.getInstance().tick();
    }

    @JSExport
    public static int Minecraft_get_fps(int self) {
        return Minecraft.getInstance().fps;
    }

    @JSExport
    public static void Minecraft_set_fps(int self, int value) {
        Minecraft.getInstance().fps = value;
    }

    @JSExport
    public static String Minecraft_getLaunchedVersion(int self) {
        return Minecraft.getInstance().getLaunchedVersion();
    }

    @JSExport
    public static void Gui_renderTitle(int self, int g, int x) {
        GUI.renderTitle(GFX, x);
    }

    @JSExport
    public static void Gui_render(int self, int g, float partialTick) {
        GUI.render(GFX, partialTick);
    }
}
