package livemods.hello;

import net.fabricmc.api.ClientModInitializer;

public class HelloMod implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    System.out.println("[hello] Live Mods hello mod initialized");
  }
}
