#!/usr/bin/env bash
# Builds the hooked 26.2 browser client from a patched project.
#   bash tools/real/build-client.sh <project dir> <hookgen out dir>
# The Gradle init script hooks :game's classes right after compileJava, so the kit's own link and
# packaging scripts produce a hooked client without being edited.
set -euo pipefail
proj=$(cd "$1" && pwd); hooked=$2
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$hooked"; hooked=$(cd "$hooked" && pwd)
export LIVEMODS_ROOT="$here" LIVEMODS_DECL="$here/tools/real/hooks.decl.json" LIVEMODS_OUT="$hooked"
export LIVEMODS_JSO=$(find "$proj" ~/.gradle ~/.m2 -name 'teavm-jso-[0-9]*.jar' 2>/dev/null | grep -v sources | head -1 || true)
mkdir -p ~/.gradle/init.d && cp "$here/tools/real/livemods.init.gradle" ~/.gradle/init.d/livemods.gradle
echo "build-client: jso jar: ${LIVEMODS_JSO:-none yet (stand-ins)}"

cd "$proj"
echo "== project layout"; ls; grep -E "include|rootProject" settings.gradle* 2>/dev/null | head -20
echo "== toolchain scripts"; ls wasm-toolchain 2>/dev/null | head -40
for s in wasm-toolchain/link-web-target-standalone.js wasm-toolchain/build-single-html.js; do
  [ -f "$s" ] && { echo "-- $s mentions:"; grep -noE "gradlew[^\"'\`]*|compileJava|:game:[A-Za-z]+|teavm[A-Za-z]*Task|build/web|--[a-z-]+" "$s" | sort -u -t: -k3 | head -40; }
done
[ -f package.json ] && npm ci --no-audit --no-fund 2>&1 | tail -3 || true

echo "== link client ($(date -u +%T))"
node wasm-toolchain/link-web-target-standalone.js client
echo "== package ($(date -u +%T))"
node wasm-toolchain/build-single-html.js --help 2>&1 | head -40 || true
node wasm-toolchain/build-single-html.js --reuse-client --fast-package --output dist/livemods-test.html
echo "== outputs ($(date -u +%T))"
ls -la dist target_teavm_wasm_gc/build/web 2>/dev/null | head -40
[ -f "$hooked/report.txt" ] && { echo "== hookgen report"; cat "$hooked/report.txt"; } || { echo "FATAL: the hook step never ran (no $hooked/report.txt)"; exit 1; }
