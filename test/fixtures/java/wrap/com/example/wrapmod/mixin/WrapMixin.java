package com.example.wrapmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import com.llamalad7.mixinextras.injector.wrapoperation.Operation;
import com.llamalad7.mixinextras.injector.wrapoperation.WrapOperation;
@Mixin(Gui.class)
public abstract class WrapMixin {
  @WrapOperation(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"))
  private void wrapmod$shadow(GuiGraphics g, String text, int x, int y, int color, Operation<Void> original) {
    original.call(g, text, x + 1, y + 1, 0x000000);
    original.call(g, text + "!", x, y, color);
  }
}
