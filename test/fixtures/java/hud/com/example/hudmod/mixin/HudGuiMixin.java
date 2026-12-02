package com.example.hudmod.mixin;
import net.minecraft.client.gui.Gui;
import net.minecraft.client.gui.GuiGraphics;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.Unique;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;
import com.example.hudmod.Mode;
import java.util.function.Function;
import net.minecraft.client.Minecraft;
@Mixin(Gui.class)
public abstract class HudGuiMixin {
  @Unique private static int hudmod$calls;
  @Inject(method = "render", at = @At("TAIL"))
  private void hudmod$draw(GuiGraphics g, float pt, CallbackInfo ci) {
    hudmod$calls++;
    Minecraft mc = Minecraft.getInstance();
    HudAccessor acc = (HudAccessor) mc;
    int raw = acc.hudmod$getFps();
    if (hudmod$calls % 10 == 0) acc.hudmod$callTick();
    Mode mode = Mode.values()[hudmod$calls % Mode.values().length];
    Function<Integer, String> fmt = n -> mode.label + ":" + n;
    g.drawString(fmt.apply(raw) + " shown=" + mc.getFps() + " #" + hudmod$calls, 4, 20, mode.color);
  }
}
