package net.fabricmc.loader.api;

import java.io.File;
import java.nio.file.Path;
import java.util.Collection;
import java.util.List;
import java.util.Optional;
import net.fabricmc.api.EnvType;
import net.fabricmc.loader.api.entrypoint.EntrypointContainer;

public interface FabricLoader {
  static FabricLoader getInstance() { return null; }
  boolean isModLoaded(String id);
  EnvType getEnvironmentType();
  boolean isDevelopmentEnvironment();
  Optional<ModContainer> getModContainer(String id);
  Collection<ModContainer> getAllMods();
  <T> List<EntrypointContainer<T>> getEntrypointContainers(String key, Class<T> type);
  <T> List<T> getEntrypoints(String key, Class<T> type);
  Path getConfigDir();
  Path getGameDir();
  File getConfigDirectory();
  File getGameDirectory();
}
