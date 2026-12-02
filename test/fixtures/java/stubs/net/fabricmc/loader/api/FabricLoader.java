package net.fabricmc.loader.api;

import net.fabricmc.api.EnvType;

public interface FabricLoader {
  static FabricLoader getInstance() { return null; }
  boolean isModLoaded(String id);
  EnvType getEnvironmentType();
  boolean isDevelopmentEnvironment();
}
