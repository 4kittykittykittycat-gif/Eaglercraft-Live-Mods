package net.minecraft.client.gui;

import net.minecraft.client.Minecraft;

/** Toy stand-in (not Minecraft code). Weave spike copy: targeted methods carry the Keep padding (see weave.Keep). */
public class Gui {
    public int rendered;

    public void render(GuiGraphics g, float partialTick) {
        rendered++;
        g.drawString("hud", 0, 0, 0xFFFFFF);
    }

    public void renderTitle(GuiGraphics g, int x) {
        if (weave.Keep.off) { weave.Keep.sink = weave.Keep.sink * 3 + 1 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 4 + 2 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 5 + 3 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 6 + 4 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 7 + 5 ^ (weave.Keep.sink >>> 5); weave.Keep.sink = weave.Keep.sink * 8 + 6 ^ (weave.Keep.sink >>> 6); weave.Keep.sink = weave.Keep.sink * 9 + 7 ^ (weave.Keep.sink >>> 7); weave.Keep.sink = weave.Keep.sink * 10 + 8 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 11 + 9 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 12 + 10 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 13 + 11 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 14 + 12 ^ (weave.Keep.sink >>> 5); weave.Keep.sink = weave.Keep.sink * 15 + 13 ^ (weave.Keep.sink >>> 6); weave.Keep.sink = weave.Keep.sink * 16 + 14 ^ (weave.Keep.sink >>> 7); weave.Keep.sink = weave.Keep.sink * 17 + 15 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 18 + 16 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 19 + 17 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 20 + 18 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 21 + 19 ^ (weave.Keep.sink >>> 5); weave.Keep.sink = weave.Keep.sink * 22 + 20 ^ (weave.Keep.sink >>> 6); weave.Keep.sink = weave.Keep.sink * 23 + 21 ^ (weave.Keep.sink >>> 7); weave.Keep.sink = weave.Keep.sink * 24 + 22 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 25 + 23 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 26 + 24 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 27 + 25 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 28 + 26 ^ (weave.Keep.sink >>> 5); weave.Keep.sink = weave.Keep.sink * 29 + 27 ^ (weave.Keep.sink >>> 6); weave.Keep.sink = weave.Keep.sink * 30 + 28 ^ (weave.Keep.sink >>> 7); weave.Keep.sink = weave.Keep.sink * 31 + 29 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 32 + 30 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 33 + 31 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 34 + 32 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 35 + 33 ^ (weave.Keep.sink >>> 5); weave.Keep.sink = weave.Keep.sink * 36 + 34 ^ (weave.Keep.sink >>> 6); weave.Keep.sink = weave.Keep.sink * 37 + 35 ^ (weave.Keep.sink >>> 7); weave.Keep.sink = weave.Keep.sink * 38 + 36 ^ (weave.Keep.sink >>> 1); weave.Keep.sink = weave.Keep.sink * 39 + 37 ^ (weave.Keep.sink >>> 2); weave.Keep.sink = weave.Keep.sink * 40 + 38 ^ (weave.Keep.sink >>> 3); weave.Keep.sink = weave.Keep.sink * 41 + 39 ^ (weave.Keep.sink >>> 4); weave.Keep.sink = weave.Keep.sink * 42 + 40 ^ (weave.Keep.sink >>> 5); }

        String v = Minecraft.getInstance().getLaunchedVersion();
        g.drawString("Minecraft " + v, x, 2, 0xAAAAAA);
    }
}
