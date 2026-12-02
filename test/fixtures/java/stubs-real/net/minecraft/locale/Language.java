package net.minecraft.locale;

/** Stand-in with the real 26.2 names (tests only). */
public abstract class Language {
  public static Language getInstance() { return null; }
  public abstract String getOrDefault(String key, String fallback);
  public String getOrDefault(String key) { return getOrDefault(key, key); }
}
