#!/usr/bin/env bash
# Compiles the patched 26.2 game and hooks it, before the kit's builder runs:
#   bash tools/real/hook-game.sh <project dir> <hookgen out dir> [hook decl]
# Runs the README's own command (./gradlew :game:compileJava) with our Gradle init script, which
# hooks the compiled classes in place (tools/real/hook-classes.sh). The kit's later Gradle runs see
# :game:compileJava UP-TO-DATE (task history lives in the project), so the hooks survive even if the
# builder uses another Gradle user home. Uses the same JDK (25) the builder uses.
set -euo pipefail
proj=$(cd "$1" && pwd); hooked=$2; decl=${3:-}
here=$(cd "$(dirname "$0")/../.." && pwd)
mkdir -p "$hooked"; hooked=$(cd "$hooked" && pwd)
J25="${JAVA_HOME_25_X64:-$JAVA_HOME}"
jso=$(find "$proj" ~/.gradle ~/.m2 -name 'teavm-jso-[0-9]*.jar' 2>/dev/null | grep -v sources | head -1 || true)
if [ -n "$decl" ]; then decl=$(cd "$(dirname "$decl")" && pwd)/$(basename "$decl"); else decl=$here/tools/real/hooks.decl.json; fi
# Config for the init script as a file too, in case a build strips the environment.
mkdir -p ~/.gradle/init.d
cp "$here/tools/real/livemods.init.gradle" ~/.gradle/init.d/livemods.gradle
cat > ~/.gradle/livemods.properties <<P
root=$here
decl=$decl
out=$hooked
jso=$jso
path=$(dirname "$(command -v node)"):$J25/bin
P
echo "hook-game: jdk $J25, jso ${jso:-stand-ins}"
cd "$proj"
echo "== gradle.properties"; cat gradle.properties 2>/dev/null | grep -vE '^\s*#' | head -20
echo "== ./gradlew :game:compileJava ($(date -u +%T))"
JAVA_HOME="$J25" ./gradlew :game:compileJava --console=plain --no-daemon 2>&1 | grep -vE '^\s*$' | tail -60
echo "== done ($(date -u +%T))"
[ -f "$hooked/report.txt" ] || { echo "FATAL: compiled, but the hook step did not run"; exit 1; }
echo "== hookgen report"; cat "$hooked/report.txt"
cls=$(find game/build -type d -path '*classes/java/main' | head -1)
echo "== hooked classes in $cls ($(ls "$cls/modlab/gen" | wc -l) generated)"; ls "$cls/modlab/gen" | head -20 || true
javap -p -cp "$cls" net.minecraft.client.Minecraft 2>/dev/null | grep -E ' tick|vanilla' | head
