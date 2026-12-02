# Spec: Verdict report (schema 1)

Status: draft v1. Implemented by `src/scan.ts` (`VerdictReport`). Change the schema number on any breaking change.

## Purpose

Every dropped-in jar gets exactly one report within 1 s, before anything from the jar runs. The report drives the mod-manager UI, the request-a-build queue and the census.

## Verdicts

| Verdict | Meaning for the player | Worst finding severity |
|---|---|---|
| `WORKS` | Runs live, no known gaps. | `info` (or none) |
| `WORKS_WITH_LIMITS` | Runs live; some features won't work (listed). | `limit` |
| `NEEDS_CATALOG_BUILD` | Can't run live with this engine/base; can be baked into the catalog. "Request a build" button. | `catalog` |
| `NOT_SUPPORTED` | Can't run in a browser client as-is, or the jar is unsafe or broken. Shows a Substitute Card. | `unsupported` |

The verdict is the worst severity across all findings, including nested jars. A verdict is a static prediction. The census must compare it with real behaviour (see "Accuracy" below).

## Shape

```jsonc
{
  "schema": 1,
  "engineVersion": "0.1.0-stage1",       // part of the cache key
  "baseBuildId": "cc-26.2-…" | null,     // null = scanned without a base index (target checks skipped)
  "jar": { "fileName": "x.jar", "sha256": "<64 hex>", "bytes": 12345 },
  "mod": { "id": "x", "version": "1.0", "name": "X", "environment": "client|server|*", "loader": "fabric" } | null,
  "verdict": "WORKS | WORKS_WITH_LIMITS | NEEDS_CATALOG_BUILD | NOT_SUPPORTED",
  "summary": "one line for the UI: the top reason",
  "findings": [
    {
      "rule": "MIXIN_KIND",               // stable id, see scan-rules.md
      "severity": "info | limit | catalog | unsupported",
      "message": "uses @Redirect, not supported live yet",
      "where": { "jar": "x.jar", "entry": "…", "cls": "internal/Name", "member": "name(desc)" },
      "alternative": "optional suggestion for the player"
    }
  ],
  "mixins": { "configs": 1, "classes": 3, "byKind": { "inject": 2 } },
  "census": [ /* CensusRecord rows, see below */ ],
  "missingSymbols": [ "java/lang/System.loadLibrary", "net/minecraft/…" ],
  "timingMs": 12
}
```

Rules:
- `findings` are sorted worst-first, then by rule id. Duplicates (same rule, jar, class and message) are dropped.
- `jar.fileName` is display-only. Identity is always `sha256`.
- Malformed or hostile input never throws. It yields `NOT_SUPPORTED` with rule `JAR_REJECTED` or `CLASS_UNREADABLE`.
- Messages are plain English for players. `rule` is the stable key for code, analytics and translations.

## Census record

One row per (target class × target method × injector kind × position):

| field | example |
|---|---|
| `modId` | `goodmod` |
| `mixinClass` | `com/example/good/mixin/GuiMixin` |
| `targetClass` | `net/minecraft/client/gui/Gui` |
| `targetMethod` | `render` or `render(Lnet/…/GuiGraphics;F)V` (as written in the mixin) |
| `kind` | `inject`, `redirect`, `modifyConstant`, `accessor`, … |
| `position` | `HEAD`, `RETURN`, `TAIL`, `INVOKE Lowner;name(desc) #0`, `CONSTANT`, `METHOD` |
| `cancellable` | `true` / `false` |

These rows feed the C1 protect list and the C2 hook set cover.

## Substitute Card (UI, built from the report)

For `NOT_SUPPORTED`, the UI shows:
1. The top reason (`summary`).
2. Each finding's `alternative`, where present.
3. `missingSymbols`, as the "request a port" payload (exact classes and members we couldn't provide).
4. Built-in catalog features that overlap the mod's purpose. This needs a catalog → feature mapping, which is not in v1.

## Accuracy

A prediction is only useful if it is checked. For each census mod, record the predicted verdict and the observed result (boots, feature works, no errors for 60 s). Track the confusion matrix per rule. A rule that is wrong more than ~10% of the time gets fixed or downgraded. That threshold is a guess; set the real one after the first census.

## Open items

- Localisation of `message`: key by `rule` + params later; English only in v1.
- A `confidence` field per finding once we have census data.
