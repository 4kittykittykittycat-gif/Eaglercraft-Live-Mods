# Blocker plan (from run 48286127798, 2026-12-09)

Score: **36 / 200** fully working (goal 180). 140 of 200 reach a world; 104 of those have parts off or
strikes. This file groups every blocker the shards logged by **what fixes it**, so each fix round is
planned once: no-build fixes go in cached runs (about 2.5 h each), build fixes are batched into one build.

Counts are mods (a mod can have several kinds). Source: `python3 -I tools/real/target80.py --all`.

## In the build now running (48331714590)

| Fix | Blockers it targets |
|---|---|
| B6 for real: methods mods target stay out of TeaVM's inliner (the patch is now compiled into the kit's teavm-core jar, and the run fails if it isn't) | 78 parts "no redirect slot (inlined)", ~939 post-link hook requests on inlined methods |
| W.ON holds 262,144 flags | every game method can have a redirect slot |
| All of 2026-12-08's live weaving (constructors, FIELD/ARG/CONSTANT/METHOD sites, super calls, lambdas, inherited members, every mod's post-link hooks) | the constructor / field / constant / super / lambda refusals |

## No build needed (next cached runs, in this order)

1. **"No matching site in the game method"**: 60 parts. The live matcher finds no site, for example on
   `Minecraft.<init>`, `PauseScreen.createPauseMenu`, `Minecraft.close` and `AbstractContainerMenu.doClick`.
   The reason now carries the injection point and what the method contains, so the next run says why.
   Likely suspects: `@Slice`, `shift`, owner spelling, `INVOKE` on a constructor call.
2. **Methods that can pause the game**: 54 parts. A woven copy can't run from the page while TeaVM may
   suspend. Route: run those sites as page-side calls before and after the game's own method (HEAD,
   TAIL and RETURN only need the call's edges), like the split path the compiled hooks use for `renderFrame`.
3. **Live positions not woven yet**: STORE 17, NEW 12, VAR 7, LOAD 2, CTOR_HEAD 1 (39 parts). Same pattern
   as FIELD and CONSTANT: `@ModifyVariable` by local (STORE/LOAD/VAR), and `@WrapOperation` /
   `@ModifyExpressionValue` on `new`.
4. **Mod errors**: 51 mods. 13 disabled after 3 strikes, ~16 entrypoints throwing, and 3 BiomesOPlenty NPEs.
   These are individual bugs: go through the strike traces mod by mod, biggest libraries first, since
   other mods depend on them.
5. **Missing game members ("member")**: 35 mods. Export-all is on, so what's left is mostly inherited or
   overloaded members, plus some mods calling into libraries (e.g. Apache commons-lang3) that the game
   ships and we don't bridge. Check each against the export report.
6. **Java library gaps ("jdk")**: 10 mods. One method or field each; add them to the class library.
7. **Mod-class subclassing a game class ("peer")**: 7 mods. Peer support for those superclasses.
8. **Dependencies**: 10 mods need a library the test set lacks (libjf-base, wunderlib, bclib,
   balm-fabric, player_animation_library...): add those jars to the mod list.
9. **Never reached a world**: 14 mods in shards that crashed or stalled (an `illegal cast` page error and a
   game crash after the settings screens). Find the mod in each shard that causes it.

## Needs a build (batch into the next one, only after the cached rounds)

- Whatever B6 leaves inlined (the new run's report counts it).
- "Defines classes at runtime": 6 mods (`java/lang/invoke`, `ClassLoader.defineClass`). These need
  generated-class support in the interpreter. No build is needed unless it turns out to require compiled
  hooks.
- Adding items and blocks to a running game (3 mods): registry work. That's day D of TASKS-90.md.

## Not fixable here

- **absent**: 5 mods whose required injections target methods 26.2 doesn't have (the mods are for
  another version).
