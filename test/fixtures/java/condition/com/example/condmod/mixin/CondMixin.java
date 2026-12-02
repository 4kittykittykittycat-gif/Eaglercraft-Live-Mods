package com.example.condmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import com.llamalad7.mixinextras.injector.v2.WrapWithCondition;
@Mixin(Gui.class)
public abstract class CondMixin {
  @WrapWithCondition(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"))
  private boolean condmod$onlyLeft(GuiGraphics g, String text, int x, int y, int color) { return x < 100; }
}
