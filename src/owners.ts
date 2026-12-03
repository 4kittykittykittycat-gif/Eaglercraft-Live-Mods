/**
 * What a referenced class belongs to, for the scanner and the build tools.
 *
 *   game     net/minecraft (client and common), com/mojang: the game's own classes
 *   server   net/minecraft/server: integrated-server code (it runs in a worker here)
 *   library  libraries the game ships (Gson, Guava, JOML, fastutil, commons-lang, ...)
 *   jdk      the Java class library (the interpreter's class library answers for it)
 *   other    anything else: another mod's classes (or a library only that mod ships)
 */
export const LIB_PREFIXES = [
  "com/google/gson/",
  "com/google/common/",
  "org/joml/",
  "it/unimi/dsi/fastutil/",
  "org/apache/commons/lang3/",
  "org/apache/commons/io/",
  "io/netty/",
];
export type OwnerKind = "game" | "server" | "library" | "jdk" | "other";

export function ownerKind(owner: string): OwnerKind {
  if (owner.startsWith("net/minecraft/server/")) return "server";
  if (owner.startsWith("net/minecraft/") || owner.startsWith("com/mojang/")) return "game";
  if (LIB_PREFIXES.some((p) => owner.startsWith(p))) return "library";
  if (/^(java|javax|jdk|sun)\//.test(owner)) return "jdk";
  return "other";
}
