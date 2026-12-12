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
            // "*$vanilla" in the list: hooked methods' bodies (hookgen's name$vanilla<index>) stay functions
            // of their own too, so live weaving's redirect slot reaches them.
            if (lmNoInline().contains("*$vanilla") && methodRef.getName().contains("$vanilla")) {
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
                        if (!line.isBlank() && !line.startsWith("#")) {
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
# The linker runs the kit's prebuilt teavm-core jar, not this source copy (the B6 build of 2026-12-09 learned
# that the hard way): compile the patched class against the kit's jars and put it into the jar.
patch_dir="$proj/wasm-toolchain/teavm-eagler-patch"
core="$(realpath "$(ls "$patch_dir"/teavm-core-*-eagler.jar | head -1)")"
[ -f "$core" ] || { echo "FATAL: no-inline: no teavm-core jar in $patch_dir"; exit 1; }
# Its classpath: the kit's jars, TeaVM's jars from Gradle's cache, and teavm-interop (Async, Address...)
# from Maven Central when Gradle hasn't fetched it yet (this step runs before the build's Gradle).
ver="$(basename "$core" | sed -E 's/^teavm-core-(.*)-eagler\.jar$/\1/')"
out="$(mktemp -d)"
extra="$(find "$HOME/.gradle/caches/modules-2" -path '*org.teavm*' -name '*.jar' 2>/dev/null | tr '\n' ':' || true)"
if ! printf '%s' "$extra" | grep -q "teavm-interop-$ver.jar"; then
  curl -fsSL -o "$out.interop.jar" "https://repo1.maven.org/maven2/org/teavm/teavm-interop/$ver/teavm-interop-$ver.jar"
  extra="$extra$out.interop.jar:"
fi
cp_jars="$(find "$proj/wasm-toolchain" -name '*.jar' | tr '\n' ':')$extra"
javac -nowarn -encoding UTF-8 -cp "$cp_jars" -d "$out" "$wt"
( cd "$out" && find . -name '*.class' | sed 's|^\./||' ) > "$out.list"
[ -s "$out.list" ] || { echo "FATAL: no-inline: javac produced no classes"; exit 1; }
cls="$(grep -E '(^|/)WasmGCTarget\.class$' "$out.list" | head -1)"
[ -n "$cls" ] || { echo "FATAL: no-inline: WasmGCTarget.class not produced"; cat "$out.list"; exit 1; }
unzip -l "$core" "$cls" > /dev/null || { echo "FATAL: no-inline: $cls is not in $core (the jar's layout changed)"; exit 1; }
( cd "$out" && jar uf "$core" $(cat "$out.list") )
# Proof the linker will run it: the patched class in the jar names lmNoInline.
unzip -p "$core" "$cls" | grep -q lmNoInline || { echo "FATAL: no-inline: the jar's $cls has no lmNoInline after the update"; exit 1; }
echo "no-inline: $(wc -l < "$list") methods; filter patched ($(grep -c 'LM_NO_INLINE' "$wt") marks in $wt) and compiled into $(basename "$core") ($(wc -l < "$out.list") class file(s): $cls)"
echo "LM_NO_INLINE_FILE=$list" >> "${GITHUB_ENV:-/dev/null}"
