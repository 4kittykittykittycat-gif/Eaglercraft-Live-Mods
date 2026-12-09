package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Retention(RetentionPolicy.CLASS)
public @interface Constant { int intValue() default 0; float floatValue() default 0; long longValue() default 0; double doubleValue() default 0; String stringValue() default ""; Class<?> classValue() default Object.class; boolean nullValue() default false; }
