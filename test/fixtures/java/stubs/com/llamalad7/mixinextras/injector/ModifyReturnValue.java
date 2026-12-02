package com.llamalad7.mixinextras.injector;
import java.lang.annotation.*;
import org.spongepowered.asm.mixin.injection.At;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface ModifyReturnValue { String[] method() default {}; At[] at(); }
