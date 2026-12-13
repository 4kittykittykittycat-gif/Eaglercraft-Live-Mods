package org.slf4j;

public interface Logger {
  void info(String msg);
  void info(String fmt, Object arg);
  void info(String fmt, Object a, Object b);
  void info(String fmt, Object... args);
  void warn(String msg, Throwable t);
  void debug(String msg);
  boolean isDebugEnabled();
  void info(Marker marker, String fmt, Object arg);
  void debug(Marker marker, String fmt, Object arg);
}
