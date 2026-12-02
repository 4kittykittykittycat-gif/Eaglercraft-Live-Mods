package com.llamalad7.mixinextras.injector.wrapmethod;
import java.lang.annotation.*;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface WrapMethod { String[] method(); }
