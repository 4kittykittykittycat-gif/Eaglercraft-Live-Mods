package livemods.ui;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.client.gui.screens.worldselection.CreateWorldScreen;
import net.minecraft.client.gui.screens.worldselection.SelectWorldScreen;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.contents.TranslatableContents;

/** Built-in entry points (Java hooks from tools/real/hooks.decl.json): the Mods button. */
public final class LiveModsUi {
  private LiveModsUi() {}

  private static Screen lastMenu;
  private static boolean registered;

  /** TitleScreen.init TAIL: a full-width Mods button under Multiplayer; everything below moves down. */
  public static void afterTitleInit(TitleScreen screen) {
    register(screen);
    AbstractWidget anchor = find(screen, "menu.multiplayer");
    int x, y, w;
    if (anchor != null) {
      x = anchor.getX();
      y = anchor.getY() + 24;
      w = anchor.getWidth();
      for (GuiEventListener l : screen.children())
        if (l instanceof AbstractWidget wdg && wdg.getY() >= y && wdg.getY() < screen.height - 20) wdg.setY(wdg.getY() + 24);
    } else {
      x = screen.width / 2 - 100;
      y = screen.height / 4 + 48 + 72;
      w = 200;
    }
    screen.addRenderableWidget(Button.builder(Component.literal("Mods"), b -> open(screen)).bounds(x, y, w, 20).build());
  }

  /** PauseScreen.init TAIL: Mods takes the place of "Send Feedback" (or goes under the menu). */
  public static void afterPauseInit(PauseScreen screen) {
    register(screen);
    AbstractWidget slot = find(screen, "menu.sendFeedback");
    if (slot == null) slot = find(screen, "menu.reportBugs");
    if (slot != null) {
      slot.visible = false;
      slot.active = false;
      screen.addRenderableWidget(Button.builder(Component.literal("Mods"), b -> open(screen)).bounds(slot.getX(), slot.getY(), slot.getWidth(), 20).build());
      return;
    }
    int bottom = 0, x = screen.width / 2 - 102, w = 204;
    for (GuiEventListener l : screen.children())
      if (l instanceof Button b && b.visible) {
        bottom = Math.max(bottom, b.getBottom());
        if (b.getWidth() >= 200) {
          x = b.getX();
          w = b.getWidth();
        }
      }
    if (bottom == 0) return; // pause menu hidden (F3+Esc)
    screen.addRenderableWidget(Button.builder(Component.literal("Mods"), b -> open(screen)).bounds(x, bottom + 4, w, 20).build());
  }

  static void open(Screen parent) {
    Minecraft.getInstance().gui.setScreen(new ModsScreen(parent));
  }

  private static void register(Screen menu) {
    lastMenu = menu;
    if (registered) return;
    registered = true;
    // Page callbacks run outside the game loop: queue them on it.
    Minecraft mc = Minecraft.getInstance();
    Js.registerOpen(() -> mc.execute(() -> open(lastMenu)));
    ModResources.register();
    ModPacks.register();
    ClientCommands.init();
    Js.registerState(() -> state(mc));
    Js.registerOpenImport(() -> mc.execute(() -> mc.gui.setScreen(new ImportModsScreen(new ModsScreen(lastMenu)))));
    Js.registerOpenConfig(key -> mc.execute(() -> {
      Object s = modlab.gen.H.get(Js.openConfig(key, modlab.gen.H.of(new ModsScreen(lastMenu))));
      if (s instanceof Screen screen) mc.gui.setScreen(screen);
    }));
  }

  /** "world", "title", "pause", "selectWorld", "createWorld", "mods", "loading", or "screen". */
  static String state(Minecraft mc) {
    Screen s = mc.gui.screen();
    if (s == null) return mc.level != null && mc.player != null ? "world" : "loading";
    if (s instanceof TitleScreen) return "title";
    if (s instanceof PauseScreen) return "pause";
    if (s instanceof SelectWorldScreen) return "selectWorld";
    if (s instanceof CreateWorldScreen) return "createWorld";
    if (s instanceof ModsScreen || s instanceof ImportModsScreen) return "mods";
    if (s instanceof modlab.gen.Peer) return mc.level != null ? "world+modscreen" : "modscreen";
    return mc.level != null ? "world+screen" : "screen";
  }

  private static AbstractWidget find(Screen screen, String key) {
    for (GuiEventListener l : screen.children())
      if (l instanceof AbstractWidget w && w.getMessage() != null && w.getMessage().getContents() instanceof TranslatableContents t && key.equals(t.getKey())) return w;
    return null;
  }
}
