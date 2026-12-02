#!/usr/bin/env bash
# Builds the hooked 26.2 browser client with the kit's own standalone builder.
#   bash tools/real/build-client.sh <kit dir> <project dir> <hookgen out dir> <html out>
# `build-standalone --reuse-project` validates the project made by create-dev and runs the
# authenticated skeleton's builder (Gradle compile, TeaVM link of client/mesh/server, packaging).
# Our Gradle init script (~/.gradle/init.d) hooks :game's classes right after compileJava, so the kit
# itself is not edited. Fails if the hook step never ran.
set -euo pipefail
kit=$(cd "$1" && pwd); proj=$(cd "$2" && pwd); hooked=$3; html=$4
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$hooked" "$(dirname "$html")"; hooked=$(cd "$hooked" && pwd); html=$(cd "$(dirname "$html")" && pwd)/$(basename "$html")
export LIVEMODS_ROOT="$here" LIVEMODS_DECL="$here/tools/real/hooks.decl.json" LIVEMODS_OUT="$hooked"
export LIVEMODS_JSO=$(find "$proj" ~/.gradle ~/.m2 -name 'teavm-jso-[0-9]*.jar' 2>/dev/null | grep -v sources | head -1 || true)
mkdir -p ~/.gradle/init.d && cp "$here/tools/real/livemods.init.gradle" ~/.gradle/init.d/livemods.gradle
echo "build-client: jso jar: ${LIVEMODS_JSO:-none found yet (stand-ins)}"
echo "== project"; ls "$proj"; grep -E "include" "$proj"/settings.gradle* 2>/dev/null | head -20

mapfile -t ARGS < "$kit/create-args.txt"
node=$(command -v node); npm_cli="$(dirname "$(readlink -f "$node")")/../lib/node_modules/npm/bin/npm-cli.js"
J25="${JAVA_HOME_25_X64:-$JAVA_HOME}/bin/java"
snd=$(cut -d' ' -f1 "$kit/inputs/sounds.epk.sha256"); mus=$(cut -d' ' -f1 "$kit/inputs/music.epk.sha256")
rm -f "$html"
echo "== build-standalone ($(date -u +%T)); $(nproc) cpus, $(free -g | awk '/Mem/{print $2}') GB RAM"
java -jar "$kit/eaglercraft-26.2-java-cli.jar" build-standalone "${ARGS[@]}" --reuse-project \
  --java25 "$J25" --node "$node" --npm "$npm_cli" \
  --sounds-epk "$kit/inputs/sounds.epk" --expected-sounds-epk-sha256 "$snd" \
  --music-epk "$kit/inputs/music.epk" --expected-music-epk-sha256 "$mus" \
  --standalone-output "$html" --build-timeout-seconds 16200 --npm-timeout-seconds 1800
echo "== outputs ($(date -u +%T))"
ls -la "$html" "$proj/target_teavm_wasm_gc/build/web" 2>/dev/null | head -30
[ -f "$hooked/report.txt" ] && { echo "== hookgen report"; cat "$hooked/report.txt"; } || { echo "FATAL: the hook step never ran (no $hooked/report.txt): the build did not go through ~/.gradle/init.d"; exit 1; }
