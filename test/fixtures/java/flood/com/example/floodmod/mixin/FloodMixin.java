package com.example.floodmod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import java.util.ArrayList;
import java.util.List;
@Mixin(Gui.class)
public abstract class FloodMixin {
  @Inject(method = "render", at = @At("HEAD"))
  private void floodmod$eat(GuiGraphics g, float pt, CallbackInfo ci) {
    List<int[]> hog = new ArrayList<>();
    while (true) hog.add(new int[1_000_000]);
  }
}
