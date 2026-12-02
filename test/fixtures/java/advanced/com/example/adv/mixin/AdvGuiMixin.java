package com.example.adv.mixin;
import com.example.adv.Marker;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Overwrite;
import org.spongepowered.asm.mixin.Shadow;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Constant;
import org.spongepowered.asm.mixin.injection.ModifyConstant;
import org.spongepowered.asm.mixin.injection.Redirect;
@Mixin(targets = "net.minecraft.client.gui.Gui")
public abstract class AdvGuiMixin implements Marker {
  @Shadow public abstract void render(GuiGraphics g, float t);
  @Redirect(method = "render", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V", ordinal = 0))
  private void adv$redirectDraw(GuiGraphics g, String s, int x, int y, int c) { g.drawString(s.toUpperCase(), x, y, c); }
  @ModifyConstant(method = "render", constant = @Constant(intValue = 0xFFFFFF))
  private int adv$color(int c) { return 0xFF0000; }
  /** @author adv @reason test */
  @Overwrite public int getSomething() { return 42; }
}
