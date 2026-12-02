package com.example.tooltip;

import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.fabric.api.client.item.v1.ItemTooltipCallback;
import net.minecraft.network.chat.Component;

public class TooltipMod implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    ItemTooltipCallback.EVENT.register((stack, context, flag, lines) -> {
      if (!stack.isDamageableItem()) return;
      int left = stack.getMaxDamage() - stack.getDamageValue();
      lines.add(Component.literal("Durability: " + left + " / " + stack.getMaxDamage()));
      if (flag.isAdvanced()) lines.add(1, Component.literal("(advanced)"));
    });
  }
}
