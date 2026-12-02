package com.example.exprmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import com.llamalad7.mixinextras.injector.ModifyExpressionValue;
@Mixin(Gui.class)
public abstract class ExprMixin {
  @ModifyExpressionValue(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Minecraft;getLaunchedVersion()Ljava/lang/String;"))
  private String exprmod$suffix(String original) { return original + "-live"; }
}
