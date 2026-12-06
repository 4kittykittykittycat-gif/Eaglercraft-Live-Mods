package livemods.ui;

import java.util.ArrayList;
import java.util.List;

/** One row of the Mods screens, copied from the page runtime. */
final class Mod {
  String key, id, name, version, description, authors, verdict, status, reason, badgeText, summary, fileName, icon, partsOff;
  boolean enabled, builtin;

  static List<Mod> all() {
    int n = Js.count();
    List<Mod> out = new ArrayList<>(n);
    for (int i = 0; i < n; i++) {
      Mod m = new Mod();
      m.key = Js.get(i, "key");
      m.id = Js.get(i, "id");
      m.name = Js.get(i, "name");
      m.version = Js.get(i, "version");
      m.description = Js.get(i, "description");
      m.authors = Js.get(i, "authors");
      m.verdict = Js.get(i, "verdict");
      m.status = Js.get(i, "status");
      m.reason = Js.get(i, "reason");
      // Player words from the page (src/runtime/words.ts); older pages have none: badge() falls back.
      m.badgeText = Js.get(i, "badge");
      m.summary = Js.get(i, "summary");
      m.fileName = Js.get(i, "fileName");
      m.icon = Js.get(i, "icon");
      m.partsOff = Js.get(i, "partsOff");
      m.enabled = "true".equals(Js.get(i, "enabled"));
      m.builtin = "true".equals(Js.get(i, "builtin"));
      out.add(m);
    }
    return out;
  }

  /** Short label for the verdict/status (always words, so it never rests on colour alone), and its colour. */
  String badge() {
    if (badgeText != null && !badgeText.isEmpty()) return badgeText;
    if (builtin) return "Built in";
    switch (status) {
      case "loading": return "Loading...";
      case "off": return "Off";
      case "disabled": return "Stopped";
      case "rejected": return "Can't run here yet";
      default: break;
    }
    switch (verdict) {
      case "WORKS": return "Running";
      case "WORKS_WITH_LIMITS": return "Running, with limits";
      default: return status;
    }
  }

  int badgeColor() {
    if (builtin) return 0xFF55FFFF;
    switch (status) {
      case "loading": return 0xFFAAAAAA;
      case "off": return 0xFF808080;
      case "disabled": return 0xFFFF5555;
      case "rejected": return 0xFFFFAA00;
      default: return "WORKS".equals(verdict) ? 0xFF55FF55 : 0xFFFFFF55;
    }
  }

  /** What a screen reader says for this mod: name, status, and the plain sentence. */
  String narration() {
    StringBuilder b = new StringBuilder(name == null ? "" : name).append(". ").append(badge()).append('.');
    if (summary != null && !summary.isEmpty()) b.append(' ').append(summary);
    return b.toString();
  }

  int iconColor() {
    int h = (id == null || id.isEmpty() ? name : id).hashCode();
    float hue = ((h & 0xFFFF) / 65535f);
    int r = (int) (80 + 120 * Math.abs(Math.sin(hue * 6.28)));
    int g = (int) (80 + 120 * Math.abs(Math.sin(hue * 6.28 + 2.1)));
    int b = (int) (80 + 120 * Math.abs(Math.sin(hue * 6.28 + 4.2)));
    return 0xFF000000 | (r << 16) | (g << 8) | b;
  }

  /** Running, or running with limits. */
  boolean running() {
    return !builtin && enabled && ("WORKS".equals(verdict) || "WORKS_WITH_LIMITS".equals(verdict)) && !"disabled".equals(status) && !"rejected".equals(status) && !"off".equals(status);
  }

  /** Whether the search text matches (name, id, file name or author; any case). */
  boolean matches(String query) {
    if (query == null || query.isBlank()) return true;
    String q = query.trim().toLowerCase();
    for (String s : new String[] {name, id, fileName, authors}) if (s != null && s.toLowerCase().contains(q)) return true;
    return false;
  }

  String letter() {
    String s = name == null || name.isEmpty() ? "?" : name.substring(0, 1);
    return s.toUpperCase();
  }
}
