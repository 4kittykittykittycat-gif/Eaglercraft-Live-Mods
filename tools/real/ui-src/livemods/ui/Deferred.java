package livemods.ui;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Screen;
import org.teavm.jso.JSBody;

/**
 * Game calls that mod code asks for but that must not run under a page (JS) frame: changing the screen
 * or disconnecting can make the game wait (storage, the server worker), and TeaVM can't pause through
 * JS — run 47361058374 trapped when a mod's settings screen called Gui.setScreen(parent) on Escape.
 * The page queues them (handles.ts, DEFERRED); this Java hook at the start of Minecraft.tick runs them
 * here, in Java, on the next tick.
 */
public final class Deferred {
  private Deferred() {}

  private static boolean ready;

  public static void run(Minecraft mc) {
    if (!ready) {
      ready = true;
      markReady();
    }
    for (int k = nextKind(); k >= 0; k = nextKind()) {
      Object a = modlab.gen.H.get(handle());
      switch (k) {
        case 0 -> mc.gui.setScreen(a instanceof Screen s ? s : null);
        case 1 -> mc.setScreenAndShow(a instanceof Screen s ? s : null);
        case 2 -> mc.disconnectWithProgressScreen();
        case 3 -> mc.disconnectWithSavingScreen();
        default -> {}
      }
    }
  }

  @JSBody(script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).deferReady = true;")
  private static native void markReady();

  /** The next queued call's kind (its argument becomes handle()), or -1. */
  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.deferNext ? u.deferNext() : -1;")
  private static native int nextKind();

  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.deferArg ? u.deferArg() : 0;")
  private static native int handle();
}
