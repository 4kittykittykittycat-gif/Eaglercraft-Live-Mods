package org.apache.commons.lang3.tuple;

public abstract class Pair<L, R> {
  public static <L, R> Pair<L, R> of(L l, R r) { return null; }
  public abstract L getLeft();
  public abstract R getRight();
}
