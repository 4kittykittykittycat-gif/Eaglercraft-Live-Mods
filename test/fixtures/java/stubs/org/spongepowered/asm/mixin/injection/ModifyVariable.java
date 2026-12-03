package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Target(ElementType.METHOD) @Retention(RetentionPolicy.CLASS)
public @interface ModifyVariable { String[] method() default {}; At at(); boolean argsOnly() default false; int index() default -1; int ordinal() default -1; String[] name() default {}; }
