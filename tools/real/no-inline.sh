#!/usr/bin/env bash
# Live weaving B6 (docs/TASKS-90.md): keeps the listed game methods out of TeaVM's inliner, so each stays a
# function of its own in classes.wasm (a redirect slot, a post-link hook and a bridge export can reach it).
#   bash tools/real/no-inline.sh <project dir> <list: "dotted.Class.method" lines>
# Patches the kit's WasmGCTarget inlining filter (it already keeps @Async methods out) to read the list
# from LM_NO_INLINE_FILE when the linker runs. Run by the workflow before tools/real/build-client.sh, only
# when LM_NO_INLINE=1 (the list is part of the build cache key; builds without it are unchanged).
set -euo pipefail
proj="$1"
list="$(realpath "$2")"
wt="$proj/wasm-toolchain/teavm-eagler-patch/src/WasmGCTarget.java"
[ -f "$wt" ] || { echo "FATAL: no-inline: $wt missing"; exit 1; }
grep -q "LM_NO_INLINE" "$wt" && { echo "no-inline: $wt already patched"; exit 0; }
python3 -I - "$wt" <<'PY'
import sys
p = sys.argv[1]
s = open(p).read()
old = "            return method.getAnnotations().get(Async.class.getName()) == null;"
new = """            if (method.getAnnotations().get(Async.class.getName()) != null) {
                return false;
            }
            return !lmNoInline().contains(methodRef.getClassName() + "." + methodRef.getName()); // LM_NO_INLINE"""
if s.count(old) != 1:
    sys.exit("FATAL: no-inline: the inlining filter isn't where it was in " + p)
s = s.replace(old, new)
anchor = "\n    @Override\n    public InliningFilterFactory getInliningFilter() {"
if s.count(anchor) != 1:
    sys.exit("FATAL: no-inline: getInliningFilter() not found in " + p)
helper = """
    // LM_NO_INLINE (Eaglercraft Live Mods, tools/real/no-inline.sh): game methods kept out of the inliner.
    private static java.util.Set<String> lmNoInline;

    private static synchronized java.util.Set<String> lmNoInline() {
        if (lmNoInline == null) {
            lmNoInline = new java.util.HashSet<>();
            var f = System.getenv("LM_NO_INLINE_FILE");
            if (f != null) {
                try {
                    for (var line : java.nio.file.Files.readAllLines(java.nio.file.Path.of(f))) {
                        if (!line.isBlank()) {
                            lmNoInline.add(line.trim());
                        }
                    }
                } catch (java.io.IOException e) {
                    throw new java.io.UncheckedIOException(e);
                }
            }
            System.out.println("LM_NO_INLINE: " + lmNoInline.size() + " methods kept out of the inliner");
        }
        return lmNoInline;
    }
""" + anchor
s = s.replace(anchor, helper, 1)
open(p, "w").write(s)
PY
echo "no-inline: $(wc -l < "$list") methods; filter patched ($(grep -c 'LM_NO_INLINE' "$wt") marks in $wt)"
echo "LM_NO_INLINE_FILE=$list" >> "${GITHUB_ENV:-/dev/null}"
