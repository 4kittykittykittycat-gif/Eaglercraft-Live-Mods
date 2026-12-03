/**
 * What a referenced class belongs to, for the scanner and the build tools.
 *
 *   game     net/minecraft (client and common), com/mojang: the game's own classes
 *   server   net/minecraft/server: integrated-server code (it runs in a worker here)
 *   library  libraries the game ships (Gson, Guava, JOML, fastutil, commons-lang, ...)
 *   jdk      the Java class library (the interpreter's class library answers for it)
 *   other    anything else: another mod's classes (or a library only that mod ships)
 */
// Bridged from the build: libraries the game itself already compiles into the client. Others
// (commons-lang, commons-io, netty...) can pull in code the browser build can't compile (run
// 46996049599: commons-lang RandomUtils needs SecureRandom.getInstanceStrong); the parts mods use
// are emulated by the class library instead (runtime/jutil.ts).
export const LIB_PREFIXES = ["com/google/gson/", "com/google/common/collect/", "com/google/common/base/", "org/joml/", "it/unimi/dsi/fastutil/"];
export type OwnerKind = "game" | "server" | "library" | "jdk" | "other";

export function ownerKind(owner: string): OwnerKind {
  if (owner.startsWith("net/minecraft/server/")) return "server";
  if (owner.startsWith("net/minecraft/") || owner.startsWith("com/mojang/")) return "game";
  if (LIB_PREFIXES.some((p) => owner.startsWith(p))) return "library";
  if (/^(java|javax|jdk|sun)\//.test(owner)) return "jdk";
  return "other";
}

/**
 * Never bridged, whatever a hook list asks for (safety): things outside the game a mod shouldn't
 * reach without the player — opening links or files with no prompt, the clipboard, login tokens.
 * Chat links stay possible: the game asks the player before opening them.
 */
export const BRIDGE_DENY: readonly RegExp[] = [
  /^net\/minecraft\/Util\$OS\.open/,
  /\.(getClipboard|setClipboard)\(/,
  /\.(getAccessToken|getSessionId|getXuid|getClientId)\(/,
  /^net\/minecraft\/client\/User\./,
];

/** A game member mods may never reach (BRIDGE_DENY): "owner.name(desc)" or "owner.name:desc". */
export const denied = (key: string): boolean => BRIDGE_DENY.some((re) => re.test(key));
