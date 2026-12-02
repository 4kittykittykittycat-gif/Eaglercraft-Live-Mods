package com.example.good;
import net.fabricmc.api.ClientModInitializer;
public class GoodMod implements ClientModInitializer {
  @Override public void onInitializeClient() {
    String s = "hello " + System.nanoTime();   // invokedynamic: StringConcatFactory
    Runnable r = () -> System.out.println(s);  // invokedynamic: LambdaMetafactory
    r.run();
  }
}
