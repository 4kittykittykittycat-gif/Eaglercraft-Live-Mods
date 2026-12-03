package org.apache.logging.log4j;

public interface Logger {
  void warn(String msg, Object a, Object b);
  void error(String msg);
}
