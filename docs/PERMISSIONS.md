# Permissions and third-party use

Keep a written record of every permission we rely on. A screenshot or a link to the message is fine.

| What | From | Scope (what exactly we may do) | Date | Evidence |
|---|---|---|---|---|
| Use of the Eaglercraft 26.2 patcher as our game base | o_xer | TODO: copy their exact wording (use? modify? redistribute builds? credit required?) | 2026-12-02 | TODO: link or screenshot |

Build inputs used in CI (downloaded during the build, never committed or published):

| Input | Where CI gets it | Check | Status |
|---|---|---|---|
| Official Minecraft 26.2 client jar | Mojang's public version manifest (piston-meta.mojang.com) | SHA-1 from the manifest, plus the SHA-256 the kit expects | Owner approved downloading it in CI (2026-12-02). Never committed. Not legal advice |
| `Eaglercraft-26.2-u1-Setup.jar` (o_xer's kit: patcher, patch bundle, skeleton) | the kit's CDN (eaglercraft-26-2-u1-cdn...workers.dev), as pinned by an independent builder | pinned: 77,804,659 bytes, SHA-256 `57bfcacd…`. The CDN now serves 77,806,952 bytes; owner approved using it (2026-12-02). Its patch bundle, skeleton and overlay are checked against the pinned hashes after install and logged | UNVERIFIED that this is o_xer's official release (Radicle `rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj`). TODO: o_xer's own link |

Rules:
- This repo holds only our own code. No Minecraft code or assets, decompiled or not, and no copies of the patcher unless the permission above says we may.
- Credit everyone the permission asks us to credit, in the README and in-game.
- Not legal advice. If anything is unclear, ask the permission holder in writing before relying on it.
