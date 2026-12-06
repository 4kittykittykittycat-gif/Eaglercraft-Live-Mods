package livemods.ui;

import com.mojang.brigadier.CommandDispatcher;
import com.mojang.brigadier.exceptions.CommandSyntaxException;
import net.minecraft.ChatFormatting;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.network.chat.Component;

/**
 * Fabric's client commands. Mods register them (ClientCommandRegistrationCallback) into a dispatcher
 * of their own, made the first time a command is typed. A typed command whose first word is one of
 * theirs runs here and is not sent to the server; everything else goes on as usual.
 * Java hook (tools/real/hooks.decl.json): ClientPacketListener.sendCommand / sendUnattendedCommand HEAD.
 */
public final class ClientCommands {
  private ClientCommands() {}

  private static CommandDispatcher<Object> dispatcher;
  private static boolean registered;

  /** ClientPacketListener.sendCommand HEAD: true = handled here (the server never sees it). */
  public static boolean onSendCommand(ClientPacketListener self, String command) {
    return run(command);
  }

  /** ClientPacketListener.sendUnattendedCommand HEAD (commands from clickable chat text). */
  public static boolean onSendUnattendedCommand(ClientPacketListener self, String command, Screen screen) {
    return run(command);
  }

  /** The mods' dispatcher, made (and filled by their registration callbacks) on first use; null if no mod has client commands. */
  private static CommandDispatcher<Object> dispatcher() {
    if (!Js.hasClientCommands()) return null;
    if (dispatcher == null) {
      dispatcher = new CommandDispatcher<>();
      Js.registerClientCommands(modlab.gen.H.of(dispatcher), buildContext());
    }
    return dispatcher;
  }

  /** The world's CommandBuildContext (0 = none: no world yet). */
  private static int buildContext() {
    try {
      net.minecraft.client.multiplayer.ClientPacketListener c = net.minecraft.client.Minecraft.getInstance().getConnection();
      if (c == null) return 0;
      return modlab.gen.H.of(net.minecraft.commands.CommandBuildContext.simple(c.registryAccess(), c.enabledFeatures()));
    } catch (Throwable t) {
      return 0;
    }
  }

  static boolean run(String command) {
    init();
    CommandDispatcher<Object> dispatcher = dispatcher();
    if (dispatcher == null) return false;
    int space = command.indexOf(' ');
    String root = space < 0 ? command : command.substring(0, space);
    if (dispatcher.getRoot().getChild(root) == null) return false;
    Object source = modlab.gen.H.get(Js.commandSource());
    if (source == null) return false;
    try {
      dispatcher.execute(command, source);
    } catch (CommandSyntaxException e) {
      chat(Component.literal(String.valueOf(e.getMessage())), true);
    } catch (RuntimeException e) {
      chat(Component.literal("Command failed: " + e.getMessage()), true);
    }
    return true;
  }

  static void chat(Component c, boolean error) {
    Minecraft mc = Minecraft.getInstance();
    mc.gui.chatListener().handleSystemMessage(error ? c.copy().withStyle(ChatFormatting.RED) : c, false);
  }

  /** Page callbacks (chat lines, the tests' command runner); also called from LiveModsUi at the first menu. */
  static void init() {
    if (registered) return;
    registered = true;
    Js.registerChat((handle, error) -> {
      Object c = modlab.gen.H.get(handle);
      if (c instanceof Component component) chat(component, error);
    });
    Js.registerRunCommand(command -> run(command.startsWith("/") ? command.substring(1) : command));
    Js.registerCommandNames(() -> {
      CommandDispatcher<Object> d = dispatcher();
      if (d == null) return "";
      StringBuilder sb = new StringBuilder();
      for (com.mojang.brigadier.tree.CommandNode<Object> n : d.getRoot().getChildren()) sb.append(sb.length() == 0 ? "" : ",").append(n.getName());
      return sb.toString();
    });
  }
}
