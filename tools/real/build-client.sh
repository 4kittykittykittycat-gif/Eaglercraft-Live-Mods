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
# The packaging CLI refuses to start below 10 GiB available (run 49528463261: "RAM: 4.6 GiB available"
# right after the 15 GiB client link): leftover Gradle daemons (8 GiB heaps from the compile step) and the
# page cache go first.
free_ram() {
  echo "== memory before packaging: $(free -m | awk '/Mem/{print $7}') MiB available"
  (cd "$proj" 2>/dev/null && ./gradlew --stop >/dev/null 2>&1) || true
  pkill -f 'GradleDaemon' 2>/dev/null || true
  pkill -f 'org.gradle.launcher' 2>/dev/null || true
  sync; (echo 3 | sudo -n tee /proc/sys/vm/drop_caches >/dev/null 2>&1) || true
  sleep 5
  echo "== memory now: $(free -m | awk '/Mem/{print $7}') MiB available"
}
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
# A client linked outside the kit's capped run keeps the Wasm name section, and the packager then refuses
# the HTML ("did not strip the debug name section", run 47368329688: 133 MB): the web folder is complete.
oversize() { grep -qE "lean standalone exceeded the|did not strip the debug name section" "$log" && [ -e "$proj/target_teavm_wasm_gc/build/web/classes.wasm" ] && ls "$proj/target_teavm_wasm_gc/build/web"/*.html >/dev/null 2>&1; }
link_client() {
  # LM_LINK_XMX (e.g. 22g): a bigger heap for the direct link than the toolchain's own, backed by swap.
  # The ceiling that stopped bigger hook lists (12,995 of 13,312 MiB, run 47593024832) is this heap.
  local lw="$proj/wasm-toolchain/link-web-target-standalone.js"
  echo "== link heap settings in $lw:"; grep -n -E "Xmx|Xms|MaxRAM|totalmem|heap" "$lw" | head -20 || true
  if [ -n "${LM_LINK_XMX:-}" ]; then
    sed -i -E "s/-Xmx[0-9]+[gGmM]?/-Xmx${LM_LINK_XMX}/g; s/-Xmx\$\{[A-Za-z_]+\}[gGmM]?/-Xmx${LM_LINK_XMX}/g; s/-XX:MaxRAMPercentage=[0-9.]+/-XX:MaxRAMPercentage=180/g" "$lw"
    # The link script passes its own -Xmx and a memory cap to run-memory-capped.js: rewritten there.
    export LM_LINK_CAP_MIB="${LM_LINK_CAP_MIB:-60000}"
    export NODE_OPTIONS="${NODE_OPTIONS:-} --require $(cd "$(dirname "$0")" && pwd)/link-override.cjs"
    echo "LM_LINK_XMX=${LM_LINK_XMX}: now:"; grep -n -E "Xmx|MaxRAM" "$lw" | head -10 || true
  fi
  local fast=()
  [ "${LM_FAST_LINK:-0}" = 1 ] && fast=(--fast-analysis)
  local llog; llog=$(mktemp)
  (cd "$proj" && JAVA_HOME="${JAVA_HOME_25_X64:-$JAVA_HOME}" PATH="$(dirname "$node"):${JAVA_HOME_25_X64:-$JAVA_HOME}/bin:$PATH" node wasm-toolchain/link-web-target-standalone.js client "${fast[@]}") 2>&1 | tee "$llog"
  local rc=${PIPESTATUS[0]}
  # Said either way, so a run shows whether the bigger heap reached the link (never seen before run 4914...).
  if [ -n "${LM_LINK_XMX:-}" ]; then
    grep -h "\[livemods\] link override" "$llog" | sort | uniq -c || true
    grep -q "\[livemods\] link override: .*-Xmx" "$llog" || echo "::warning::LM_LINK_XMX=${LM_LINK_XMX} did not reach the link's java (no -Xmx rewritten)"
  fi
  rm -f "$llog"
  return "$rc"
  if [ "${LM_FAST_LINK:-0}" = 1 ]; then
    # The fast link installs into wasm-gc-fast-analysis/; packaging (--reuse-client) reads wasm-gc/.
    local g="$proj/target_teavm_wasm_gc/build/generated/teavm"
    mkdir -p "$g/wasm-gc"
    cp "$g/wasm-gc-fast-analysis/classes.wasm" "$g/wasm-gc-fast-analysis/classes.wasm.link-mode" "$g/wasm-gc-fast-analysis/classes.wasm-runtime.js" "$g/wasm-gc/"
    echo "LM_FAST_LINK: fast-analysis client installed for packaging: $(cat "$g/wasm-gc/classes.wasm.link-mode") $(stat -c %s "$g/wasm-gc/classes.wasm") bytes"
  fi
}
# LM_FAST_LINK=1: the kit's own fast-analysis client link (fast dependency analysis, TeaVM optimization
# SIMPLE instead of FULL/precise): far less link memory, so many more mods' hooks and members fit under
# the runner's 16 GB. The kit calls it a prototype mode and its packager reuses only "precise" links,
# so that one check is opened here (logged), as LM_KEEP_NAMES opens the obfuscation setting.
if [ "${LM_FAST_LINK:-0}" = 1 ]; then
  export LM_LINK_FIRST=1
  sh="$proj/wasm-toolchain/build-single-html.js"
  sed -i 's#fs.readFileSync(modeFile, "utf8").trim() !== "precise"#!["precise", "fast-analysis-effective-simple"].includes(fs.readFileSync(modeFile, "utf8").trim()) /* LM_FAST_LINK */#' "$sh"
  echo "LM_FAST_LINK: $(grep -c 'LM_FAST_LINK' "$sh") reuse check(s) opened in $sh"
  grep -n "modeFile" "$sh" | head -4 || true
fi
# Load-time weaving (docs/HANDOFF.md §0.9) needs the client's method names. LM_KEEP_NAMES=1 turns off the
# toolchain's obfuscation for the web target, so TeaVM writes the Wasm name section; the workflow then
# moves the names into a separate map and strips them from the served classes.wasm (spikes/wasm-weave/names.ts).
if [ "${LM_KEEP_NAMES:-0}" = 1 ]; then
  lw="$proj/wasm-toolchain/link-web-target-standalone.js"
  sed -i -E 's#^(\s*)obfuscated: !diagnostic,#\1obfuscated: false, // LM_KEEP_NAMES (was: !diagnostic)#; s#^(\s*)obfuscated: true,#\1obfuscated: false, // LM_KEEP_NAMES (was: true)#' "$lw"
  echo "LM_KEEP_NAMES: $(grep -c 'LM_KEEP_NAMES' "$lw") obfuscation setting(s) turned off in $lw"
  grep -n "obfuscated:" "$lw" || true
  # The integrated server's own module (server-worker.wasm, a separate link of the same :game classes):
  # names too, for weaving server mixins into it (TASKS-90 D2). Its names move out like the client's.
  ls="$proj/wasm-toolchain/link-server-standalone.js"; sg="$proj/target_teavm_wasm_gc_server/build.gradle.kts"
  [ -f "$ls" ] && sed -i -E 's#^(\s*)obfuscated: !diagnostic,#\1obfuscated: false /* LM_KEEP_NAMES (was: !diagnostic) */,#; s#^(\s*)obfuscated: true,#\1obfuscated: false, // LM_KEEP_NAMES (was: true)#' "$ls"
  [ -f "$sg" ] && sed -i -E 's#^(\s*)obfuscated = true$#\1obfuscated = false // LM_KEEP_NAMES (was: true)#' "$sg"
  # The server link's own option above is metadata only: its runner linked obfuscated anyway (run
  # 48647837052: "[standalone-teavm] ... obfuscated=true"). The runners' Java (compiled at link time) sets
  # it: names kept there for every link (the client and mesh links already keep them).
  for j in $(grep -rl "setObfuscated(" "$proj/wasm-toolchain" --include=*.java 2>/dev/null); do
    sed -i -E 's#\.setObfuscated\(([^;]*)\);#.setObfuscated(false /* LM_KEEP_NAMES (was: \1) */);#' "$j"
    echo "LM_KEEP_NAMES: runner $j: $(grep -c 'LM_KEEP_NAMES' "$j") setObfuscated call(s) set to false"
  done
  for j in $(grep -rlE "obfuscated\s*=\s*" "$proj/wasm-toolchain" --include=*.java 2>/dev/null); do grep -nE "obfuscated\s*=" "$j" | head -3 | sed "s#^#  $(basename "$j"): #"; done
  echo "LM_KEEP_NAMES (server): $(cat "$ls" "$sg" 2>/dev/null | grep -c 'LM_KEEP_NAMES') setting(s) turned off"
  grep -n "obfuscated" "$ls" "$sg" 2>/dev/null | head -6 || true
  # For the next step (keeping targeted methods out of TeaVM's inliner): the patched target's filter.
  wt="$proj/wasm-toolchain/teavm-eagler-patch/src/WasmGCTarget.java"
  [ -f "$wt" ] && { echo "== inlining filter in $wt"; grep -n -B2 -A14 "InliningFilter" "$wt" | head -60; } || true
fi
# Big hook lists (thousands of bridge members) run the kit's in-process link out of memory after about an
# hour (run 47368329688: TeaVM "GC overhead limit exceeded" at its 10 GiB heap). LM_LINK_FIRST=1 links
# the client directly first (the same script, without the kit's cap), then packages with --reuse-client.
if [ "${LM_LINK_FIRST:-0}" = 1 ]; then
  echo "== linking the client directly first (LM_LINK_FIRST)"
  link_client
  rm -f "$html"
  free_ram
  standalone --reuse-client 2>&1 | tee "$log" || oversize || exit 1
elif standalone 2>&1 | tee "$log"; then :
elif oversize; then
  echo "== the single-file HTML is over the kit's size target; the web folder is complete, continuing without the HTML"
else
  # The CLI caps a build at 2 h. Link the client with the project's own script (no cap), then let
  # the CLI package it, reusing that fresh client Wasm.
  echo "== build-standalone failed ($(date -u +%T)); linking the client directly, then packaging with --reuse-client"
  link_client
  rm -f "$html"
  free_ram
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
