package com.example.invokemod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
@Mixin(Gui.class)
public abstract class InvokeMixin {
  @Inject(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"), cancellable = true)
  private void invokemod$before(GuiGraphics g, int x, CallbackInfo ci) { if (x == 7) ci.cancel(); }
  @Inject(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V", shift = At.Shift.AFTER))
  private void invokemod$after(GuiGraphics g, int x, CallbackInfo ci) { g.drawString("after", x, 12, 0xFFFFFF); }
}
