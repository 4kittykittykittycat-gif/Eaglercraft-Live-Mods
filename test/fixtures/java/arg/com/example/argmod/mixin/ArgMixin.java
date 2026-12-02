package com.example.argmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;
import org.spongepowered.asm.mixin.injection.ModifyVariable;
@Mixin(Gui.class)
public abstract class ArgMixin {
  @ModifyVariable(method = "renderTitle", at = @At("HEAD"), argsOnly = true)
  private int argmod$shift(int x) { return x + 10; }
  @ModifyArg(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"), index = 3)
  private int argmod$green(int color) { return 0x55FF55; }
}
