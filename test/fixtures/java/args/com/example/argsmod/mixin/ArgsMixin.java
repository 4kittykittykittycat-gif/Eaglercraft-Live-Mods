package com.example.argsmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArgs;
import org.spongepowered.asm.mixin.injection.invoke.arg.Args;
@Mixin(Gui.class)
public abstract class ArgsMixin {
  @ModifyArgs(method = "renderTitle", at = @At(value = "INVOKE", target = "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V"))
  private void argsmod$edit(Args args) {
    String text = args.get(0);
    int y = args.<Integer>get(2);
    args.set(0, "args:" + text + "/" + args.size());
    args.set(2, y + 5);
  }
}
