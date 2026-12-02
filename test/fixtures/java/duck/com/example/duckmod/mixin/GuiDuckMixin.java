package com.example.duckmod.mixin;
import com.example.duckmod.GuiStats;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class GuiDuckMixin implements GuiStats {
  @Unique private int duckmod$n;
  @Override public int duckmod$frames() { return duckmod$n; }
  @Inject(method = "render", at = @At("HEAD"))
  private void duckmod$count(GuiGraphics g, float pt, CallbackInfo ci) { duckmod$n++; }
  @Inject(method = "render", at = @At("TAIL"))
  private void duckmod$show(GuiGraphics g, float pt, CallbackInfo ci) {
    Object self = this;
    if (self instanceof GuiStats stats) g.drawString(stats.duckmod$label(), 0, 40, 0xFFFF00);
  }
}
