package livemods.ui;

import java.util.List;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.EditBox;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;

/** Mods: every mod in this client (built in and imported), with details. Import Mods opens the pack-style screen. */
public final class ModsScreen extends Screen {
  private final Screen parent;
  private ModList list;
  private Mod selected;
  private String selectedKey = "builtin:livemods";
  private int revision = -1;
  private Button toggle, remove, config;
  private int panelX;
  private EditBox search;
  private String query = "";
  private int total, running, stopped;

  public ModsScreen(Screen parent) {
    super(Component.literal("Mods"));
    this.parent = parent;
  }

  @Override
  public void init() {
    int listWidth = Math.min(this.width / 2 - 4, 240);
    // Search first (typing filters right away), then the list under it.
    search = new EditBox(this.font, 5, 30, listWidth - 2, 18, Component.literal("Search mods"));
    search.setHint(Component.literal("Search mods..."));
    search.setValue(query);
    search.setResponder(text -> {
      query = text;
      revision = -1;
      refresh();
    });
    addRenderableWidget(search);
    list = new ModList(this.minecraft, listWidth, this.height - 90, 52, m -> select(m), true);
    list.setX(4);
    addRenderableWidget(list);
    panelX = listWidth + 14;
    int half = (this.width - panelX - 10) / 2;
    toggle = addRenderableWidget(Button.builder(Component.literal("Disable"), b -> {
      if (selected != null && !selected.builtin) Js.setEnabled(selected.key, !selected.enabled);
    }).bounds(panelX, this.height - 54, half - 2, 20).build());
    remove = addRenderableWidget(Button.builder(Component.literal("Remove"), b -> {
      if (selected != null && !selected.builtin) Js.remove(selected.key);
    }).bounds(panelX + half + 2, this.height - 54, half - 2, 20).build());
    config = addRenderableWidget(Button.builder(Component.literal("Config"), b -> openConfig())
        .bounds(panelX, this.height - 78, half * 2, 20).build());
    addRenderableWidget(Button.builder(Component.literal("Import Mods"), b -> this.minecraft.gui.setScreen(new ImportModsScreen(this)))
        .bounds(this.width / 2 - 154, this.height - 28, 150, 20).build());
    addRenderableWidget(Button.builder(Component.literal("Done"), b -> onClose()).bounds(this.width / 2 + 4, this.height - 28, 150, 20).build());
    revision = -1;
    refresh();
  }

  private void select(Mod m) {
    selected = m;
    selectedKey = m.key;
    updateButtons();
  }

  private void updateButtons() {
    boolean user = selected != null && !selected.builtin;
    toggle.visible = remove.visible = user;
    if (user) toggle.setMessage(Component.literal(selected.enabled ? "Disable" : "Enable"));
    config.visible = user && selected.enabled && Js.hasConfig(selected.key);
  }

  /** The mod's own settings screen (its Mod Menu integration), shown with this screen as its parent. */
  private void openConfig() {
    if (selected == null || selected.builtin) return;
    Object s = modlab.gen.H.get(Js.openConfig(selected.key, modlab.gen.H.of(this)));
    if (s instanceof Screen screen) this.minecraft.gui.setScreen(screen);
  }

  private void refresh() {
    int now = Js.revision();
    if (now == revision) return;
    revision = now;
    List<Mod> all = Mod.all();
    total = running = stopped = 0;
    List<Mod> mods = new java.util.ArrayList<>();
    for (Mod m : all) {
      if (!m.builtin) {
        total++;
        if (m.running()) running++;
        else if (m.enabled && ("disabled".equals(m.status) || "rejected".equals(m.status))) stopped++;
      }
      if (m.matches(query)) mods.add(m);
    }
    list.setEmptyText(query.isBlank() ? "" : "No mods match \"" + query.trim() + "\"");
    selected = null;
    for (Mod m : mods) if (m.key.equals(selectedKey)) selected = m;
    if (selected == null && !mods.isEmpty()) {
      selected = mods.get(0);
      selectedKey = selected.key;
    }
    list.setMods(mods, selectedKey);
    updateButtons();
  }

  @Override
  public void tick() {
    refresh();
  }

  @Override
  public void extractRenderState(GuiGraphicsExtractor g, int mouseX, int mouseY, float partialTick) {
    super.extractRenderState(g, mouseX, mouseY, partialTick);
    g.centeredText(this.font, this.title, this.width / 2, 6, 0xFFFFFFFF);
    String counts = total == 0 ? "No mods added yet: press Import Mods, or drop .jar files on this window"
        : total + (total == 1 ? " mod" : " mods") + "  \u00b7  " + running + " running" + (stopped > 0 ? "  \u00b7  " + stopped + " stopped" : "");
    g.centeredText(this.font, counts, this.width / 2, 17, 0xFF9A9A9A);
    if (Js.count() == 0) {
      g.centeredText(this.font, "Live Mods is not loaded on this page", this.width / 2, this.height / 2, 0xFFFF5555);
      return;
    }
    if (selected == null) return;
    int x = panelX, y = 32, w = this.width - panelX - 10;
    ModList.icon(g, this.font, selected, x, y);
    g.text(this.font, this.font.plainSubstrByWidth(selected.name, w - 38), x + 38, y + 2, 0xFFFFFFFF);
    g.text(this.font, this.font.plainSubstrByWidth(selected.version.isEmpty() ? "" : "v" + selected.version, w - 38), x + 38, y + 13, 0xFF808080);
    g.text(this.font, this.font.plainSubstrByWidth(selected.badge(), w - 38), x + 38, y + 24, selected.badgeColor());
    y += 42;
    if (!selected.authors.isEmpty()) {
      g.text(this.font, this.font.plainSubstrByWidth("By " + selected.authors, w), x, y, 0xFFAAAAAA);
      y += 12;
    }
    if (!selected.description.isEmpty()) {
      g.textWithWordWrap(this.font, Component.literal(selected.description), x, y, w, 0xFFFFFFFF);
      y += this.font.wordWrapHeight(Component.literal(selected.description), w) + 6;
    }
    // The plain sentence first (src/runtime/words.ts), then the technical reason as a details line.
    if (selected.summary != null && !selected.summary.isEmpty() && !selected.builtin) {
      g.textWithWordWrap(this.font, Component.literal(selected.summary), x, y, w, selected.badgeColor());
      y += this.font.wordWrapHeight(Component.literal(selected.summary), w) + 4;
    }
    if (!selected.reason.isEmpty() && !selected.builtin && !"active".equals(selected.status)) {
      Component details = Component.literal("Details: " + selected.reason);
      g.textWithWordWrap(this.font, details, x, y, w, 0xFF9A9A9A);
      y += this.font.wordWrapHeight(details, w) + 6;
    }
    if (selected.partsOff != null && !selected.partsOff.isEmpty() && "active".equals(selected.status)) {
      Component off = Component.literal("Switched off: " + selected.partsOff);
      g.textWithWordWrap(this.font, off, x, y, w, 0xFF9A9A9A);
      y += Math.min(this.font.wordWrapHeight(off, w), 60) + 6;
    }
    if (!selected.fileName.isEmpty()) g.text(this.font, this.font.plainSubstrByWidth(selected.fileName, w), x, y, 0xFF8A8A8A);
  }

  // Thumb drags keep going when the mouse leaves the list (the screen forwards them to the list).
  @Override
  public boolean mouseDragged(net.minecraft.client.input.MouseButtonEvent event, double dx, double dy) {
    if (list != null && list.isDraggingBar()) return list.mouseDragged(event, dx, dy);
    return super.mouseDragged(event, dx, dy);
  }

  @Override
  public boolean mouseReleased(net.minecraft.client.input.MouseButtonEvent event) {
    if (list != null && list.isDraggingBar()) list.mouseReleased(event);
    return super.mouseReleased(event);
  }

  @Override
  public void onClose() {
    this.minecraft.gui.setScreen(parent);
  }
}
