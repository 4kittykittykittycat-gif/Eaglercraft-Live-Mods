package livemods.ui;

import org.teavm.jso.JSBody;
import org.teavm.jso.JSFunctor;
import org.teavm.jso.JSObject;

/** Calls into the page runtime (src/web/page.ts, modlab.ui). Safe when the page runtime is missing. */
final class Js {
  private Js() {}

  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.revision ? u.revision() : 0;")
  static native int revision();

  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.count ? u.count() : 0;")
  static native int count();

  @JSBody(params = {"i", "f"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.get ? u.get(i, f) : '';")
  static native String get(int i, String field);

  @JSBody(params = {"k", "on"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; if (u && u.setEnabled) u.setEnabled(k, on);")
  static native void setEnabled(String key, boolean on);

  @JSBody(params = {"k"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; if (u && u.remove) u.remove(k);")
  static native void remove(String key);

  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; if (u && u.pickFiles) u.pickFiles();")
  static native void pickFiles();

  // Mods' own settings screens (Mod Menu's "modmenu" entrypoint): the page returns the screen's handle.
  @JSBody(params = {"k"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; return !!(u && u.hasConfig && u.hasConfig(k));")
  static native boolean hasConfig(String key);

  @JSBody(params = {"k", "p"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.openConfig ? (u.openConfig(k, p) | 0) : 0;")
  static native int openConfig(String key, int parentHandle);

  // Mod assets held by the page (assets/... paths of saved, enabled jars).
  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.resCount ? u.resCount() : 0;")
  static native int resCount();

  @JSBody(params = {"i"}, script = "return globalThis.modlab.ui.resPath(i);")
  static native String resPath(int i);

  @JSBody(params = {"p"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; return !!(u && u.resHas && u.resHas(p));")
  static native boolean resHas(String path);

  @JSBody(params = {"p"}, script = "return globalThis.modlab.ui.resBase64(p);")
  static native String resBase64(String path);

  // Mods' built-in resource packs held by the page (paths inside each pack's folder).
  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.packCount ? u.packCount() : 0;")
  static native int packCount();

  @JSBody(params = {"i"}, script = "return globalThis.modlab.ui.packId(i);")
  static native String packId(int i);

  @JSBody(params = {"i"}, script = "return globalThis.modlab.ui.packTitle(i);")
  static native String packTitle(int i);

  @JSBody(params = {"i"}, script = "return globalThis.modlab.ui.packFileCount(i) | 0;")
  static native int packFileCount(int i);

  @JSBody(params = {"i", "j"}, script = "return globalThis.modlab.ui.packFile(i, j);")
  static native String packFile(int i, int j);

  @JSBody(params = {"i", "p"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; return !!(u && u.packHas && u.packHas(i, p));")
  static native boolean packHas(int i, String path);

  @JSBody(params = {"i", "p"}, script = "return globalThis.modlab.ui.packBase64(i, p);")
  static native String packBase64(int i, String path);

  @JSFunctor
  interface Count extends JSObject {
    int get();
  }

  /** Tests: how many mod packs the game's Resource Packs list offers. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).packsOffered = f;")
  static native void registerPacksOffered(Count f);

  @JSFunctor
  interface Action extends JSObject {
    void run();
  }

  @JSFunctor
  interface Text extends JSObject {
    String get();
  }

  /** What the game is showing (title, world, a screen...): for the page and our tests. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).state = f;")
  static native void registerState(Text f);

  /** Lets the page (tests, the web panel) open the Mods screen. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).openMods = f;")
  static native void registerOpen(Action f);

  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).openImport = f;")
  static native void registerOpenImport(Action f);

  @JSFunctor
  interface KeyAction extends JSObject {
    void run(String key);
  }

  /** Lets the page (tests) open a mod's own settings screen by library key. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).openConfigScreen = f;")
  static native void registerOpenConfig(KeyAction f);

  // Client commands (ClientCommands.java): the page's runtime holds the mods' registrations.
  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return !!(u && u.hasClientCommands && u.hasClientCommands());")
  static native boolean hasClientCommands();

  @JSBody(params = {"h", "c"}, script = "var u = globalThis.modlab && globalThis.modlab.ui; if (u && u.registerClientCommands) u.registerClientCommands(h, c);")
  static native void registerClientCommands(int dispatcherHandle, int buildContextHandle);

  @JSBody(script = "var u = globalThis.modlab && globalThis.modlab.ui; return u && u.commandSource ? (u.commandSource() | 0) : 0;")
  static native int commandSource();

  @JSFunctor
  interface ChatLine extends JSObject {
    void add(int componentHandle, boolean error);
  }

  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).chat = f;")
  static native void registerChat(ChatLine f);

  @JSFunctor
  interface CommandRun extends JSObject {
    boolean run(String command);
  }

  /** Tests: type a command as if from the chat screen. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).runCommand = f;")
  static native void registerRunCommand(CommandRun f);

  /** Tests: the client commands mods registered (comma-separated root names). */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).commandNames = f;")
  static native void registerCommandNames(Text f);

  /** Lets the page ask for a resource reload after mods with assets change. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).reloadResources = f;")
  static native void registerReload(Action f);
}
