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

  @JSFunctor
  interface Action extends JSObject {
    void run();
  }

  /** Lets the page (tests, the web panel) open the Mods screen. */
  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).openMods = f;")
  static native void registerOpen(Action f);

  @JSBody(params = {"f"}, script = "var m = globalThis.modlab || (globalThis.modlab = {}); (m.ui || (m.ui = {})).openImport = f;")
  static native void registerOpenImport(Action f);
}
