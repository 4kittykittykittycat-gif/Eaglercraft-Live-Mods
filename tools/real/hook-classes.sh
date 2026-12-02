#!/usr/bin/env bash
# Hooks a compiled game in place: hookgen rewrites the hooked/bridged classes inside <classes dir>, then
# the generated glue (modlab.gen.*) is compiled into the same folder. Run after javac, before TeaVM.
#
#   bash tools/real/hook-classes.sh <classes dir> <hooks.decl.json> <out dir> [teavm-jso jar] [game classpath]
#
# <out dir> gets hooktable.json, bridge.json, report.txt and the generated sources (for the page).
# Without a jso jar, the generated Java is compiled against tools/real/jso-stubs (same annotation
# names and retention as TeaVM's; the stubs never reach TeaVM's classpath).
set -euo pipefail
classes=$(cd "$1" && pwd); decl=$2; out=$3; jso=${4:-}; libs=${5:-}
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$out"; out=$(cd "$out" && pwd)
if [ -f "$classes/.modlab-hooked" ]; then echo "hook-classes: $classes is already hooked, skipping"; exit 0; fi
(cd "$here" && npx tsx tools/hookgen.ts --classes "$classes" --decl "$decl" --out "$out" --backend teavm --in-place --no-js-exports)
touch "$classes/.modlab-hooked"
if [ -z "$jso" ]; then
  rm -rf "$out/jso-stubs" && javac -nowarn -d "$out/jso-stubs" $(find "$here/tools/real/jso-stubs" -name '*.java')
  jso="$out/jso-stubs"
fi
release=$(javac -version 2>&1 | grep '^javac ' | grep -oE '[0-9]+' | head -1)
# Generated glue + our built-in UI (tools/real/ui-src), compiled into the game classes.
javac -nowarn -proc:none --release "$release" -cp "$classes:$jso${libs:+:$libs}" -d "$classes" $(find "$out/src" "$here/tools/real/ui-src" -name '*.java')
echo "hook-classes: generated glue compiled into $classes (javac --release $release, jso: $jso)"
