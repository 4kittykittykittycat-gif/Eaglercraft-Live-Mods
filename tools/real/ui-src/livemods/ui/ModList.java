package livemods.ui;

import java.util.List;
import java.util.function.Consumer;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.ObjectSelectionList;
import net.minecraft.client.input.MouseButtonEvent;
import net.minecraft.network.chat.Component;

/**
 * A scrolling list of mods: icon (the jar's own, or a letter tile), name, version and status. Used by both
 * screens. The scrollbar is drawn and dragged here (thumb drag, or click the track to jump), inside the
 * list's own bounds, so it works with the mouse whatever the game's default scrollbar placement is.
 */
final class ModList extends ObjectSelectionList<ModList.Row> {
  static final int BAR = 6;
  private final Consumer<Mod> onClick;
  private final boolean showVersion;
  private boolean dragging;
  private double grab;
  private String empty = "";

  ModList(Minecraft mc, int width, int height, int y, Consumer<Mod> onClick, boolean showVersion) {
    super(mc, width, height, y, 36);
    this.onClick = onClick;
    this.showVersion = showVersion;
  }

  void setMods(List<Mod> mods, String selectedKey) {
    double keep = scrollAmount();
    clearEntries();
    for (Mod m : mods) {
      Row r = new Row(m);
      addEntry(r);
      if (m.key.equals(selectedKey)) setSelected(r);
    }
    setScrollAmount(keep);
  }

  /** What the list says when it has no rows. */
  void setEmptyText(String text) {
    empty = text == null ? "" : text;
  }

  // Rows from the left edge to just before the scrollbar.
  @Override
  public int getRowWidth() {
    return getWidth() - BAR - 6;
  }

  @Override
  public int getRowLeft() {
    return getX() + 2;
  }

  @Override
  public int getRowRight() {
    return getRowLeft() + getRowWidth();
  }

  // Our own bar position (not an override: the port's AbstractSelectionList differs from vanilla there).
  private int lmBarX() {
    return getX() + getWidth() - BAR;
  }

  private int lmMaxScroll() {
    return Math.max(0, maxScrollAmount());
  }

  private int lmThumbHeight() {
    int h = getHeight();
    return Math.max(24, Math.min(h - 4, (int) ((long) h * h / Math.max(1, contentHeight()))));
  }

  private int lmThumbTop() {
    int max = lmMaxScroll();
    return getY() + (max == 0 ? 0 : (int) (scrollAmount() * (getHeight() - lmThumbHeight()) / max));
  }

  private boolean lmOverBar(double x, double y) {
    return lmMaxScroll() > 0 && x >= lmBarX() - 2 && x < getX() + getWidth() && y >= getY() && y < getY() + getHeight();
  }

  private void lmScrollTo(double mouseY) {
    int track = getHeight() - lmThumbHeight();
    if (track <= 0) return;
    double t = (mouseY - grab - getY()) / track;
    setScrollAmount(Math.max(0, Math.min(1, t)) * lmMaxScroll());
  }

  @Override
  public boolean mouseClicked(MouseButtonEvent event, boolean doubleClick) {
    if (event.button() == 0 && lmOverBar(event.x(), event.y())) {
      int top = lmThumbTop(), th = lmThumbHeight();
      // On the thumb: keep where it was grabbed. On the track: centre the thumb on the mouse.
      grab = event.y() >= top && event.y() < top + th ? event.y() - top : th / 2.0;
      dragging = true;
      lmScrollTo(event.y());
      return true;
    }
    return super.mouseClicked(event, doubleClick);
  }

  @Override
  public boolean mouseDragged(MouseButtonEvent event, double dx, double dy) {
    if (dragging) {
      lmScrollTo(event.y());
      return true;
    }
    return super.mouseDragged(event, dx, dy);
  }

  @Override
  public boolean mouseReleased(MouseButtonEvent event) {
    if (dragging && event.button() == 0) {
      dragging = false;
      return true;
    }
    return super.mouseReleased(event);
  }

  boolean isDraggingBar() {
    return dragging;
  }

  @Override
  public void extractWidgetRenderState(GuiGraphicsExtractor g, int mouseX, int mouseY, float partialTick) {
    super.extractWidgetRenderState(g, mouseX, mouseY, partialTick);
    int x = lmBarX(), y = getY(), h = getHeight();
    if (children().isEmpty() && !empty.isEmpty()) {
      Font font = Minecraft.getInstance().font;
      g.textWithWordWrap(font, Component.literal(empty), getX() + 8, y + 10, getWidth() - 16, 0xFFAAAAAA);
    }
    if (lmMaxScroll() <= 0) return;
    // Track, then the thumb (lighter while hovered or dragged), over whatever the game drew there.
    g.fill(x, y, x + BAR, y + h, 0xFF101010);
    int top = lmThumbTop(), th = lmThumbHeight();
    boolean hot = dragging || lmOverBar(mouseX, mouseY) && mouseY >= top && mouseY < top + th;
    g.fill(x, top, x + BAR, top + th, hot ? 0xFFE0E0E0 : 0xFF9A9A9A);
    g.fill(x, top, x + BAR - 1, top + th - 1, hot ? 0xFFFFFFFF : 0xFFC6C6C6);
  }

  /** The mod's icon at (x, y), 32 px: the jar's own picture when it has one, else a coloured letter tile. */
  static void icon(GuiGraphicsExtractor g, Font font, Mod mod, int x, int y) {
    if (ModIcons.draw(g, mod, x, y, 32)) return;
    g.fill(x, y, x + 32, y + 32, mod.iconColor());
    g.fill(x + 1, y + 1, x + 31, y + 31, mod.iconColor() & 0xFFB0B0B0);
    g.centeredText(font, mod.letter(), x + 16, y + 12, 0xFFFFFFFF);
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
      if (hovered) g.fill(x - 1, y - 1, x + w + 1, y + 33, 0x30FFFFFF);
      icon(g, font, mod, x, y);
      int tx = x + 37, tw = w - 39;
      g.text(font, font.plainSubstrByWidth(mod.name, tw), tx, y + 1, 0xFFFFFFFF);
      String second = showVersion ? (mod.version.isEmpty() ? mod.fileName : "v" + mod.version) : mod.fileName;
      g.text(font, font.plainSubstrByWidth(second, tw), tx, y + 12, 0xFF808080);
      // A status dot plus words (never colour alone).
      g.fill(tx, y + 25, tx + 5, y + 30, mod.badgeColor());
      g.text(font, font.plainSubstrByWidth(mod.badge(), tw - 8), tx + 8, y + 23, mod.badgeColor());
    }

    @Override
    public boolean mouseClicked(MouseButtonEvent event, boolean doubleClick) {
      ModList.this.setSelected(this);
      onClick.accept(mod);
      return true;
    }
  }
}
