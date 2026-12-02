package com.example.cancelmod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class CancelMixin {
  @Unique private int cancelmod$n;
  @Inject(method = "render", at = @At("HEAD"), cancellable = true)
  private void cancelmod$skipOdd(GuiGraphics g, float pt, CallbackInfo ci) { if (cancelmod$n++ % 2 == 1) ci.cancel(); }
}
