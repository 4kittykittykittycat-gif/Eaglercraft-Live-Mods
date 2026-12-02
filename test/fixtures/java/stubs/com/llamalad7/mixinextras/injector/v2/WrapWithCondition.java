package com.llamalad7.mixinextras.injector.v2;
import java.lang.annotation.*;
import org.spongepowered.asm.mixin.injection.At;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface WrapWithCondition { String[] method(); At[] at(); }
