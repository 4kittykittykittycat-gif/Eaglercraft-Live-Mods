package com.example.badwrapmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import com.llamalad7.mixinextras.injector.wrapoperation.Operation;
import com.llamalad7.mixinextras.injector.wrapoperation.WrapOperation;
@Mixin(Gui.class)
public abstract class BadWrapMixin {
  @WrapOperation(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"))
  private void badwrapmod$explode(GuiGraphics g, String text, int x, int y, int color, Operation<Void> original) {
    throw new IllegalStateException("wrapper crashed");
  }
}
