package net.minecraft.client;

/** Stand-in with real 26.2 names, for local tests only. CI compiles the mods against the official jar. */
public class Minecraft {
  public final net.minecraft.client.gui.Font font = null;
  public static Minecraft getInstance() { return null; }
  public void tick() {}
}
