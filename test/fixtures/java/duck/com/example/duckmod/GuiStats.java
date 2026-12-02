package com.example.duckmod;
/** "Duck" interface: the mixin makes the game's Gui implement it. */
public interface GuiStats { int duckmod$frames(); default String duckmod$label() { return "duck " + duckmod$frames(); } }
