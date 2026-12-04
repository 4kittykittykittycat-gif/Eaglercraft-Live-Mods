package com.llamalad7.mixinextras.expression;
import java.lang.annotation.*;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS) @Repeatable(Definitions.class)
public @interface Definition { String id(); String[] method() default {}; String[] field() default {}; Class<?>[] type() default {}; com.llamalad7.mixinextras.sugar.Local[] local() default {}; }
