package org.spongepowered.asm.mixin.injection;
import java.lang.annotation.*;
@Retention(RetentionPolicy.CLASS)
public @interface At { String value(); String target() default ""; int ordinal() default -1; Shift shift() default Shift.NONE; int by() default 0;
  enum Shift { NONE, BEFORE, AFTER, BY } }
