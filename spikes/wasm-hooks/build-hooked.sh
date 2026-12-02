#!/usr/bin/env bash
# Vanilla toy game -> hookgen -> sources/classes ready for the TeaVM build in java/.
#   spikes/wasm-hooks/build-hooked.sh [teavm|jvm]
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
backend="${1:-teavm}"
rm -rf "$here/build/vanilla" "$here/build/hooked"
mkdir -p "$here/build/vanilla"
javac --release 21 -d "$here/build/vanilla" $(find "$here/game/src" -name '*.java')
npx tsx "$here/../../tools/hookgen.ts" --classes "$here/build/vanilla" --decl "$here/hooks.decl.json" --out "$here/build/hooked" --backend "$backend" --entry spike/Main
