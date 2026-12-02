package com.example.redir2mod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Redirect;
@Mixin(Gui.class)
public abstract class Redir2Mixin {
  @Redirect(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/Minecraft;getLaunchedVersion()Ljava/lang/String;"))
  private String redir2mod$other(Minecraft mc) { return "other"; }
}
