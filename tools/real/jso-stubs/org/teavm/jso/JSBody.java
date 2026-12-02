package org.teavm.jso;

import java.lang.annotation.*;

/** Compile-time stand-in (same name and retention as TeaVM's). Not put on the TeaVM classpath. */
@Retention(RetentionPolicy.RUNTIME)
@Target(ElementType.METHOD)
public @interface JSBody {
  String[] params() default {}; String script();
}
