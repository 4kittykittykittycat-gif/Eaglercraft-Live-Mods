package net.minecraft.world.item;

import java.util.List;
import net.minecraft.network.chat.Component;
import net.minecraft.world.entity.player.Player;

public final class ItemStack {
  public List<Component> getTooltipLines(Item.TooltipContext context, Player player, TooltipFlag flag) { return null; }
  public int getDamageValue() { return 0; }
  public int getMaxDamage() { return 0; }
  public boolean isDamageableItem() { return false; }
}
