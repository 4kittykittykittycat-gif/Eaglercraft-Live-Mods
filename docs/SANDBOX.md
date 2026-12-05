# Sandbox, origin split and CSP — design (v1, 2026-12-04)

Status: **phase 0 done; phase 1 harness in the real-client test (pending its first run, see below).** No user jar may ship in a public build until phases 1–3
below are done and their tests pass (rule from the project brief). Everything marked UNVERIFIED is a
plan, not a result.

## 1. What we protect, from whom

The attacker is a mod jar the player imports (a malicious upload, or a real mod that was tampered with).
It runs in our interpreter, on the page's main thread, with the budgets and strikes of
`src/runtime/interp.ts`.

| Asset | Threat | Defence today | Gap |
|---|---|---|---|
| Player's accounts / session tokens (launcher, Microsoft/Eaglercraft profile) | a mod reads page storage or the DOM and sends it away | mods never get JS objects: only interpreter values; network classes blocked; bridge deny-list (`hookgen` never bridges login tokens, clipboard, links, files) | everything shares one origin with the game: a single interpreter or class-library bug that leaks a JS object reaches all of it |
| Player's device files | a mod reads/writes the disk | `vfs.ts` (virtual per-device folder, quotas); no `File` system API reachable | none known |
| Other mods' data | one mod reads another's config | per-mod interpreter, per-mod vfs paths | shared VFS root: mods can read each other's `/config` (as on Fabric) — acceptable, documented |
| The game session | DoS, crash, corrupting state | instruction / depth / allocation budgets, frame budget, 3 strikes; checked values into the game (`checkedRaw`, `lmIsA`) | a trap in game code can still stop the game; recovery = reload |
| The network | exfiltration, attacks on third parties | `java.net`, sockets, `URL.openStream` blocked in the class library | no page-level second line (CSP `connect-src`) |
| The page itself | XSS-like script injection via mod text (names, descriptions shown in our UI) | our UI is drawn by the game (Minecraft screens), not HTML; the drop panel uses `textContent` | audit `page.ts` panel once more before release |

Non-goals for v1: protecting against a malicious *client build* (we build it), against the player
themselves, or side channels (timing).

## 2. Target architecture

```
 launcher origin (e.g. play.example)            game origin (e.g. game.play-cdn.example)
 ─────────────────────────────────             ──────────────────────────────────────────
 accounts, login, settings                      <iframe sandbox="allow-scripts allow-same-origin
 mod library (IndexedDB: jars, enabled)                 allow-pointer-lock allow-downloads?">
 import UI (file picker, drag & drop)            TeaVM client + page runtime (page.ts)
 verdicts (scan.ts runs here too)                mod interpreters (main thread, by design)
        │  postMessage, narrow schema                   │ its own IndexedDB: worlds, mod storage (vfs)
        └──────────────► {type:"jar", name, bytes} ─────┘ (no accounts, no tokens)
           ◄────────────── {type:"modState", id, status, verdict, strikes}
```

- **Two origins.** The game and everything mod code can touch live in an origin that holds no
  account data. The launcher keeps accounts and the jar library. A compromise of the game origin
  then reaches worlds and mod storage, not accounts. UNVERIFIED: how the kit's loader, its server
  worker (COOP/COEP, `SharedArrayBuffer`) and pointer lock behave inside a cross-origin iframe.
- **Message schema** (both directions): plain objects with a `type` from a fixed list; jar bytes as a
  transferred `ArrayBuffer`; size caps (jar ≤ 64 MiB, ≤ 200 jars); unknown types and wrong origins
  dropped (`event.origin` checked against one configured value). The game never asks the launcher for
  anything but the jar list.
- **Jars stay on the device.** The launcher stores them (IndexedDB); the game gets copies for the
  session. Nothing is uploaded (unchanged rule).
- **Accounts flow:** the game origin needs a session for multiplayer. UNVERIFIED design choice: the
  launcher hands the game a short-lived, server-scoped token per connection instead of the account's
  refresh token. Needs the kit's login flow reviewed before we commit to it.

## 3. CSP for the game origin

Candidate (in `tools/real/ingame-test.mjs`, served **report-only** so it can't break a run):

```
default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; worker-src 'self' blob:;
connect-src 'self'; img-src 'self' data: blob:; media-src 'self' data: blob:;
style-src 'self' 'unsafe-inline'; font-src 'self' data:; object-src 'none'; base-uri 'none';
form-action 'none'; frame-ancestors 'self'
```

Each real-client run writes `ingame/csp.json`: every directive the client would have broken, with a
count and the first message. **First evidence (run 47325799350):** Chromium reported "Evaluating a string
as JavaScript violates … `script-src 'self' 'wasm-unsafe-eval'`" (report-only): the client evaluates
strings (TeaVM's runtime), so `'unsafe-eval'` is needed today. That run's `csp.json` missed it (the
parser looked for "[Report Only]"; fixed, with a canary image to prove capture).
**Run 47328598759 (`csp.json`, canary seen):** `script-src` "Evaluating a string as JavaScript" 3,745 times
(TeaVM's runtime evaluates strings all the time: `'unsafe-eval'` is required unless TeaVM can avoid it),
"Executing inline script" 2 (the page's inline scripts: allow them by hash, the report prints it), and the
canary's `img-src`. Nothing else: no `connect-src`, `worker-src`, `style-src`, `font-src` violation in a full
title-screen + mods + settings-screens run. Phase 2 policy therefore starts as the candidate plus
`'unsafe-eval'` and the inline-script hashes; `connect-src` must still be checked with multiplayer. Expected (UNVERIFIED until the first report): TeaVM's runtime defines
`@JSBody` methods with `eval`/`new Function` (seen in stack traces: `eval at defineMethod`), so
`'unsafe-eval'` may be needed for now; the web-inject `--inline` mode needs a script hash; multiplayer
needs `connect-src` for the servers the player chooses (`wss:` at most, never `*`). Then:

1. Tighten from evidence: add only what `csp.json` shows the client needs, each with a reason here.
2. `frame-ancestors` = the launcher origin only (phase 1).
3. Enforce (header, not report-only) in the test server; the in-game test must still pass.
4. If `'unsafe-eval'` remains, look at TeaVM options that avoid it (UNVERIFIED that any exist).

**Phase 2 candidate (in the test since `3a598be`, still report-only):** `script-src 'self'
'wasm-unsafe-eval' 'unsafe-eval'` plus a sha256 hash per inline script, computed by the test server for
each HTML file it serves (the two "Executing inline script" reports of run 47451603696 were the page's own
inline scripts: `--inline` builds embed modlab-config.js and modlab-page.js); `frame-ancestors 'self'
<launcher origin>`; the rest unchanged. `'unsafe-eval'` stays until TeaVM can avoid it (6,194 reports in
run 47451603696, all TeaVM's runtime). The next run's `csp.json` should hold only the canary; anything else
is new evidence. Then step 3 (enforce).

## 4. Whitelist: what mods can reach

Already structural: mods reach the game only through the build's bridge (members generated from the
hook list, `hooks.decl.json` + the build's mods), and Java only through the class library
(`classlib.ts`, `jutil.ts`...). Both are allow-lists. To make that reviewable:

- one generated file per build listing every bridged member (`bridge.json` exists; add a short
  human-readable summary and a diff against the previous build to the real-results report);
- the deny-list (`hookgen` safety list, `BLOCKED_PREFIXES`/`BLOCKED_MEMBERS`) with a test that each
  entry still refuses (exists: evil-mod tests, `hookgen never bridges the safety deny-list`).

## 4b. Phase 1 harness (`tools/real/ingame-test.mjs`, `3a598be`)

- The launcher origin is a **build-time** value (`web-inject.mjs --launcher-origin=<origin>`, validated);
  the game never reads it from its URL, since any site could frame the game with a URL of its choosing.
- The test serves a launcher page on a second port (another origin). It frames the game with
  `sandbox="allow-scripts allow-same-origin allow-pointer-lock"` and `allow="cross-origin-isolated"`; both
  sides are cross-origin isolated (COOP/COEP), the game's responses carry `Cross-Origin-Resource-Policy:
  cross-origin` so the launcher may embed them.
- Flow: game posts `lm-ready` to the launcher origin only → launcher fetches `hello.jar` from its own
  origin and posts `lm-jars` with the `ArrayBuffer` transferred → the game validates it
  (`src/web/messages.ts`: origin, type list, size caps) and loads it → `lm-state` back. Messages from any
  other origin or frame are dropped on both sides (tests: `test/messages.test.ts`).
- A fresh browser context (no saved mods from the main run), main page closed first. Check: "sandbox phase
  1: a jar handed over by the launcher's origin runs in the framed game". Evidence: `launcher-harness.json`.
- Still open for phase 1's "done when": the world step through the iframe, and the launcher owning the
  jar library (IndexedDB) instead of the game origin.

## 5. Phases and tests

| Phase | Work | Done when |
|---|---|---|
| 0 (this commit) | report-only CSP in the in-game test; `csp.json` | a real run reports its violations |
| 1 | origin split in a local test harness: launcher page + game iframe on two ports, `postMessage` schema, jar hand-off; in-game test drives the launcher | the in-game test passes through the iframe, including the world step |
| 2 | enforced CSP on the game origin (tightened from phase 0 evidence) | in-game test passes with the policy enforced, `csp.json` empty |
| 3 | evil-mod tests in the real client: a jar that tries to read `localStorage`/`document.cookie`, open a socket, reach `window` through every Java path we know (reflection, Unsafe, `ScriptEngine`, `Class.forName` on JS-backed classes) | each attempt is a `SECURITY` strike or a clean Java exception, the game keeps running, the launcher origin is untouched |
| 4 | review: threat table above re-checked; a second reviewer (separate agent or person) tries to break phase 3 | written review in this file |

Only after phase 4 may a public build accept user jars. Legal questions (distribution, licences of
the kit and mods) are out of scope here: UNVERIFIED, not legal advice.
