package com.example.methodmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import com.llamalad7.mixinextras.injector.wrapmethod.WrapMethod;
import com.llamalad7.mixinextras.injector.wrapoperation.Operation;
@Mixin(Minecraft.class)
public abstract class MethodMixin {
  @WrapMethod(method = "getLaunchedVersion")
  private String methodmod$brackets(Operation<String> original) { return "[" + original.call() + "]"; }
}
