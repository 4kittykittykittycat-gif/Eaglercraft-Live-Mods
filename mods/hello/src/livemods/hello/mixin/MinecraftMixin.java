package livemods.hello.mixin;

import net.minecraft.client.Minecraft;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Minecraft.class)
public class MinecraftMixin {
  @Unique
  private int livemods$ticks;

  @Inject(method = "tick", at = @At("HEAD"))
  private void livemods$onTick(CallbackInfo ci) {
    livemods$ticks++;
    if (livemods$ticks % 20 == 0) System.out.println("[hello] client ticks: " + livemods$ticks);
  }
}
