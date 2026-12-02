package com.example.loopmod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class LoopMixin {
  @Unique private static long loopmod$spins;
  @Inject(method = "render", at = @At("HEAD"))
  private void loopmod$hang(GuiGraphics g, float pt, CallbackInfo ci) {
    while (true) { try { loopmod$spins++; } catch (Throwable t) { /* a mod cannot swallow the watchdog */ } }
  }
}
