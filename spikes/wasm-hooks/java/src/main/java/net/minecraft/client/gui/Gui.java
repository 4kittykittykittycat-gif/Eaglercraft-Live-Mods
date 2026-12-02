package net.minecraft.client.gui;

import net.minecraft.client.Minecraft;
import spike.Hooks;

/** Toy stand-in (not Minecraft code) with hook sites at HEAD (id 0, cancellable) and TAIL (id 1). */
public class Gui {
    public final int handle;
    public int rendered;

    public Gui(int handle) {
        this.handle = handle;
    }

    public void render(GuiGraphics g, float partialTick) {
        if (Hooks.ON[0] && Hooks.fireRender(0, handle, g.handle, partialTick) != 0) return;
        rendered++;
        g.drawString("hud", 0, 0, 0xFFFFFF);
        if (Hooks.ON[1]) Hooks.fireRender(1, handle, g.handle, partialTick);
    }

    /** Hook sites: ARG 7 (x), INVOKE 6 (getLaunchedVersion), CONSTANT 5 (0xAAAAAA), INVOKE 4 (drawString). */
    public void renderTitle(GuiGraphics g, int x) {
        if (Hooks.ON[7]) x = Hooks.fireArgInt(7, handle, x, g.handle, x);
        Minecraft mc = Minecraft.getInstance();
        String v;
        if (Hooks.ON[6]) {
            v = Hooks.callVersion(6, handle, mc.handle, g.handle, x);
            if (Hooks.takeCancel() != 0) return;
        } else {
            v = mc.getLaunchedVersion();
        }
        int color = 0xAAAAAA;
        if (Hooks.ON[5]) color = Hooks.fireConstInt(5, handle, color, g.handle, x);
        String text = "Minecraft " + v;
        if (Hooks.ON[4]) {
            if (Hooks.callDraw(4, handle, g.handle, text, x, 2, color, g.handle, x) != 0) return;
        } else {
            g.drawString(text, x, 2, color);
        }
    }
}
