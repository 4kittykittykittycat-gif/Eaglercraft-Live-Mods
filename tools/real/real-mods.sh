#!/usr/bin/env bash
# Real mods for the build: download (SHA-512 from Modrinth), list what they touch, merge into the
# hook list.   bash tools/real/real-mods.sh <out dir> <base decl> <merged decl out>
set -uo pipefail
out=$1; base=$2; merged=$3
mkdir -p "$out"
# Each mod plus its required dependencies (SHA-512 checked; Fabric API is provided live).
python3 -I tools/real/modrinth-fetch.py "$out" $(grep -vE '^\s*(#|$)' tools/real/mods.txt)
# Our feature test mod, generated against the official jar: its hooks, peers and access widener go
# into the build like a real mod's, and the in-game test loads it with the real mods.
jar=${4:-work/inputs/client-26.2.jar}
[ -f "$jar" ] && bash tools/real/features-mod.sh "$jar" "$out/livemods-features.jar" "$out/features.txt"
npx tsx tools/mod-refs.ts "$out" --json "$out/mod-refs.json" | grep -E "^===|^game:"
# The official classes: decl-from-refs lines up hook sites' locals by name with the patched client's.
official=$(mktemp -d)
[ -f "$jar" ] && unzip -q -o "$jar" 'net/minecraft/*' -d "$official"
npx tsx tools/real/decl-from-refs.ts "$base" "$out/mod-refs.json" "$merged" "$official"
