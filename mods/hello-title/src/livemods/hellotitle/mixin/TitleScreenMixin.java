package livemods.hellotitle.mixin;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.client.gui.screens.TitleScreen;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/** 26.2 renamed GuiGraphics to GuiGraphicsExtractor (drawString -> text) and render to extractRenderState. */
@Mixin(TitleScreen.class)
public class TitleScreenMixin {
  @Unique
  private boolean livemods$said;

  @Inject(method = "extractRenderState", at = @At("TAIL"))
  private void livemods$render(GuiGraphicsExtractor graphics, int mouseX, int mouseY, float partialTick, CallbackInfo ci) {
    graphics.text(Minecraft.getInstance().font, "Live Mods: mod loaded without a rebuild", 4, 4, 0xFFFFFF55);
    if (!livemods$said) {
      livemods$said = true;
      System.out.println("[hello-title] drew on the title screen");
    }
  }
}
