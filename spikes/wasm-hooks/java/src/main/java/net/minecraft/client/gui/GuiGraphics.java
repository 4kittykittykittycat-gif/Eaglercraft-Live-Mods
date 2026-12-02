package net.minecraft.client.gui;

/** Toy stand-in (not Minecraft code). Records draw calls as "text@x,y#color". */
public class GuiGraphics {
    public static final StringBuilder DRAWS = new StringBuilder();
    public final int handle;

    public GuiGraphics(int handle) {
        this.handle = handle;
    }

    public void drawString(String s, int x, int y, int color) {
        String hex = Integer.toHexString(color);
        while (hex.length() < 6) hex = "0" + hex;
        DRAWS.append(s).append('@').append(x).append(',').append(y).append('#').append(hex).append('\n');
    }
}
