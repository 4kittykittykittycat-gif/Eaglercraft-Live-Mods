package com.example.good.mixin;
import com.llamalad7.mixinextras.injector.ModifyReturnValue;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
@Mixin(value = Minecraft.class, priority = 900)
public abstract class MinecraftMixin {
  @ModifyReturnValue(method = "getFps", at = @At("RETURN"))
  private int goodmod$capFps(int original) { return Math.min(original, 999); }
}
