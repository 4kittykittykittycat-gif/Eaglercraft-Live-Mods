package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Retention(RetentionPolicy.CLASS)
public @interface Constant { int intValue() default 0; float floatValue() default 0; }
