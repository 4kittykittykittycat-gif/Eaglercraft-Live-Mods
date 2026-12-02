package com.example.hudmod;
public enum Mode { FAST("fast", 0x00FF00), SLOW("slow", 0xFF0000), OFF("off", 0x888888);
  public final String label; public final int color;
  Mode(String label, int color) { this.label = label; this.color = color; } }
