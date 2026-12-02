import java.lang.reflect.Method;
import java.util.Arrays;
import java.util.Comparator;

/** Prints name=result for every static String tNN() in conf.Conformance (reference output from the real JVM). */
public class ConfMain {
  public static void main(String[] args) throws Exception {
    Class<?> c = Class.forName("conf.Conformance");
    Method[] ms = c.getDeclaredMethods();
    Arrays.sort(ms, Comparator.comparing(Method::getName));
    for (Method m : ms) {
      if (!m.getName().matches("t\\d+") || m.getParameterCount() != 0) continue;
      m.setAccessible(true);
      Object r;
      try { r = m.invoke(null); } catch (java.lang.reflect.InvocationTargetException e) { r = "!" + e.getCause().getClass().getName(); }
      System.out.println(m.getName() + "=" + String.valueOf(r).replace("\\", "\\\\").replace("\n", "\\n"));
    }
  }
}
