package com.example.apilib;

import java.util.ArrayList;
import java.util.List;

public class Api {
  public static int calls;
  private static final List<String> NAMES = new ArrayList<>();

  public static String greet(String name) {
    calls++;
    NAMES.add(name);
    return "hi " + name + " (" + calls + ")";
  }

  public static List<String> names() { return NAMES; }

  public interface Listener { String on(String what); }

  public static String fire(Listener l) { return "fired: " + l.on("event"); }
}
