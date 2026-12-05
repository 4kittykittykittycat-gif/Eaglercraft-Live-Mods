package livemods.ui;

import java.util.List;
import java.util.function.Consumer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.ObjectSelectionList;
import net.minecraft.client.input.MouseButtonEvent;
import net.minecraft.network.chat.Component;

/** A scrolling list of mods with a letter icon, name, version and status (used by both screens). */
final class ModList extends ObjectSelectionList<ModList.Row> {
  private final Consumer<Mod> onClick;
  private final boolean showVersion;

  ModList(Minecraft mc, int width, int height, int y, Consumer<Mod> onClick, boolean showVersion) {
    super(mc, width, height, y, 36);
    this.onClick = onClick;
    this.showVersion = showVersion;
  }

  void setMods(List<Mod> mods, String selectedKey) {
    clearEntries();
    for (Mod m : mods) {
      Row r = new Row(m);
      addEntry(r);
      if (m.key.equals(selectedKey)) setSelected(r);
    }
  }

  @Override
  public int getRowWidth() {
    return getWidth() - 14;
  }

  final class Row extends ObjectSelectionList.Entry<Row> {
    final Mod mod;

    Row(Mod mod) {
      this.mod = mod;
    }

    @Override
    public Component getNarration() {
      return Component.literal(mod.narration());
    }

    @Override
    public void extractContent(GuiGraphicsExtractor g, int mouseX, int mouseY, boolean hovered, float partialTick) {
      Font font = Minecraft.getInstance().font;
      int x = getContentX(), y = getContentY(), w = getContentWidth();
      g.fill(x, y, x + 32, y + 32, mod.iconColor());
      g.fill(x + 1, y + 1, x + 31, y + 31, mod.iconColor() & 0xFFB0B0B0);
      g.centeredText(font, mod.letter(), x + 16, y + 12, 0xFFFFFFFF);
      int tx = x + 36, tw = w - 38;
      g.text(font, font.plainSubstrByWidth(mod.name, tw), tx, y + 1, 0xFFFFFFFF);
      String second = showVersion ? (mod.version.isEmpty() ? mod.fileName : "v" + mod.version) : mod.fileName;
      g.text(font, font.plainSubstrByWidth(second, tw), tx, y + 12, 0xFF808080);
      g.text(font, font.plainSubstrByWidth(mod.badge(), tw), tx, y + 23, mod.badgeColor());
    }

    @Override
    public boolean mouseClicked(MouseButtonEvent event, boolean doubleClick) {
      ModList.this.setSelected(this);
      onClick.accept(mod);
      return true;
    }
  }
}
