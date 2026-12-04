package com.llamalad7.mixinextras.sugar;
import java.lang.annotation.*;
@Target(ElementType.PARAMETER) @Retention(RetentionPolicy.CLASS)
public @interface Local { int ordinal() default -1; int index() default -1; String[] name() default {}; boolean argsOnly() default false; Class<?> type() default void.class; }
