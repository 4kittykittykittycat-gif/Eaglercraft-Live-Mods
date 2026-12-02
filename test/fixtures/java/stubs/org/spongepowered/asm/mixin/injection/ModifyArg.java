package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface ModifyArg { String[] method() default {}; At at(); int index() default -1; }
