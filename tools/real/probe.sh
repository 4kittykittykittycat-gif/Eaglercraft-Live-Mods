#!/usr/bin/env bash
# Prints the structure of the patcher kit: entries, nested archives, CLI help, Gradle layout.
# Output is listings and short excerpts only (no kit or Minecraft source is published).
set -uo pipefail
in=${1:-work/inputs}
setup="$in/Eaglercraft-26.2-u1-Setup.jar"
w=work/probe; rm -rf "$w"; mkdir -p "$w/setup"
unzip -q -o "$setup" -d "$w/setup"

echo "== Setup manifest"; cat "$w/setup/META-INF/MANIFEST.MF"
echo; echo "== Setup entries (dirs to depth 3, files > 200 KB)"
(cd "$w/setup" && find . -maxdepth 3 -type d | sort | head -80)
(cd "$w/setup" && find . -type f -size +200k -printf '%10s %p\n' | sort -k2 | head -80)
echo; echo "== Nested archives"
find "$w/setup" -type f \( -name '*.zip' -o -name '*.jar' -o -name '*.tar*' \) -printf '%10s %P\n' | sort -k2
for a in $(find "$w/setup" -type f \( -name '*.zip' -o -name '*.jar' \) -size +20k); do
  echo; echo "-- $(basename "$a"): $(unzip -l "$a" 2>/dev/null | tail -1)"
  unzip -l "$a" 2>/dev/null | awk 'NR>3 {print $4}' | awk -F/ 'NF<=3' | grep -v '/$' | head -40
done

echo; echo "== Main class help"
main=$(grep -i '^Main-Class' "$w/setup/META-INF/MANIFEST.MF" | cut -d' ' -f2 | tr -d '\r')
echo "main: $main"
timeout 60 java -Djava.awt.headless=true -jar "$setup" --help 2>&1 | head -60
for cli in $(find "$w/setup" -name '*cli*.jar' -o -name '*patcher*.jar' | head -4); do
  echo; echo "== $(basename "$cli") --help"
  timeout 60 java -Djava.awt.headless=true -jar "$cli" --help 2>&1 | head -120
done

echo; echo "== Skeleton Gradle layout"
for z in $(find "$w/setup" -iname '*skeleton*' -type f); do
  d="$w/skel/$(basename "$z")"; mkdir -p "$d"; unzip -q -o "$z" -d "$d" 2>/dev/null || continue
  (cd "$d" && find . -maxdepth 3 \( -name '*.gradle*' -o -name 'gradle.properties' -o -name '*.json' -o -name '*.js' -o -name '*.mjs' -o -name '*.html' \) | sort | head -80)
  echo "-- settings"; find "$d" -maxdepth 2 -name 'settings.gradle*' -exec cat {} \; | head -40
  echo "-- teavm/main/wasm mentions in build files"
  find "$d" -name '*.gradle*' -exec grep -HnE 'teavm|TeaVM|mainClass|entryPoint|wasm|targetType|JSExport|compileJava' {} \; | head -120
  echo "-- wasm-toolchain"; find "$d" -path '*wasm-toolchain*' -maxdepth 4 -type f | head -40
done

echo; echo "== Kit source (Radicle) README command lines"
if timeout 120 git clone -q --depth 1 https://radicle.jarg.io/rad:z2BWVCwcwTyoQ2veMJLb1eFpMtJDj.git "$w/radsrc" 2>&1 | tail -2; then
  (cd "$w/radsrc" && git log -1 --format='%H %cd' 2>/dev/null; find . -maxdepth 2 -iname '*.md' | head -20)
  find "$w/radsrc" -maxdepth 3 -iname '*.md' -exec grep -hnE "java -jar|eaglercraft-26\.2-java-cli|create-dev|build-standalone|--[a-z]+-?[a-z]*" {} \; 2>/dev/null | head -80
fi
