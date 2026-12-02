package com.example.fabric;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.api.EnvType;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientLifecycleEvents;
import net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents;
import net.fabricmc.fabric.api.event.Event;
import net.fabricmc.fabric.api.event.EventFactory;
import net.fabricmc.loader.api.FabricLoader;

public class FabricMod implements ClientModInitializer {
  public interface Ping {
    void ping(String msg);
  }

  public static final Event<Ping> PING = EventFactory.createArrayBacked(Ping.class, listeners -> msg -> {
    for (Ping l : listeners) l.ping(msg);
  });

  private static int ticks, starts;

  @Override
  public void onInitializeClient() {
    FabricLoader loader = FabricLoader.getInstance();
    System.out.println("loader: fabric-api=" + loader.isModLoaded("fabric-api") + " jei=" + loader.isModLoaded("jei") + " client=" + (loader.getEnvironmentType() == EnvType.CLIENT) + " dev=" + loader.isDevelopmentEnvironment());
    ClientLifecycleEvents.CLIENT_STARTED.register(client -> System.out.println("started, client " + (client != null ? "present" : "missing")));
    ClientTickEvents.START_CLIENT_TICK.register(client -> starts++);
    ClientTickEvents.END_CLIENT_TICK.register(client -> {
      ticks++;
      if (ticks % 5 == 0) System.out.println("end ticks " + ticks + " starts " + starts);
    });
    PING.register(msg -> System.out.println("ping A " + msg));
    PING.register(msg -> System.out.println("ping B " + msg));
    PING.invoker().ping("hello");
  }
}
