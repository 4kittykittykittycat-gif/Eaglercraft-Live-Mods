package net.minecraft.client.gui;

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
}
