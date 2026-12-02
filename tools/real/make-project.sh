#!/usr/bin/env bash
# Creates the patched 26.2 source project from the kit and the official client jar.
#   bash tools/real/make-project.sh <inputs dir> <kit dir> <project dir>
# The kit's CLI flags are discovered from its --help output (recorded in the log) and the common
# spellings are tried in turn; each wrong guess fails fast. Exit 0 only if a Gradle project exists.
set -uo pipefail
in=$1; kit=$2; proj=$3
setup="$in/Eaglercraft-26.2-u1-Setup.jar"; client=$(cd "$in" && pwd)/client-26.2.jar
mkdir -p "$kit"; kit=$(cd "$kit" && pwd); mkdir -p "$(dirname "$proj")"; proj=$(cd "$(dirname "$proj")" && pwd)/$(basename "$proj")
export JAVA_TOOL_OPTIONS="${JAVA_TOOL_OPTIONS:-} -Djava.awt.headless=true"

if [ -f "$setup" ] && echo "57bfcacdf24310d48f462a9a508fe2a59acad8487a8de34bb40963c46183c1bd  $setup" | sha256sum -c --status; then
  echo "== pinned Setup jar: official headless install"
  timeout 900 java -jar "$setup" --install-dir "$kit" 2>&1 | tail -15
else
  echo "== no pinned Setup jar: kit from source + verified data files"
  bash "$(dirname "$0")/kit-from-source.sh" "$in/Eaglercraft-26.2-u1-Setup.data-only.jar" "$kit" || exit 1
fi
echo "== installed kit"; (cd "$kit" && find . -maxdepth 2 | sort | head -60)
cli=$(find "$kit" -name 'eaglercraft-26.2-java-cli.jar' -print -quit); [ -z "$cli" ] && cli=$(find "$kit" -name '*cli*.jar' -print -quit)
echo "== CLI: ${cli:-none found}"
[ -z "$cli" ] && exit 1
cd "$(dirname "$cli")"
[ -f "$kit/kit.env" ] && . "$kit/kit.env"
echo "-- $(basename "$cli") --help"; timeout 120 java -jar "$cli" --help 2>&1 | head -12

# Exactly the CLI's documented create-dev options (top-level --help). Every input is hash-checked by
# the CLI itself against the value we pass, and we pass the values recorded in the kit's source.
J17="${JAVA_HOME_17_X64:-$JAVA_HOME}/bin/java"
ARGS=(--jar "$client" --output "$proj"
  --vineflower "$kit/inputs/vineflower-1.12.0.jar" --java17 "$J17"
  --patch-bundle "$kit/source-patch-bundle.zip" --expected-bundle-sha256 fd944e9cabbebbf4bddce8a39e1b233b3c7d0cd4f860f9cae37550a3fcfa8b02
  --project-skeleton "$kit/$skeleton" --expected-skeleton-sha256 "$skeleton_sha256"
  --resource-overlay "$kit/inputs/resource-overlay-normal.zip" --expected-resource-overlay-sha256 2ba7e3376891c64f8bf57f3687e05b8dbe1971a75475b6825449e5e5f96d71f3
  --external-resource-root "$kit/inputs/resources")
printf '%s\n' "${ARGS[@]}" > "$kit/create-args.txt"
echo "== create-dev ($(date -u +%T))"
rm -rf "$proj"
timeout 5400 java -jar "$cli" create-dev "${ARGS[@]}" 2>&1 | tail -40
echo "== done ($(date -u +%T))"
if [ -f "$proj/settings.gradle.kts" ] || [ -f "$proj/settings.gradle" ]; then echo "project created at $proj"; ls "$proj"; exit 0; fi
echo "create-dev did not produce a Gradle project"
exit 1
