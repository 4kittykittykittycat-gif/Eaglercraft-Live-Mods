package com.example.constmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Constant;
import org.spongepowered.asm.mixin.injection.ModifyConstant;
@Mixin(Gui.class)
public abstract class ConstMixin {
  @ModifyConstant(method = "renderTitle", constant = @Constant(intValue = 0xAAAAAA))
  private int constmod$orange(int original) { return 0xFFAA00; }
}
