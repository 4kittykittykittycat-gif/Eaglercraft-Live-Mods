#!/usr/bin/env bash
# Builds the feature test mod (tools/real/features-mod.ts) against the official 26.2 jar.
#   bash tools/real/features-mod.sh <client-26.2.jar> <out jar> [report file]
# Nothing from Minecraft is packaged: the jar holds the mod's own classes and resources.
set -euo pipefail
jar=$1; outjar=$2; report=${3:-}
w=$(mktemp -d)
unzip -q -o "$jar" 'net/minecraft/*' -d "$w/classes"
npx tsx tools/real/features-mod.ts "$w/classes" "$w/gen"
mkdir -p "$w/stubs" "$w/out"
# Our Fabric/Mixin/library stand-ins for javac (never the net/minecraft ones: the real classes win).
(cd test/fixtures/java/stubs && find . -name '*.java' ! -path './net/minecraft/*' -exec cp --parents {} "$w/stubs/" \;)
javac --release "${RELEASE:-25}" -nowarn -proc:none -implicit:none -cp "$w/gen/widened:$jar" -sourcepath "$w/stubs" -d "$w/out" $(find "$w/gen/src" -name '*.java')
(cd "$w/gen/src" && find . -type f ! -name '*.java' -exec cp --parents {} "$w/out/" \;)
rm -f "$outjar"
jar --create --file "$outjar" -C "$w/out" .
[ -n "$report" ] && cp "$w/gen/features.txt" "$report"
echo "features-mod: $outjar ($(stat -c %s "$outjar") bytes)"
rm -rf "$w"
