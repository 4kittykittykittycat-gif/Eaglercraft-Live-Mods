package com.example.commons;

import net.fabricmc.api.ClientModInitializer;
import org.apache.commons.io.FilenameUtils;
import org.apache.commons.lang3.ArrayUtils;
import org.apache.commons.lang3.StringUtils;
import org.apache.commons.lang3.mutable.MutableObject;
import org.apache.commons.lang3.tuple.Pair;

public class CommonsMod implements ClientModInitializer {
  @Override
  public void onInitializeClient() {
    MutableObject<String> m = new MutableObject<>();
    m.setValue("set");
    Pair<String, Integer> p = Pair.of("k", 3);
    System.out.println("[commons] " + StringUtils.leftPad("7", 3, '0') + "|" + StringUtils.rightPad("ab", 4) + "|" + StringUtils.repeat("xy", 2)
        + "|" + StringUtils.containsIgnoreCase("Hello", "LL") + "|" + StringUtils.containsNone("abc", "xyz") + "|" + StringUtils.startsWithIgnoreCase("Minecraft", "mine")
        + "|" + StringUtils.wrap("q", '\'') + "|" + StringUtils.isBlank("  ") + "|" + StringUtils.capitalize("steve") + "|" + StringUtils.substringAfterLast("a.b.c", ".")
        + "|" + ArrayUtils.toObject(new int[] {1, 2}).length + "|" + ArrayUtils.toPrimitive(new Double[] {1.5, 2.5})[1] + "|" + p.getLeft() + p.getRight() + "|" + m.getValue()
        + "|" + FilenameUtils.getExtension("dir/file.tar.gz") + "|" + FilenameUtils.removeExtension("dir/file.json"));
  }
}
