package livemods.ui;

import java.util.ArrayList;
import java.util.List;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.network.chat.Component;

/** Import Mods: like the resource pack screen. Click a mod to move it between Available and Enabled. */
public final class ImportModsScreen extends Screen {
  private final Screen parent;
  private ModList available, enabled;
  private int revision = -1;
  private int listTop, listWidth;

  public ImportModsScreen(Screen parent) {
    super(Component.literal("Import Mods"));
    this.parent = parent;
  }

  @Override
  public void init() {
    listTop = 48;
    listWidth = Math.min(200, this.width / 2 - 12);
    int listHeight = this.height - listTop - 36;
    available = new ModList(this.minecraft, listWidth, listHeight, listTop, m -> Js.setEnabled(m.key, true), false);
    available.setX(this.width / 2 - 4 - listWidth);
    enabled = new ModList(this.minecraft, listWidth, listHeight, listTop, m -> Js.setEnabled(m.key, false), false);
    enabled.setX(this.width / 2 + 4);
    addRenderableWidget(available);
    addRenderableWidget(enabled);
    addRenderableWidget(Button.builder(Component.literal("Add .jar files..."), b -> Js.pickFiles()).bounds(this.width / 2 - 154, this.height - 28, 150, 20).build());
    addRenderableWidget(Button.builder(Component.literal("Done"), b -> onClose()).bounds(this.width / 2 + 4, this.height - 28, 150, 20).build());
    revision = -1;
    refresh();
  }

  private void refresh() {
    int now = Js.revision();
    if (now == revision) return;
    revision = now;
    List<Mod> on = new ArrayList<>(), off = new ArrayList<>();
    for (Mod m : Mod.all()) {
      if (m.builtin) continue;
      (m.enabled ? on : off).add(m);
    }
    available.setMods(off, "");
    enabled.setMods(on, "");
    available.setEmptyText(off.isEmpty() && !on.isEmpty() ? "Every mod is turned on. Click one on the right to turn it off." : "");
    enabled.setEmptyText(on.isEmpty() && !off.isEmpty() ? "No mods turned on. Click one on the left to turn it on." : "");
  }

  @Override
  public void tick() {
    refresh();
  }

  @Override
  public void extractRenderState(GuiGraphicsExtractor g, int mouseX, int mouseY, float partialTick) {
    super.extractRenderState(g, mouseX, mouseY, partialTick);
    g.centeredText(this.font, this.title, this.width / 2, 8, 0xFFFFFFFF);
    g.centeredText(this.font, "Drag and drop .jar files into this window to add mods", this.width / 2, 20, 0xFF808080);
    g.centeredText(this.font, "Available (click to turn on)", this.width / 2 - 4 - listWidth / 2, listTop - 12, 0xFFFFFFFF);
    g.centeredText(this.font, "Enabled (click to turn off)", this.width / 2 + 4 + listWidth / 2, listTop - 12, 0xFFFFFFFF);
    if (Js.count() <= 3) g.centeredText(this.font, "No mods yet: add .jar files (they stay in this browser)", this.width / 2, this.height / 2, 0xFFAAAAAA);
  }

  @Override
  public boolean mouseDragged(net.minecraft.client.input.MouseButtonEvent event, double dx, double dy) {
    for (ModList l : new ModList[] {available, enabled}) if (l != null && l.isDraggingBar()) return l.mouseDragged(event, dx, dy);
    return super.mouseDragged(event, dx, dy);
  }

  @Override
  public boolean mouseReleased(net.minecraft.client.input.MouseButtonEvent event) {
    for (ModList l : new ModList[] {available, enabled}) if (l != null && l.isDraggingBar()) l.mouseReleased(event);
    return super.mouseReleased(event);
  }

  @Override
  public void onClose() {
    this.minecraft.gui.setScreen(parent);
  }
}
