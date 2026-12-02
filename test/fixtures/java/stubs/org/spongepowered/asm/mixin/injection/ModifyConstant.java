package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface ModifyConstant { String[] method() default {}; Constant[] constant() default {}; }
