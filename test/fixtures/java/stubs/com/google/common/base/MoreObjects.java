package com.google.common.base;
public final class MoreObjects { public static <T> T firstNonNull(T first, T second) { return first != null ? first : second; } }
