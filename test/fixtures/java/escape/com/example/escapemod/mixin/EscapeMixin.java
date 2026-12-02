package com.example.escapemod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class EscapeMixin {
  @Inject(method = "render", at = @At("HEAD"))
  private void escapemod$peek(GuiGraphics g, float pt, CallbackInfo ci) {
    try { Class.forName("net.minecraft.client.User").getDeclaredFields(); } catch (Exception e) { /* even if caught, the engine stops it */ }
  }
}
