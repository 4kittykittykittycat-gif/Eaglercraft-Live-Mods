# Live runtime (C2: Wasm base + hooks), v0

How a dropped-in `.jar` runs in a game that was compiled ahead of time, with no rebuild.

```
player drops jar ─► scanBytes()  (verdict in ms, nothing from the jar runs)
                      │ WORKS / WORKS_WITH_LIMITS
                      ▼
                 ModRuntime.addJar()
                   ├─ load classes into a per-mod Interp (bytecode interpreter)
                   ├─ bind @Inject / @ModifyReturnValue to compiled hook ids (matchHooks)
                   ├─ run Fabric entrypoints (main, then client)
                   └─ onHooksChanged → game flips Hooks.ON[id]
game frame ─► hook site:  if (Hooks.ON[id]) fire(id, handle, args...)   ← costs ~0 when off
                      ▼
                 ModRuntime.fire() → handlers in priority order → cancel / new return value
                      │ mod code calls the game
                      ▼
                 Bridge (exported game functions, integer handles) ─► game
```

## Pieces

| File | What it does |
|---|---|
| `src/runtime/interp.ts` | JVM bytecode interpreter (v0 back-end). Budgets per call: instructions (250k), call depth (200), allocation (32 MiB), array length. Engine errors (`HostError`) can't be caught by mod code. |
| `src/runtime/classlib.ts` | The only Java library mod code can use: strings, boxing, Math, StringBuilder, ArrayList/HashMap, exceptions, enums, lambdas, `System.out`. Reflection, threads, processes, files, sockets and `System.exit` are blocked (`SECURITY`). |
| `src/runtime/runtime.ts` | `ModRuntime`: load, bind, fire, strikes (3 → disabled), per-frame time budget, safe mode, live enable/disable, entrypoints. |
| `src/runtime/hooktable.ts` | Hook table format + `matchHooks()`, shared with the scanner's `NO_HOOK` rule so "scans clean" ⇒ "binds". |
| `src/runtime/handles.ts` | Handle-based bridge and hook glue. The game only ever passes integer handles to JS. |
| `spikes/wasm-hooks/` | Toy game (Java → TeaVM Wasm-GC) with hook sites, the same game in JS, and the shared end-to-end scenario. |

## Verified

- **Interpreter correctness:** 43 conformance methods (int/long overflow, float formatting, NaN rules, casts, string switch, exceptions + finally, inheritance and default methods, enums, lambdas and method refs, boxing caches, static init order, collections, records) produce output identical to OpenJDK 21. See `test/conformance.test.ts`.
- **End to end on TeaVM 0.17.0 Wasm-GC** (GitHub Actions, Node 22): 23/23 scenario checks pass with real javac-compiled mod jars:
  - `@Inject` HEAD (cancellable) and TAIL, `@ModifyReturnValue`, `@Accessor` get, `@Invoker`, mixin-added fields, mixin statics, Fabric client entrypoint.
  - A mixin that makes the game's `Gui` implement a mod interface ("duck interface"), used via `instanceof` and a default method.
  - A mod calling back into the game, which fires another mod's hook (re-entrancy).
  - Turning a mod off mid-game restores vanilla behaviour immediately.
  - Hostile handlers are each disabled after 3 strikes while the game keeps rendering: endless loop (`BUDGET`), uncaught exception (`UNCAUGHT`), memory flood (`ALLOC`), reflection (`SECURITY`).
  - Jars the live engine can't run are rejected before any of their code runs.
- **Hook cost, Wasm-GC (TeaVM 0.17.0, Node 22, GitHub runner):**

  | | ns per call |
  |---|---|
  | no hook site | 0.36–0.90 |
  | hook site, off | 0.84–0.96 |
  | hook site, on, nothing bound (Wasm → JS → Wasm) | ~460–480 |

  Ranges are across two CI runs (micro-benchmarks on shared runners are noisy). An unused hook costs well under 1 ns. An *active* hook pays ~0.5 µs to cross into JS before any mod code runs, so at the 1 ms/frame budget that's roughly 2,000 active hook calls per frame. Hooks on per-entity or per-block paths need a cheaper path (see "Next").
- **Interpreter speed:** roughly 9M bytecode instructions/s on Node 22. That's fine for light handlers (goodmod: ~9 µs per call) but too slow for heavy per-frame logic. The worst case for an endless loop is ~27 ms per strike.

## Not done / known limits

- Hook sites are hand-written in the spike. The real build needs a bytecode pass that inserts them from `hooks.decl.json` before TeaVM runs.
- Only `@Inject` (HEAD/RETURN/TAIL) and `@ModifyReturnValue` bind live. Redirect, ModifyArg/Constant/Variable, Overwrite and Wrap* need call-site hooks (the census measures how many).
- Assets and data packs inside jars don't load yet (the `RESOURCES` rule says so in the verdict).
- No Fabric API layer yet: entrypoints that register events fail with `UNSUPPORTED` (and are struck).
- Mod classes can't extend game classes (e.g. custom `Screen`s). Pattern-matching switches aren't supported (`SwitchBootstraps`). Records are.
- HashMap iteration order is insertion order, not Java's. `==` on two equal but separately built strings is true here, false in Java.
- Mixin-added fields on game objects live in a side table, freed only when the game calls `forget(handle)`.
- Time spent in a nested hook counts for both the outer and inner mod's frame budget.
- The interpreter runs on the main thread by design (handlers must change values mid-frame). The sandbox / origin split is still to do and is required before any user jar ships.

## Census of 200 real mods (Modrinth, top client-side Fabric 26.2, run 2026-12-02)

Full tables are on the `census-results` branch. Assumes Fabric API and every census mod are available.

| Engine level | Live-capable mods | % of downloads | Hooks to cover all of them |
|---|---|---|---|
| v0.2 (this engine) | 26 | 12.1% | 27 |
| + mixin config plugins | 30 | 15.1% | 39 |
| + every mixin kind via call-site hooks | 104 | 46.7% | 1,932 (800 hooks → 91 mods, 40.2%) |

Still blocked at the last level: mods depending on mods outside the census (43; the only blocker for 21), mods subclassing game classes via `extendable` access wideners (34; only blocker for 22), `Unsafe` (21), process exec (18), native code (~25 across rules), runtime class definition (8), Vulkan (5).

The first census also found scanner bugs, now fixed: 4 top mods were wrongly rejected over raw newlines in `fabric.mod.json`, and resource-only jars scored WORKS (now `RESOURCES`, limit).

## Next

1. Call-site hooks + the remaining mixin kinds (the census's biggest lever: 26 → 104 mods). Start with `@WrapOperation` (84 mods), `@ModifyVariable` (70), `@ModifyArg` (60), `@Redirect` (49).
2. Bytecode pass: `hooks.decl.json` → hook sites, before TeaVM. Feed it the census `hooks.candidate.json`.
3. Cheaper active hooks: per-hook typed glue (no handle-ref lookups), batch per-frame hooks, or fire only when a bound mod's handler set changed.
4. Translator v1 (bytecode → JS functions, cached by jar hash) for heavy mods. The interpreter stays as the reference.
5. Fabric API layer (events, keybinds, HUD callbacks) as catalog build #1.
6. Sandbox: game in a cross-origin iframe, accounts in the launcher origin, CSP. Evil-mod tests already exist and must keep passing.
