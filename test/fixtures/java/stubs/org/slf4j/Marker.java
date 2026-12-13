package org.slf4j;

public interface Marker extends java.io.Serializable {
  String getName();
  void add(Marker reference);
  boolean contains(String name);
}
