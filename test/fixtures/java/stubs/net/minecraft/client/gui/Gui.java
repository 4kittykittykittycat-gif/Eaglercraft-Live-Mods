package net.minecraft.client.gui;
public class Gui {
  public void render(GuiGraphics g, float partialTick) { g.drawString("x", 0, 0, 0xFFFFFF); }
  public void renderTitle(GuiGraphics g, int x) { String v = net.minecraft.client.Minecraft.getInstance().getLaunchedVersion(); g.drawString("Minecraft " + v, x, 2, 0xAAAAAA); }
}
