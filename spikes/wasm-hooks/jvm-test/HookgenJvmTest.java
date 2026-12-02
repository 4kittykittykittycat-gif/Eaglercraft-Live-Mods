import java.lang.reflect.Method;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;
import modlab.gen.Exports;
import modlab.gen.Hooks;
import modlab.gen.JvmDispatch;
import spike.Main;

/**
 * Drives the hook-generated toy game on a desktop JVM (bytecode verification on) with a scripted
 * stand-in for the JS runtime. Exercises every hook position through the real rewritten classes.
 *   java -cp <hooked classes>:<generated classes>:<this> HookgenJvmTest <bridge.json>
 */
public final class HookgenJvmTest implements JvmDispatch {
  boolean cancelRender, cancelTick, cancelTitle;
  boolean cancelled;
  final List<String> log = new ArrayList<>();
  int checks;

  public int fireVoid(int id, int self, Object[] args) {
    log.add("void " + id + " self=" + (self > 0) + " args=" + args.length + (args.length > 1 ? " pt=" + args[1] : ""));
    if (id == 0) return cancelRender ? 1 : 0;
    if (id == 3) return cancelTick ? 1 : 0;
    return 0;
  }

  public Object fireValue(int id, int self, Object v, Object[] args) {
    if (id == 2) return 999;
    return v;
  }

  public Object fireCall(int id, int self, int recv, Object[] args, Object[] enc) {
    if (id == 4) { // drawString(text, x, y, color): draw a shadow then the text with "!"
      String text = (String) args[0];
      int x = (Integer) args[1], y = (Integer) args[2], c = (Integer) args[3];
      Exports.o4(recv, text, x + 1, y + 1, 0x000000);
      Exports.o4(recv, text + "!", x, y, c);
      return null;
    }
    if (id == 6) { // getLaunchedVersion(): redirect to "R" + enclosing x, or cancel the enclosing method
      if (cancelTitle) {
        cancelled = true;
        return null;
      }
      return "R" + enc[1];
    }
    throw new AssertionError("unexpected call hook " + id);
  }

  public Object fireConst(int id, int self, Object v, Object[] enc) {
    return id == 5 ? 0xFFAA00 : v;
  }

  public Object fireArg(int id, int self, Object v, Object[] enc) {
    return id == 7 ? (Integer) v + 10 : v;
  }

  public Object fireMethod(int id, int self, Object[] args) {
    return id == 8 ? "[" + Exports.o8(self) + "]" : null;
  }

  public int takeCancel() {
    boolean c = cancelled;
    cancelled = false;
    return c ? 1 : 0;
  }

  public Object cancelValue() {
    return null;
  }

  void eq(String name, Object got, Object want) {
    checks++;
    if (!String.valueOf(got).equals(String.valueOf(want))) throw new AssertionError(name + ": got <" + got + "> want <" + want + ">");
  }

  static void only(int... ids) {
    for (int i = 0; i < Hooks.ON.length; i++) Hooks.ON[i] = false;
    for (int i : ids) Exports.setHook(i, 1);
  }

  static String title(int x) {
    Main.drainDraws();
    Main.title(x);
    return Main.drainDraws().trim().replace("\n", " | ");
  }

  public static void main(String[] a) throws Exception {
    HookgenJvmTest t = new HookgenJvmTest();
    JvmDispatch.Holder.d = t;
    String bridge = Files.readString(Path.of(a[0]));

    // 1. Everything off = vanilla.
    only();
    Main.drainDraws();
    t.eq("vanilla frame", Main.frame(0.5f) + " " + Main.drainDraws().trim(), "1 hud@0,0#ffffff");
    t.eq("vanilla title", title(5), "Minecraft 26.2@5,2#aaaaaa");
    t.eq("vanilla version", Main.version(), "26.2");
    t.eq("vanilla fps", Main.getFps(), 1234);
    int ticks = Main.ticks();
    Main.bench(0, 100);
    Main.bench(1, 100);
    t.eq("vanilla ticks", Main.ticks() - ticks, 200);

    // 2. HEAD (cancellable) and TAIL on render.
    only(0, 1);
    t.log.clear();
    t.eq("HEAD+TAIL render", Main.frame(0.25f), 2);
    t.eq("hook args (self handle, pt)", String.join(";", t.log), "void 0 self=true args=2 pt=0.25;void 1 self=true args=2 pt=0.25");
    t.cancelRender = true;
    Main.drainDraws();
    t.eq("HEAD cancel skips render", Main.frame(0f) + " draws=" + Main.drainDraws().length(), "2 draws=0");
    t.cancelRender = false;

    // 3. RETURN with value, and HEAD cancel on a void method.
    only(2);
    t.eq("RETURN modifies return value", Main.getFps(), 999);
    only(3);
    t.cancelTick = true;
    ticks = Main.ticks();
    Main.bench(1, 10);
    t.eq("HEAD cancel on tick", Main.ticks() - ticks, 0);
    t.cancelTick = false;
    Main.bench(1, 10);
    t.eq("tick runs when not cancelled", Main.ticks() - ticks, 10);

    // 4. ARG, CONSTANT, INVOKE (value + void), METHOD.
    only(7);
    t.eq("ARG changes a parameter", title(5), "Minecraft 26.2@15,2#aaaaaa");
    only(5);
    t.eq("CONSTANT changes a constant", title(5), "Minecraft 26.2@5,2#ffaa00");
    only(6);
    t.eq("INVOKE replaces a call's value (enclosing args captured)", title(5), "Minecraft R5@5,2#aaaaaa");
    only(6, 7);
    t.eq("INVOKE sees the ARG-modified parameter", title(5), "Minecraft R15@15,2#aaaaaa");
    t.cancelTitle = true;
    t.eq("INVOKE cancel returns from the enclosing method", title(5), "");
    t.cancelTitle = false;
    t.eq("context restored after cancel", title(5), "Minecraft R15@15,2#aaaaaa");
    only(4);
    t.eq("void INVOKE: original called twice with new args", title(5), "Minecraft 26.2@6,3#000000 | Minecraft 26.2!@5,2#aaaaaa");
    only(8);
    t.eq("METHOD wraps a whole method", Main.version(), "[26.2]");
    t.eq("METHOD applies to calls from game code", title(5), "Minecraft [26.2]@5,2#aaaaaa");
    only(4, 5, 6, 7, 8);
    t.eq("all title hooks together", title(5), "Minecraft R15@16,3#000000 | Minecraft R15!@15,2#ffaa00");

    // 5. Bridge exports (names from bridge.json), including private members made reachable.
    only();
    Method inst = Exports.class.getMethod(name(bridge, "net/minecraft/client/Minecraft.getInstance()Lnet/minecraft/client/Minecraft;"), int.class);
    int mc = (Integer) inst.invoke(null, 0);
    t.eq("bridge returns object handles", mc > 0, true);
    Method tick = Exports.class.getMethod(name(bridge, "net/minecraft/client/Minecraft.tick()V"), int.class);
    ticks = Main.ticks();
    tick.invoke(null, mc);
    t.eq("bridge calls a private method", Main.ticks() - ticks, 1);
    Method getFps = Exports.class.getMethod(name(bridge, "net/minecraft/client/Minecraft.getFps()I"), int.class);
    Matcher f = Pattern.compile("\"net/minecraft/client/Minecraft\\.fps:I\": \\{\\s*\"get\": \"(\\w+)\",\\s*\"set\": \"(\\w+)\"").matcher(bridge);
    if (!f.find()) throw new AssertionError("fps field not in bridge.json");
    Exports.class.getMethod(f.group(2), int.class, int.class).invoke(null, mc, 60);
    t.eq("bridge writes a private field", getFps.invoke(null, mc), 60);
    t.eq("bridge reads a private field", Exports.class.getMethod(f.group(1), int.class).invoke(null, mc), 60);
    only(2);
    t.eq("bridge calls go through hooks", getFps.invoke(null, mc), 999);

    System.out.println("OK " + t.checks + " checks");
  }

  static String name(String json, String key) {
    Matcher m = Pattern.compile("\"" + Pattern.quote(key) + "\": \"(\\w+)\"").matcher(json);
    if (!m.find()) throw new AssertionError("not in bridge.json: " + key);
    return m.group(1);
  }
}
