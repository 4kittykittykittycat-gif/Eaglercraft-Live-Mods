package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
// RUNTIME on purpose: the parser must find injectors in BOTH visible and invisible tables.
@Target(ElementType.METHOD) @Retention(RetentionPolicy.RUNTIME)
public @interface Inject { String[] method() default {}; At[] at(); boolean cancellable() default false; int require() default -1; }
