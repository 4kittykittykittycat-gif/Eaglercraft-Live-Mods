package net.fabricmc.fabric.api.client.event.lifecycle.v1;

import net.fabricmc.fabric.api.event.Event;
import net.minecraft.client.Minecraft;

public final class ClientLifecycleEvents {
  private ClientLifecycleEvents() {}
  public static final Event<ClientStarted> CLIENT_STARTED = null;
  @FunctionalInterface public interface ClientStarted { void onClientStarted(Minecraft client); }
}
