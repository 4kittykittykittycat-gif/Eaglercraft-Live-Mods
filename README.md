# Eaglercraft-Live-Mods

Live Fabric mods for a browser Minecraft 26.2 client: drop in a `.jar`, no rebuild.

## Mod engine front-end (draft v0.1)

Reads a Fabric mod `.jar` in the browser and returns a verdict (WORKS / WORKS_WITH_LIMITS / NEEDS_CATALOG_BUILD / NOT_SUPPORTED) with reasons, **without running anything from the jar**. This is the shared front-end for both C1 (JS function swapping) and C2 (Wasm hooks), so it doesn't depend on the build target. Decided 2026-12-02: **Wasm (C2)**.

TypeScript, zero runtime dependencies. Uses only web-platform APIs (`DecompressionStream`, `crypto.subtle` with a pure-JS fallback, `TextDecoder`), so the same code runs in browsers and Node 22+.

## Layout

```
specs/                     verdict report, name map + hook table, cache key, scan rules
src/zip.ts                 defensive zip reader (size/entry/ratio/traversal/duplicate limits)
src/classfile.ts           class-file parser: constant pool, members, Code, annotations, bytecode walk
src/jar.ts                 fabric.mod.json, *.mixins.json, jar-in-jar
src/mixin.ts               mixin reader -> injectors, targets, positions, census rows
src/scan.ts                verdict engine (rules in specs/scan-rules.md)
src/version.ts             Fabric-style version predicates (subset)
src/cache-key.ts, sha256.ts
tools/scan.ts              CLI: scan a folder of jars -> reports, census.csv, summary.csv
tools/browser-check.mjs    bundles src/ and runs the scanner in headless Chromium
test/                      node:test suites + fixture jars compiled from test/fixtures/java with javac
```

## Run

Needs Node 22+. `npm install` once for the dev tools (tsx, typescript).

```
npm test                         # 37 tests
npm run typecheck                # tsc --strict, no emit
npm run scan -- ./jars ./out     # scan a folder of real jars (for the census)
npm run browser-check            # needs esbuild + playwright with Chromium
npm run fixtures                 # rebuild test jars (needs a JDK; built jars are already included)
```

In app code:

```ts
import { scanBytes, CAPS_STAGE1 } from "./src/index.ts";
const report = await scanBytes(new Uint8Array(await file.arrayBuffer()), file.name, {
  minecraftVersion: "26.2",
  caps: CAPS_STAGE1,
  providedMods: new Map([["fabricloader", "0.19.3"], ["java", "25"], ["fabric-api", "<version>"]]),
  // base: BaseIndex from the name map / hook table, once it exists
});
```

Run it in a Worker in the client. It's async and never touches the DOM.

## What was verified (and how)

- All 37 tests pass on Node 22.23. `tsc --strict` is clean.
- Fixtures are **real javac 21 output**: a stage-1 mod (inject head/tail with cancel, `@ModifyReturnValue`, accessor/invoker, `@Unique` field, lambdas and string concat), an advanced mod (redirect, modify-constant, overwrite, shadow, string targets, added interface, config plugin, access widener), an evil mod (native method, `loadLibrary`, `exec`, socket, reflection, thread, `System.exit`, `.so`), Forge, wrong MC version, jar-in-jar, zip bomb, path traversal, duplicate entries.
- Robustness: every truncation of a real class, and 2,000 random corruptions, produce `FormatError` and never a crash. Hostile jars return `NOT_SUPPORTED` and never throw.
- Browser: the bundled scanner produced the same verdicts in headless Chromium. That run found and fixed one real bug: `crypto.subtle` is missing on non-secure pages, so there's now a pure-JS SHA-256 fallback, tested against WebCrypto.
- Scan time on the fixtures is 1–30 ms. **Not yet measured on large real jars.**

## Not verified / assumptions

- **Not tested on real Modrinth jars.** This workspace couldn't reach Modrinth or Maven. The Mixin and MixinExtras annotations in the fixtures are stand-ins with the same names, written from public API names, not the real libraries. The census is the real test.
- MixinExtras exact package paths. Handled by matching simple names.
- Annotation retention per Mixin annotation. Handled by reading both tables.
- How Mixin resolves a name-only selector with overloads (see the name-map spec).
- Severity choices for REFLECTION / THREADS / FILE_IO (calibrate with the census).
- How to emit a name map from TeaVM, and hook cost in Wasm-GC (spikes).

## Sources

JVM Specification (SE 21+), chapter 4 (class files) and chapter 6 (instructions). PKWARE zip APPNOTE. Fabric docs (fabric.mod.json, 26.x unobfuscated). Public Mixin and MixinExtras annotation names. FIPS 180-4 (SHA-256). No code from other clients or launchers.

## Licenses

No third-party code ships in `src/`. Dev-only tools: TypeScript, tsx, esbuild, Playwright; check their licenses before adding them to CI. This repo: MIT (see `LICENSE`).
