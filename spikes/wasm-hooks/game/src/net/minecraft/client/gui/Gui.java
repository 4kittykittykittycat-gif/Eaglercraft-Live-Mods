package net.minecraft.client.gui;

import net.minecraft.client.Minecraft;

/** Toy stand-in (not Minecraft code). No hook code here: tools/hookgen.ts adds it. */
public class Gui {
    public int rendered;

    public void render(GuiGraphics g, float partialTick) {
        rendered++;
        g.drawString("hud", 0, 0, 0xFFFFFF);
    }

    public void renderTitle(GuiGraphics g, int x) {
        String v = Minecraft.getInstance().getLaunchedVersion();
        g.drawString("Minecraft " + v, x, 2, 0xAAAAAA);
    }
}
