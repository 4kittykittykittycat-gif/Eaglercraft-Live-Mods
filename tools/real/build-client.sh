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
[ -f "$hooked/report.txt" ] || { echo "FATAL: run tools/real/hook-game.sh first"; exit 1; }
echo "== project"; ls "$proj"; grep -E "include" "$proj"/settings.gradle* 2>/dev/null | head -20

mapfile -t ARGS < "$kit/create-args.txt"
node=$(command -v node); npm_cli="$(dirname "$(readlink -f "$node")")/../lib/node_modules/npm/bin/npm-cli.js"
J25="${JAVA_HOME_25_X64:-$JAVA_HOME}/bin/java"
snd=$(cut -d' ' -f1 "$kit/inputs/sounds.epk.sha256"); mus=$(cut -d' ' -f1 "$kit/inputs/music.epk.sha256")
rm -f "$html"
standalone() {
  java -jar "$kit/eaglercraft-26.2-java-cli.jar" build-standalone "${ARGS[@]}" --reuse-project "$@" \
    --java25 "$J25" --node "$node" --npm "$npm_cli" \
    --sounds-epk "$kit/inputs/sounds.epk" --expected-sounds-epk-sha256 "$snd" \
    --music-epk "$kit/inputs/music.epk" --expected-music-epk-sha256 "$mus" \
    --standalone-output "$html" --build-timeout-seconds 7200 --npm-timeout-seconds 1800
}
echo "== build-standalone ($(date -u +%T)); $(nproc) cpus, $(free -g | awk '/Mem/{print $2}') GB RAM"
log=$(mktemp)
# Our test runs the game's web folder, built before the single-file HTML. The kit refuses an HTML over
# its 76 MB "lean" target (run 47061922410: 77.7 MB with many mods' hooks): that alone isn't a failure.
oversize() { grep -q "lean standalone exceeded the" "$log" && [ -e "$proj/target_teavm_wasm_gc/build/web/classes.wasm" ] && ls "$proj/target_teavm_wasm_gc/build/web"/*.html >/dev/null 2>&1; }
if standalone 2>&1 | tee "$log"; then :
elif oversize; then
  echo "== the single-file HTML is over the kit's size target; the web folder is complete, continuing without the HTML"
else
  # The CLI caps a build at 2 h. Link the client with the project's own script (no cap), then let
  # the CLI package it, reusing that fresh client Wasm.
  echo "== build-standalone failed ($(date -u +%T)); linking the client directly, then packaging with --reuse-client"
  (cd "$proj" && JAVA_HOME="${JAVA_HOME_25_X64:-$JAVA_HOME}" PATH="$(dirname "$node"):${JAVA_HOME_25_X64:-$JAVA_HOME}/bin:$PATH" node wasm-toolchain/link-web-target-standalone.js client)
  rm -f "$html"
  standalone --reuse-client 2>&1 | tee "$log" || oversize || exit 1
fi
echo "== outputs ($(date -u +%T))"
ls -la "$html" "$proj/target_teavm_wasm_gc/build/web" 2>/dev/null | head -30 || true # the HTML may be absent (over the size target)
cls=$(find "$proj/game/build" -type d -path '*classes/java/main' | head -1)
if [ -f "$cls/modlab/gen/Hooks.class" ] && javap -p -cp "$cls" net.minecraft.client.Minecraft 2>/dev/null | grep -q 'tick\$vanilla'; then
  echo "== hooks present in the built game classes ($cls)"
else
  echo "FATAL: the built game classes are not hooked (the builder recompiled without our init script)"; exit 1
fi
