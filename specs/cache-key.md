# Spec: Cache key and storage

Status: draft v1. Key function: `src/cache-key.ts`.

## Key

```
v1|<jar sha256, 64 lowercase hex>|<baseBuildId>|<engineVersion>
```

- **jar sha256**: of the exact bytes the player dropped in. File names don't matter.
- **baseBuildId**: unique per game build. A game update invalidates every translation and verdict.
- **engineVersion**: must change whenever engine capabilities (`EngineCaps`) or scan rules change, because verdicts depend on both. Suggested CI guard: hash `CAPS_*` and `API_RULES` and fail the build if the hash changed but `engineVersion` didn't.
- `v1`: key schema. Bump it to drop every old entry at once.

Any component changing = miss. A hit should load in milliseconds. Measure it once the store exists.

## Hashing

WebCrypto `crypto.subtle` exists only in secure contexts (https, localhost). Plain-http pages fall back to a pure-JS SHA-256 (`src/sha256.ts`). Headless Chromium caught this on a non-secure page. Both paths are tested to produce identical output.

## IndexedDB layout (proposal, game origin)

Database `modlab`, version 1:

| store | key | value |
|---|---|---|
| `jars` | sha256 | `{ bytes: Blob, fileName, size, addedAt }` (player's original jar, never uploaded) |
| `verdicts` | cache key | `VerdictReport` |
| `artifacts` | cache key | translated output (C1: JS text; C2: module bytes) + `{ createdAt, bytes, contentSha256 }` |
| `mods` | mod id | `{ sha256, enabled, order, strikes, lastError }` |
| `meta` | string | e.g. `currentBaseBuildId` |

Behaviour:
- On launch, if `meta.currentBaseBuildId` ≠ running build, artifacts and verdicts for the old build are stale. Recompute lazily, delete in the background.
- `contentSha256` detects corruption. It is **not** a security boundary. Mod code must not be able to reach IndexedDB at all (translator whitelist).
- Ask for persistent storage (`navigator.storage.persist()`). If it is refused, eviction is possible: show "mods will be re-processed" instead of failing.
- Strikes live in `mods`: 3 crashes → `enabled: false`, original functions restored.

## Open items

- Quota sizing for large name maps and artifacts: measure.
- Whether the launcher origin also keeps a copy (for "my mods" across devices): out of scope. Jars stay on the device by default.
