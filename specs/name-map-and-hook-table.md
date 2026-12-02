# Spec: Name map (C1) and hook table (C2)

Status: draft v1. **Which one we build depends on OPEN DECISION 1 (JS / Wasm / both).** Both share one key format and one resolver, so the front-end and verdict engine don't care which back-end is live.

## Shared: member keys

All Java names are JVM internal names (slashes, `$` for inner classes). 26.x is unobfuscated per Fabric's docs, so mod targets are plain Mojang names. Re-check this against a real 26.2 mod jar in the census.

| Thing | Key |
|---|---|
| class | `net/minecraft/client/gui/Gui` |
| method | `render(Lnet/minecraft/client/gui/GuiGraphics;F)V` (name + descriptor) |
| field | `fps:I` (name `:` descriptor) |
| fully qualified | `<class>.<method key>` or `<class>.<field key>` |

The verdict engine's `BaseIndex` is exactly `class → set of member keys`, derived from whichever file below exists.

### Selector resolution (mixin target → member key)

1. Selector has a descriptor: exact key lookup. If missing → `MIXIN_METHOD_MISSING`.
2. Name only, one method with that name: use it.
3. Name only, several overloads: **UNVERIFIED** how Mixin itself resolves this (first match vs all). Until checked against Mixin's docs or source, report `limit` "ambiguous target" and resolve to all overloads.
4. Wildcards (`render*`): expand over the class's members. Log at `info`.
5. `<init>` / `<clinit>`: supported only by hook kinds that say so.

## C1: Name map (JS build, function swapping)

Produced at game build time, next to the JS bundle. One file per base build.

```jsonc
{
  "schema": 1,
  "kind": "namemap",
  "baseBuildId": "cc-26.2-20261202-1a2b3c",   // unique per build; also in the cache key
  "minecraftVersion": "26.2",
  "teavm": { "version": "UNVERIFIED", "backend": "js", "minified": true },
  "classes": {
    "net/minecraft/client/gui/Gui": {
      "js": "<identifier TeaVM gave the class>",
      "methods": {
        "render(Lnet/minecraft/client/gui/GuiGraphics;F)V": {
          "js": "<identifier>",
          "static": false,
          "status": "present",      // present | inlined | removed
          "suspendable": false      // TeaVM rewrote it for coroutines -> do not patch
        }
      },
      "fields": { "fps:I": { "js": "<identifier>", "static": false } }
    }
  }
}
```

Requirements:
- **Protect list.** Methods named in the census must be `present`, not `inlined` or `removed`. Missing ones show up as `MIXIN_METHOD_MISSING` and in `missingSymbols`.
- **Stability.** Identifiers may change between builds. Never reuse a name map across `baseBuildId`s. Re-validate cached patches on every update.
- **How to emit it from TeaVM: UNVERIFIED.** Candidates to spike: TeaVM's debug-info / source-map output, its naming/minifier hooks, or a post-build pass over the output. Record which one works, and whether `minified: false` is needed.
- Size: likely large for all of Minecraft. Ship it lazily (fetched the first time a user jar is enabled) and compressed.

## C2: Hook table (Wasm build, hooks + runtime modules)

Two files: a hand/census-maintained **declaration** (input to the build) and a generated **table** (output, shipped with the build).

### Declaration: `hooks.decl.json` (input)

```jsonc
{
  "schema": 1,
  "hooks": [
    { "owner": "net/minecraft/client/gui/Gui", "method": "render(Lnet/minecraft/client/gui/GuiGraphics;F)V",
      "at": "HEAD", "cancellable": true },
    { "owner": "net/minecraft/client/gui/Gui", "method": "render(Lnet/minecraft/client/gui/GuiGraphics;F)V",
      "at": "RETURN", "modifyReturn": false },
    { "owner": "net/minecraft/client/gui/Gui", "method": "render(Lnet/minecraft/client/gui/GuiGraphics;F)V",
      "at": "INVOKE", "target": "Lnet/minecraft/client/gui/GuiGraphics;drawString(Ljava/lang/String;III)V",
      "ordinal": 0, "mode": "redirect" },
    { "owner": "…", "method": "…", "at": "CONSTANT", "constant": { "int": 16777215 }, "ordinal": 0 }
  ],
  "accessors": [ { "owner": "net/minecraft/client/Minecraft", "field": "fps:I", "get": true, "set": false } ],
  "invokers":  [ { "owner": "net/minecraft/client/Minecraft", "method": "tick()V" } ],
  "extSlots":  [ "net/minecraft/world/entity/Entity" ]   // classes that get a per-instance slot for mod data
}
```

Hooks are chosen by greedy set cover over census rows: repeatedly open the hook that unblocks the most not-yet-working mods. Change them in batches, because each change is a full rebuild.

### Hook positions (implemented in `src/runtime/hooktable.ts`, v0.3)

| `at` | Site in the game | Extra fields | Serves |
|---|---|---|---|
| `HEAD` / `RETURN` / `TAIL` | method entry / each return / last return | `cancellable`, `modifyReturn` | `@Inject`, `@ModifyReturnValue` |
| `INVOKE` | one call inside the method; the site hands JS the receiver, arguments and the enclosing method's arguments, and the game exports an "original" function that performs the real call | `target` ("Lowner;name(desc)ret"), `ordinal`, `targetStatic`, `cancellable` | `@Redirect`, `@WrapOperation`, `@ModifyArg`, `@ModifyArgs`, `@ModifyExpressionValue`, `@WrapWithCondition`, `@ModifyReceiver`, `@Inject` at INVOKE (shift BEFORE/AFTER) |
| `CONSTANT` | one constant load | `constant` ({int/float/double/long/string}), `ordinal` | `@ModifyConstant` |
| `ARG` | one parameter at method entry | `param` (0-based, excluding `this`) | `@ModifyVariable` at HEAD |
| `METHOD` | whole method; the game exports the original body | — | `@WrapMethod`, `@Overwrite` |

`matchHooks()` is the single matcher used by both the scanner (`NO_HOOK`) and the runtime binder. Selectors without a descriptor must resolve to one method; `@At` ordinals and `@Constant` values must match the hook's.

### Generated table: `hooktable.json` (output)

```jsonc
{
  "schema": 1,
  "kind": "hooktable",
  "baseBuildId": "cc-26.2-20261202-1a2b3c",
  "minecraftVersion": "26.2",
  "hooks": [
    { "id": 0, "owner": "…", "method": "…", "at": "HEAD", "cancellable": true,
      "abi": { "args": ["this", "Lnet/minecraft/client/gui/GuiGraphics;", "F"], "ret": "V" },
      "unblocks": 14 }     // census mods this hook serves (for reports)
  ],
  "accessors": [ { "id": 0, "owner": "…", "field": "fps:I", "export": "<name>" } ],
  "invokers":  [ { "id": 0, "owner": "…", "method": "tick()V", "export": "<name>" } ],
  "classes": { "net/minecraft/client/gui/Gui": ["render(…)V", "fps:I"] }  // BaseIndex for the verdict engine
}
```

Hook site rule: an empty hook costs a static flag check only. No allocation, boxing or varargs on the fast path. Whether TeaVM keeps that check cheap in Wasm-GC is **UNVERIFIED** and is the first thing the C2 spike measures.

## Open items

- Owner of the build-time generator (bytecode pass before TeaVM). Not decided.
- Whether one file can serve both C1 and C2 when we ship "both". Probably yes, with `kind` per class. Decide after the decision on the build target.
