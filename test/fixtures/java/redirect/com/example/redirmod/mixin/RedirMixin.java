package com.example.redirmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;
@Mixin(Gui.class)
public abstract class RedirMixin {
  @Redirect(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Minecraft;getLaunchedVersion()Ljava/lang/String;"))
  private String redirmod$version(Minecraft mc, GuiGraphics g, int x) { return "R" + x; }
}
