# Native code, Vulkan, direct OpenGL and runtime classes in the browser

Data: `tools/real/native-census.ts` over the 200 test mods (branch `native-census-results`, census.txt):
every place a mod reaches JNA/JNR/FFM, `System.load`, `org.lwjgl.vulkan`, `org.lwjgl.opengl`,
`Unsafe` or `defineClass`, and whether that place is inside a `try` that catches the failure.

## What the census shows

27 mods were refused outright (run 47650379610). Almost none of them *need* native code:

- **Optional natives with a Java fallback** (the mod catches `UnsatisfiedLinkError`): krypton (Velocity
  zlib/cipher natives, Java fallback), dynamic-fps (battery status), e4mc, xaeroplus, craftpresence,
  libjf, crash-assistant, simple-voice-chat (Opus/RNNoise: voice off without them).
- **OS-specific JNA** behind `Platform.isWindows()` / macOS checks: better-stats, tcdcommons,
  cubes-without-borders, imblocker, owo-lib, sodium (module scanner).
- **Vulkan paths** that only run when Minecraft uses its Vulkan backend (never in the browser):
  sodium-extra (one macOS mixin), fancymenu, resourcify, sodium's VK draw batch.
- **False positives**: lithium's `native` methods are mixin placeholders that never run.
- **Runtime class definition** (`Lookup.defineClass` / `defineHiddenClass` on ASM-built bytes):
  cardinal-components-api (and comforts, which bundles it), lambdynamiclights, creativecore's event
  bus, konkrete, sodium's vertex serializers.
- **Really native**: axiom (4,166 native methods), c2me (native + multithreaded chunk engine),
  distant-horizons (native + OpenGL 4 LOD renderer), controlify (SDL through FFM).

## The layers

1. **JVM-faithful failure (done, run on modlab-v0.1 from 18:07Z 2026-12-06).** Native code never loads.
   The mod sees what a JVM without the library shows: `System.load` and native methods throw
   `UnsatisfiedLinkError`, `java.lang.foreign` throws `NoClassDefFoundError`, JNA's `Platform.isX()`
   is false. The mod's own fallback runs; an uncaught failure switches that part off with no strike.
   Exec, exit, process, network and reflection stay SECURITY blocks.
2. **Runtime class definition.** ASM (BSD, pure Java) as a built-in library jar the interpreter runs;
   `Lookup.defineClass` / `defineHiddenClass(WithClassData)` scan the new bytes with the same rules as a
   jar's classes and add them to the defining mod's interpreter. Needs a narrow `MethodHandles.Lookup`
   limited to the mod's own classes (reflection into game/JDK stays blocked).
3. **LWJGL OpenGL on WebGL2.** Eaglercraft already replaces LWJGL's GLFW, OpenAL (WebAudio), STB,
   FreeType and `MemoryUtil` (a fake native heap). The same for `org.lwjgl.opengl.GL11..GL46C`: the
   calls with a WebGL2 equivalent go to the game's context (and invalidate its WebGL2Device state cache);
   GL 4-only calls throw, which switches that part off.
4. **Native memory on the fake heap.** `Unsafe` raw-address get/put/copy and FFM `MemorySegment`/`Arena`
   backed by `EaglerFakeHeap` (bounded buffers, not real memory). Object-field `Unsafe` stays blocked.
5. **Browser replacements for libraries worth it**: Opus as Wasm (voice chat, with Eaglercraft's WebRTC
   voice as transport), SDL gamepad API on the browser Gamepad API (controlify).

Not reachable in a browser: axiom's and c2me's native cores, Iris shader packs that need GLSL 4 features
WebGL2 lacks (some packs could run with translation), multithreaded engines.
