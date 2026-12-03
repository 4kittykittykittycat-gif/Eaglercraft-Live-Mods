package com.example.optuser;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.loader.api.FabricLoader;

public class OptUser implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    if (FabricLoader.getInstance().isModLoaded("absent")) System.out.println("[optuser] " + com.example.absent.Thing.hello());
    else System.out.println("[optuser] absent mod not loaded, integration off");
  }
}
