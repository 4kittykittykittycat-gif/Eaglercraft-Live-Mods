package livemods.ui;

import com.mojang.blaze3d.platform.NativeImage;
import java.util.Base64;
import java.util.HashMap;
import java.util.Map;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.renderer.RenderPipelines;
import net.minecraft.client.renderer.texture.DynamicTexture;
import net.minecraft.resources.Identifier;

/**
 * Mod icons: the PNG named by the jar's fabric.mod.json "icon" (read by the page, base64), uploaded once
 * per jar as a texture. A jar without one, or a picture that fails to decode, gets the letter tile.
 */
final class ModIcons {
  private static final Map<String, Identifier> LOADED = new HashMap<>();

  private ModIcons() {}

  static boolean draw(GuiGraphicsExtractor g, Mod mod, int x, int y, int size) {
    Identifier id = get(mod);
    if (id == null) return false;
    g.blit(RenderPipelines.GUI_TEXTURED, id, x, y, 0f, 0f, size, size, size, size);
    return true;
  }

  private static Identifier get(Mod mod) {
    if (mod.icon == null || mod.icon.isEmpty() || mod.key == null) return null;
    if (LOADED.containsKey(mod.key)) return LOADED.get(mod.key);
    Identifier id = null;
    try {
      // The InputStream reader: the one the game's own texture loading uses (kept by every port).
      NativeImage image = NativeImage.read(new java.io.ByteArrayInputStream(Base64.getDecoder().decode(mod.icon)));
      id = Identifier.fromNamespaceAndPath("livemods", "mod_icon/" + mod.key.toLowerCase().replaceAll("[^a-z0-9_.-]", "_"));
      String label = "Live Mods icon " + mod.key;
      Minecraft.getInstance().getTextureManager().register(id, new DynamicTexture(() -> label, image));
    } catch (Throwable t) {
      id = null;
    }
    LOADED.put(mod.key, id);
    return id;
  }
}
