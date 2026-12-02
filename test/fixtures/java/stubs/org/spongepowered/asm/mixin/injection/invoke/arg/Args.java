package org.spongepowered.asm.mixin.injection.invoke.arg;
public abstract class Args { public abstract <T> T get(int index); public abstract <T> void set(int index, T value); public abstract int size(); }
