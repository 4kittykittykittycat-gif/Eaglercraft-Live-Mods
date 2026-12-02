package com.example.throwmod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class ThrowMixin {
  @Inject(method = "render", at = @At("TAIL"))
  private void throwmod$boom(GuiGraphics g, float pt, CallbackInfo ci) { throw new IllegalStateException("boom at " + pt); }
}
