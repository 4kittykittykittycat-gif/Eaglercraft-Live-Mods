package com.example.apiuser;

import com.example.apilib.Api;
import net.fabricmc.api.ClientModInitializer;

public class ApiUser implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    System.out.println("[apiuser] " + Api.greet("user") + " " + Api.greet("again") + " names=" + Api.names() + " calls=" + Api.calls);
    System.out.println("[apiuser] " + Api.fire(what -> "got " + what));
  }
}
