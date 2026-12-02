package net.fabricmc.loader.api.metadata;

import java.util.Collection;
import net.fabricmc.loader.api.Version;

public interface ModMetadata {
  String getId();
  String getName();
  Version getVersion();
  String getDescription();
  Collection<Person> getAuthors();
}
