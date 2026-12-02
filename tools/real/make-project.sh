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

echo "== Setup jar: headless install attempts"
for args in "--install-dir $kit" "--headless --install-dir $kit"; do
  echo "-- java -jar Setup.jar $args"
  timeout 900 java -jar "$setup" $args 2>&1 | tail -15
  [ -n "$(find "$kit" -name '*cli*.jar' -print -quit)" ] && { echo "installed via: $args"; break; }
done
if [ -z "$(find "$kit" -name '*cli*.jar' -print -quit)" ]; then
  echo "-- falling back to unzip of the Setup jar (and nested kit archives)"
  unzip -q -o "$setup" -d "$kit/setup"
  find "$kit/setup" -type f \( -name '*.zip' -o -name '*.jar' \) | while read -r z; do echo "   nested: ${z#$kit/} ($(stat -c %s "$z") bytes)"; done
fi

echo "== installed kit"; (cd "$kit" && find . -maxdepth 2 | sort | head -60)
cli=$(find "$kit" -name 'eaglercraft-26.2-java-cli.jar' -print -quit); [ -z "$cli" ] && cli=$(find "$kit" -name '*cli*.jar' -print -quit)
echo "== CLI: ${cli:-none found}"
[ -z "$cli" ] && exit 1
cd "$(dirname "$cli")"
for sub in "" "help" "create-dev" "create-source" "build-standalone" "create-project" "create"; do
  echo "-- $(basename "$cli") $sub --help"
  timeout 120 java -jar "$cli" $sub --help 2>&1 | head -80
done

echo "== create-dev attempts"
for sub in create-dev create-source create-project create; do
  for jf in --client-jar --minecraft-jar --official-jar --jar --input --client --mc-jar --vanilla-jar; do
    for of in --output --project --out --project-dir --dir --project-output; do
      rm -rf "$proj"
      out=$(timeout 3600 java -jar "$cli" $sub $jf "$client" $of "$proj" 2>&1); code=$?
      if [ $code -eq 0 ] && [ -f "$proj/settings.gradle.kts" -o -f "$proj/settings.gradle" ]; then
        echo "$out" | tail -30; echo "created with: $sub $jf <jar> $of <dir>"; exit 0
      fi
      # Only print errors that are not "unknown option" noise.
      echo "$out" | grep -qiE "unknown|unrecognized|invalid option|no such|usage" || { echo "-- $sub $jf $of -> exit $code"; echo "$out" | tail -8; }
    done
  done
done
echo "no create-dev variant worked; see --help output above"
exit 1
