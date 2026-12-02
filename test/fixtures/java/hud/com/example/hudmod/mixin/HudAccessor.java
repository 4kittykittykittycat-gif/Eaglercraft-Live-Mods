package com.example.hudmod.mixin;
import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.gen.Accessor;
import org.spongepowered.asm.mixin.gen.Invoker;
@Mixin(Minecraft.class)
public interface HudAccessor {
  @Accessor("fps") int hudmod$getFps();
  @Accessor("fps") void hudmod$setFps(int fps);
  @Invoker("tick") void hudmod$callTick();
}
