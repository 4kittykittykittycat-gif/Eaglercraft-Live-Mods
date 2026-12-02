package com.example.good.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class GuiMixin {
  @Unique private int goodmod$frames;
  @Inject(method = "render", at = @At("HEAD"), cancellable = true)
  private void goodmod$onRenderHead(GuiGraphics g, float t, CallbackInfo ci) { goodmod$frames++; }
  @Inject(method = "render(Lnet/minecraft/client/gui/GuiGraphics;F)V", at = @At("TAIL"))
  private void goodmod$onRenderTail(GuiGraphics g, float t, CallbackInfo ci) { g.drawString("frames " + goodmod$frames, 2, 2, 0xFFFFFF); }
}
