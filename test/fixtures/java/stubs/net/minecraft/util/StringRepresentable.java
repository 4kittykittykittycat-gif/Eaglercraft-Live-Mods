package net.minecraft.util;

import java.util.function.Supplier;

/** Test stand-in with the game interface's shape (names and descriptors only). */
public interface StringRepresentable {
  String getSerializedName();

  static <E extends Enum<E> & StringRepresentable> EnumCodec<E> fromEnum(Supplier<E[]> values) {
    return null;
  }

  class EnumCodec<E> {
    public E byName(String name) {
      return null;
    }
  }
}
