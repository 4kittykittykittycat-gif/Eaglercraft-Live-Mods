package com.example.overmod.mixin;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.Overwrite;
@Mixin(Minecraft.class)
public abstract class OverMixin {
  /** @author overmod @reason test */
  @Overwrite
  public String getLaunchedVersion() { return "26.2-ow"; }
}
