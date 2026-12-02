package livemods.helloassets.mixin;

import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.screens.TitleScreen;
import net.minecraft.locale.Language;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** Logs the game's translation of our key whenever it changes (the key itself until our lang file loads). */
@Mixin(TitleScreen.class)
public class TitleScreenLangMixin {
  @Unique
  private static String livemods$last;

  @Inject(method = "extractRenderState", at = @At("TAIL"))
  private void livemods$lang(GuiGraphicsExtractor graphics, int mouseX, int mouseY, float partialTick, CallbackInfo ci) {
    String v = Language.getInstance().getOrDefault("livemods.hello_assets.greeting");
    if (!v.equals(livemods$last)) {
      livemods$last = v;
      System.out.println("[hello-assets] lang: " + v);
    }
  }
}
